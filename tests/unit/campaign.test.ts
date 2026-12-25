import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, submissions, type Campaign } from "@/db/schema";
import { assessFunding, describeMissing, feeFloor, TRUSTLINE_RESERVE_XLM, TX_FEE_FLOOR_XLM, USDC_FAUCET_URL } from "@/domain/funding-readiness";
import { FakeEscrow } from "@/escrow/fake";
import { BALANCE_TIMEOUT_MS, EscrowBalance } from "@/components/escrow-balance";
import { slotParts } from "@/components/workspace/campaign-list";
import { NO_SUBMISSIONS } from "@/domain/campaign-status";
import { PROFILE_RETURN, returnSlugSchema, WELCOME_RETURN } from "@/domain/x-connect";
import { shortKey } from "@/lib/format";
import { jsonRoute } from "@/lib/http";
import { log } from "@/lib/logger";
import { changeRole } from "@/services/access";
import {
  abandonCampaign,
  confirmDeploy,
  confirmFund,
  createCampaign,
  createCampaignSchema,
  fundingReadiness,
  funderUsage,
  listCampaignsForFunder,
  prepareDeploy,
  prepareFund,
  slugify,
  type FunderAccountReader,
} from "@/services/campaign";
import { STALE_SUBMITTED_MS } from "@/services/escrow-ops";
import { confirmClose, prepareClose } from "@/services/payout";
import { makeTestDb } from "./db";
import { funderAccountFrom } from "@/wallet/onboarding";
import type { FakeReply } from "./fake-fetch";
import { horizonAccount, horizonAccountsOnly, LIMITS, openGate, reading, USDC_ISSUER, wallet } from "./funder-wallet";

const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  conn: undefined as unknown,
  escrow: null as unknown,
  platform: { admin: "", ops: "", ledger: "" },
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
  }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));
// X finds every post: these tests are not about the post re-check before a PASS or an approval.
vi.mock("@/x", () => ({ getX: () => ({ postAuthor: async () => ({ found: true, authorId: "x", latestId: null }) }) }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/escrow", () => ({ getEscrow: () => world.escrow, getPlatformKeys: () => world.platform }));

const base = {
  title: "Campaign",
  brief: "A brief long enough to pass validation.",
  prizes: ["10"],
  deadlineAt: new Date(Date.now() + 86_400_000).toISOString(),
  disputeResolverPubkey: Keypair.random().publicKey(),
};

describe("createCampaignSchema prizes", () => {
  // The route wrapper checks the request's origin against the deployment's, so it reads the environment.
  beforeAll(() => {
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  });
  afterAll(() => {
    vi.unstubAllEnvs();
  });
  const routePost = (body: unknown) =>
    new Request("http://localhost:3000/api/campaigns", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" }, body: JSON.stringify(body) });

  it("accepts only the founder-sealed mode flag and strips client-supplied reviewer wallets", () => {
    const parsed = createCampaignSchema.parse({
      ...base,
      budget: "10",
      founderSealedReview: true,
      reviewerPubkeys: [Keypair.random().publicKey(), Keypair.random().publicKey()],
      releaseSignerPubkey: Keypair.random().publicKey(),
    });
    expect(parsed.founderSealedReview).toBe(true);
    expect(parsed).not.toHaveProperty("reviewerPubkeys");
    expect(parsed).not.toHaveProperty("releaseSignerPubkey");
  });

  it("per-post mode is no longer creatable: a reward is refused, with prizes or without", () => {
    const refused = expect.objectContaining({ path: ["rewardAmount"], message: "per-post campaigns can no longer be created; set prizes by place instead" });
    const without = createCampaignSchema.safeParse({ ...base, prizes: undefined, rewardAmount: "10", budget: "100" });
    expect(without.success).toBe(false);
    expect(without.error?.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: ["prizes"] }), refused]));
    const beside = createCampaignSchema.safeParse({ ...base, rewardAmount: "10", budget: "100" });
    expect(beside.success).toBe(false);
    expect(beside.error?.issues).toEqual([refused]);
  });

  it("a route on the schema answers 400 to a body with a per-post reward", async () => {
    const route = jsonRoute(createCampaignSchema, async () => ({ ok: true }));
    const res = await route(routePost({ ...base, rewardAmount: "10", budget: "100" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "VALIDATION", details: { issues: [{ path: ["rewardAmount"] }] } });
  });

  it.each([
    [["50", "30", "20"], "100", true],
    [["50", "30", "20"], "150", true],
    [["50", "30", "20.0000001"], "100", false],
  ])("prizes %j within budget %s accepted: %s", (prizes, budget, ok) => {
    const res = createCampaignSchema.safeParse({ ...base, prizes, budget });
    expect(res.success).toBe(ok);
    if (!ok) expect(res.error?.issues).toEqual([expect.objectContaining({ path: ["prizes"], message: "the prizes add up to more than the budget" })]);
  });

  it("a budget that can reach the escrow a stroop short of its prizes is refused, once, with what to do", () => {
    const res = createCampaignSchema.safeParse({ ...base, prizes: ["0.21", "0.2"], budget: "0.41" });
    expect(res.error?.issues).toEqual([expect.objectContaining({ path: ["prizes"], message: expect.stringMatching(/^make the budget 0\.01 USDC larger/) })]);
    expect(createCampaignSchema.safeParse({ ...base, prizes: ["0.21", "0.2"], budget: "0.42" }).success).toBe(true);
  });

  it("an amount that is not well formed is reported by its own field alone", () => {
    const res = createCampaignSchema.safeParse({ ...base, prizes: ["1"], budget: "1,5" });
    expect(res.error?.issues).toEqual([expect.objectContaining({ path: ["budget"] })]);
  });

  it("as many prizes as fit are accepted, one more is refused with the reason", () => {
    expect(createCampaignSchema.safeParse({ ...base, prizes: Array<string>(10).fill("1"), budget: "10" }).success).toBe(true);
    const res = createCampaignSchema.safeParse({ ...base, prizes: Array<string>(11).fill("1"), budget: "11" });
    expect(res.success).toBe(false);
    expect(res.error?.issues).toEqual([expect.objectContaining({ path: ["prizes"], message: "at most 10 prizes; more would not fit into one Stellar transaction" })]);
  });

  it("an empty list, a zero prize or a malformed one fails on that prize", () => {
    expect(createCampaignSchema.safeParse({ ...base, prizes: [], budget: "10" }).error?.issues).toEqual([expect.objectContaining({ path: ["prizes"] })]);
    expect(createCampaignSchema.safeParse({ ...base, prizes: ["5", "0"], budget: "10" }).error?.issues).toEqual([expect.objectContaining({ path: ["prizes", 1] })]);
    expect(createCampaignSchema.safeParse({ ...base, prizes: ["1.12345678"], budget: "10" }).error?.issues).toEqual([expect.objectContaining({ path: ["prizes", 0] })]);
  });

  it("prizes are stored canonical", () => {
    expect(createCampaignSchema.parse({ ...base, prizes: [" 5.50 ", "2.0000000"], budget: "10" }).prizes).toEqual(["5.5", "2"]);
  });

  it("a route on the schema answers VALIDATION 400", async () => {
    const route = jsonRoute(createCampaignSchema, async () => ({ ok: true }));
    const res = await route(routePost({ ...base, budget: "5" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "VALIDATION", details: { issues: [{ path: ["prizes"] }] } });
  });
});

const FUNDER = Keypair.random().publicKey();
const PLATFORM = { admin: Keypair.random().publicKey(), ops: Keypair.random().publicKey(), ledger: Keypair.random().publicKey() };
const actor = { pubkey: FUNDER, platformAdmin: PLATFORM.admin, platformOps: PLATFORM.ops };

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  world.conn = conn;
  world.escrow = escrow;
  world.platform = PLATFORM;
  world.jar = new Map();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await close();
});

const input = (budget: string, title = "Campaign") => createCampaignSchema.parse({ ...base, title, budget });

/** A campaign saved by `who`, not deployed. */
const draft = (budget: string, who = actor, limits = LIMITS) => createCampaign(input(budget), who, limits, conn);

async function deploy(c: Campaign, who = actor, gate = openGate()): Promise<void> {
  const d = await prepareDeploy(c.id, who, escrow, gate, conn);
  await confirmDeploy({ campaignId: c.id, opId: d.opId, signedXdr: d.unsignedXdr }, who, escrow, LIMITS, conn);
}

async function fund(c: Campaign, who = actor, account: FunderAccountReader = openGate().account): Promise<void> {
  const f = await prepareFund(c.id, who, escrow, { limits: LIMITS, account: account }, conn);
  await confirmFund({ campaignId: c.id, opId: f.opId, signedXdr: f.unsignedXdr }, who, escrow, LIMITS, conn);
}

/** A campaign whose escrow is deployed: from here it counts against its funder's caps. */
async function deployed(budget: string, who = actor): Promise<Campaign> {
  const c = await draft(budget, who);
  await deploy(c, who);
  return c;
}

const campaignRows = () => conn.select().from(campaigns);
const opRows = () => conn.select().from(escrowOps);

async function campaignRow(id: string): Promise<Campaign> {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, id)))[0];
  if (!c) throw new Error("campaign missing");
  return c;
}

describe("a funder's own campaigns", () => {
  it("come newest first, whatever order they were changed in", async () => {
    const made = [await draft("40"), await draft("40"), await draft("40")];
    for (const [days, c] of [[2, made[0]], [1, made[1]], [3, made[2]]] as const) {
      await conn.update(campaigns).set({ createdAt: new Date(Date.now() - days * 86_400_000) }).where(eq(campaigns.id, c!.id));
    }
    expect((await listCampaignsForFunder(FUNDER, conn)).map((c) => c.id)).toEqual([made[1], made[0], made[2]].map((c) => c!.id));
  });
});

describe("winner campaign creation", () => {
  it("stores the prize list by place and the largest prize as the reward", async () => {
    const c = await createCampaign(createCampaignSchema.parse({ ...base, prizes: ["20", "50", "30"], budget: "100" }), actor, LIMITS, conn);
    expect(c.prizes).toEqual(["20", "50", "30"]);
    expect(c.rewardAmount).toBe("50.0000000");
    expect((await campaignRow(c.id)).prizes).toEqual(["20", "50", "30"]);
  });
});

describe("founder-sealed campaign creation", () => {
  it("is refused: a round cannot be finished on the site today, so its submissions would never be decided", async () => {
    const input = createCampaignSchema.parse({ ...base, budget: "10", founderSealedReview: true });
    await expect(createCampaign(input, actor, LIMITS, conn)).rejects.toMatchObject({ code: "VALIDATION", message: "founder-sealed review takes no new campaigns" });
    expect(await campaignRows()).toHaveLength(0);
  });
});

describe("the dispute resolver", () => {
  it.each(["pubkey", "platformAdmin", "platformOps"] as const)("cannot be a key that acts in the campaign (%s), and nothing is saved", async (whose) => {
    const wallet = Keypair.random().publicKey();
    const own = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS", [whose]: wallet };
    const input = createCampaignSchema.parse({ ...base, budget: "10", disputeResolverPubkey: wallet });
    await expect(createCampaign(input, own, LIMITS, conn)).rejects.toMatchObject({
      code: "VALIDATION",
      message: "dispute resolver must be a neutral key, not the funder or a platform key",
    });
    expect(await campaignRows()).toHaveLength(0);
  });
});

describe("pinned dispute resolver", () => {
  const PINNED = Keypair.random().publicKey();

  it("refuses a resolver other than the pinned key and saves nothing", async () => {
    const other = createCampaignSchema.parse({ ...base, budget: "10", disputeResolverPubkey: Keypair.random().publicKey() });
    await expect(createCampaign(other, { ...actor, pinnedDisputeResolver: PINNED }, LIMITS, conn)).rejects.toMatchObject({
      code: "VALIDATION",
      message: expect.stringContaining("Proofwork's resolver key"),
    });
    expect(await campaignRows()).toHaveLength(0);
  });

  it("accepts the pinned key", async () => {
    const ok = createCampaignSchema.parse({ ...base, budget: "10", disputeResolverPubkey: PINNED });
    const c = await createCampaign(ok, { ...actor, pinnedDisputeResolver: PINNED }, LIMITS, conn);
    expect(c.disputeResolverPubkey).toBe(PINNED);
  });

  it("unpinned (testnet without a default) still accepts any neutral key", async () => {
    const c = await createCampaign(createCampaignSchema.parse({ ...base, budget: "10" }), { ...actor, pinnedDisputeResolver: null }, LIMITS, conn);
    expect(c.disputeResolverPubkey).toBe(base.disputeResolverPubkey);
  });
});

describe("per-funder caps", () => {
  it("under both caps: with one open campaign of 40, one of 50 is created", async () => {
    await deployed("40");
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "40" });
    const c = await draft("50");
    expect(c).toMatchObject({ funderPubkey: FUNDER, budget: "50.0000000" });
    expect(await campaignRows()).toHaveLength(2);
  });

  it("campaign cap: a third campaign is refused, naming the cap and the usage, and nothing is stored", async () => {
    await deployed("10");
    await deployed("10");
    await expect(draft("10")).rejects.toMatchObject({
      code: "CONFLICT",
      message: "open-campaign limit reached: this wallet has 2 of 2 open campaigns in use: close one first, or abandon one that was never funded",
      details: { caps: [{ cap: "open_campaigns", limit: "2", used: "2" }] },
    });
    expect(await campaignRows()).toHaveLength(2);
  });

  it("budget cap: with 80 open, 30 more is refused, naming the cap and the usage", async () => {
    await deployed("80");
    await expect(draft("30")).rejects.toMatchObject({
      code: "CONFLICT",
      message: "open-budget limit exceeded: this wallet has 80 of 100 USDC in use, which leaves no room for a 30 USDC campaign",
      details: { caps: [{ cap: "open_budget", limit: "100", used: "80" }] },
    });
    expect(await campaignRows()).toHaveLength(1);
    // What still fits is accepted, to the last stroop.
    await expect(draft("20.0000001")).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await draft("20")).budget).toBe("20.0000000");
  });

  it("a budget above the cap on its own is refused on the budget cap, with nothing open", async () => {
    await expect(draft("150")).rejects.toMatchObject({
      code: "CONFLICT",
      message: "open-budget limit exceeded: this wallet has 0 of 100 USDC in use, which leaves no room for a 150 USDC campaign",
    });
    expect(await campaignRows()).toHaveLength(0);
    expect((await draft("100")).budget).toBe("100.0000000");
  });

  it("names both caps when a campaign breaks both", async () => {
    await deployed("50");
    await deployed("50");
    const refusal = await draft("10").catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: "CONFLICT", details: { caps: [{ cap: "open_campaigns" }, { cap: "open_budget" }] } });
    expect((refusal as Error).message).toContain("2 of 2 open campaigns");
    expect((refusal as Error).message).toContain("100 of 100 USDC");
  });

  it("drafts pile up: three are saved, two deploy, and the third deploy is refused on the campaign cap", async () => {
    const [a, b, c] = [await draft("10", actor), await draft("10", actor), await draft("10", actor)];
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 0, openBudget: "0" });
    await deploy(a);
    await deploy(b);
    await expect(prepareDeploy(c.id, actor, escrow, openGate(), conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("this wallet has 2 of 2 open campaigns in use"),
    });
    // Refused before anything was recorded for the third campaign.
    expect((await opRows()).filter((o) => o.campaignId === c.id)).toEqual([]);
    expect((await campaignRow(c.id)).escrowContractId).toBeNull();
  });

  it("deploy adds the campaign to what the others use: the second of two 60 USDC drafts is refused on the budget cap", async () => {
    const [a, b] = [await draft("60"), await draft("60")];
    await deploy(a);
    await expect(prepareDeploy(b.id, actor, escrow, openGate(), conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "open-budget limit exceeded: this wallet has 60 of 100 USDC in use, which leaves no room for a 60 USDC campaign",
    });
    expect((await opRows()).filter((o) => o.campaignId === b.id)).toEqual([]);
  });

  it("a closed campaign frees the cap: a new one can be created and deployed", async () => {
    const a = await deployed("10");
    await deployed("10");
    await expect(draft("10")).rejects.toMatchObject({ code: "CONFLICT" });

    await fund(a);
    // A funded winner campaign closes after its deadline.
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, a.id));
    const closing = await prepareClose(a.id, actor, escrow, conn);
    await confirmClose({ campaignId: a.id, opId: closing.opId, signedXdr: closing.unsignedXdr }, actor, escrow, conn);
    expect((await campaignRow(a.id)).closedAt).toBeInstanceOf(Date);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "10" });

    const c = await draft("10");
    await deploy(c);
    expect((await campaignRow(c.id)).escrowContractId).not.toBeNull();
  });

  it("a deploy prepared while under the cap is refused once another one took the last place: the cap is checked again before it is sent", async () => {
    await deployed("10");
    const [b, c] = [await draft("10"), await draft("10")];
    // Both are prepared while one place is left, so each passes the check at prepare.
    const pb = await prepareDeploy(b.id, actor, escrow, openGate(), conn);
    const pc = await prepareDeploy(c.id, actor, escrow, openGate(), conn);
    await confirmDeploy({ campaignId: b.id, opId: pb.opId, signedXdr: pb.unsignedXdr }, actor, escrow, LIMITS, conn);
    expect(escrow.submits).toBe(2);

    await expect(confirmDeploy({ campaignId: c.id, opId: pc.opId, signedXdr: pc.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("this wallet has 2 of 2 open campaigns in use"),
    });
    // The signed transaction never reached the network and its record is as it was.
    expect(escrow.submits).toBe(2);
    expect((await opRows()).find((o) => o.id === pc.opId)?.status).toBe("intent");
    expect((await campaignRow(c.id)).escrowContractId).toBeNull();
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 2, openBudget: "20" });
  });

  it("the budget cap is checked at submit as well", async () => {
    const [a, b] = [await draft("60"), await draft("60")];
    const pa = await prepareDeploy(a.id, actor, escrow, openGate(), conn);
    const pb = await prepareDeploy(b.id, actor, escrow, openGate(), conn);
    await confirmDeploy({ campaignId: a.id, opId: pa.opId, signedXdr: pa.unsignedXdr }, actor, escrow, LIMITS, conn);
    await expect(confirmDeploy({ campaignId: b.id, opId: pb.opId, signedXdr: pb.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "open-budget limit exceeded: this wallet has 60 of 100 USDC in use, which leaves no room for a 60 USDC campaign",
    });
    expect(escrow.submits).toBe(1);
  });

  it("a deploy that is already confirmed is replayed before the caps and the wallet are looked at", async () => {
    const c = await deployed("50");
    const contractId = (await campaignRow(c.id)).escrowContractId;
    expect(contractId).not.toBeNull();
    // The op is confirmed, but the write of the contract id to the campaign was lost.
    await conn.update(campaigns).set({ escrowContractId: null }).where(eq(campaigns.id, c.id));

    // A gate that would refuse on every count: one campaign, 1 USDC, and a wallet with no account.
    const refusing = { limits: { maxOpenCampaigns: 1, maxOpenBudget: "1" }, account: reading({ kind: "no-account" }) };
    await expect(prepareDeploy(c.id, actor, escrow, refusing, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("deploy already confirmed"),
    });
    expect(refusing.account.reads).toBe(0);
    expect((await campaignRow(c.id)).escrowContractId).toBe(contractId);
    expect(escrow.submits).toBe(1);
  });

  it("counts each funder on its own", async () => {
    const other = { ...actor, pubkey: Keypair.random().publicKey() };
    await deployed("50", other);
    await deployed("50", other);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 0, openBudget: "0" });
    await expect(draft("100")).resolves.toMatchObject({ funderPubkey: FUNDER });
  });

  it("follows the limits it is given, in the check and in the message", async () => {
    const tight = { maxOpenCampaigns: 1, maxOpenBudget: "25" };
    await expect(draft("30", actor, tight)).rejects.toMatchObject({ message: expect.stringContaining("0 of 25 USDC in use") });
    const c = await draft("20", actor, tight);
    await deploy(c, actor, { ...openGate(), limits: tight });
    await expect(draft("10", actor, tight)).rejects.toMatchObject({
      message:
        "open-campaign limit reached: this wallet has 1 of 1 open campaigns in use: close one first, or abandon one that was never funded; " +
        "open-budget limit exceeded: this wallet has 20 of 25 USDC in use, which leaves no room for a 10 USDC campaign",
    });
    const wide = { maxOpenCampaigns: 5, maxOpenBudget: "1000" };
    await expect(draft("400", actor, wide)).resolves.toMatchObject({ budget: "400.0000000" });
  });
});

describe("the escrow a campaign gets", () => {
  it("is asked for with the campaign's own roles: the funder pays and releases, Proofwork approves, its resolver settles", async () => {
    const c = await draft("50");
    const build = vi.spyOn(escrow, "buildDeploy");
    await deploy(c);
    expect(build).toHaveBeenCalledExactlyOnceWith({
      engagementId: c.slug,
      title: c.title,
      description: c.brief,
      signer: FUNDER,
      roles: { funder: FUNDER, releaseSigner: FUNDER, approver: PLATFORM.ops, platformAdmin: PLATFORM.admin, platformOps: PLATFORM.ops, disputeResolver: c.disputeResolverPubkey },
      closeMilestone: { description: `campaign close · ${c.slug}`, amount: "0.0000001" },
    });
  });

  it("is not recorded while the contract answers for another campaign", async () => {
    const c = await draft("50");
    const d = await prepareDeploy(c.id, actor, escrow, openGate(), conn);
    const read = escrow.readOnChain.bind(escrow);
    vi.spyOn(escrow, "readOnChain").mockImplementation(async (id) => ({ ...(await read(id)), engagementId: "another-campaign" }));
    await expect(confirmDeploy({ campaignId: c.id, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "unresolved" } });
    expect((await campaignRow(c.id)).escrowContractId).toBeNull();
  });
});

describe("a campaign past its deadline", () => {
  const expire = (id: string) => conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 1000) }).where(eq(campaigns.id, id));
  const refusal = { code: "CONFLICT", message: expect.stringContaining("deadline has passed") };

  it("is not deployed: neither a new deploy nor one prepared before the deadline goes out", async () => {
    const c = await draft("20");
    const prepared = await prepareDeploy(c.id, actor, escrow, openGate(), conn);
    const submits = escrow.submits;
    await expire(c.id);
    await expect(confirmDeploy({ campaignId: c.id, opId: prepared.opId, signedXdr: prepared.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject(refusal);
    const d = await draft("20");
    await expire(d.id);
    await expect(prepareDeploy(d.id, actor, escrow, openGate(), conn)).rejects.toMatchObject(refusal);
    expect(escrow.submits).toBe(submits);
  });

  it("is not funded: neither a new fund nor one prepared before the deadline goes out", async () => {
    const a = await deployed("20");
    const b = await deployed("20");
    const prepared = await prepareFund(a.id, actor, escrow, openGate(), conn);
    const submits = escrow.submits;
    await expire(a.id);
    await expect(confirmFund({ campaignId: a.id, opId: prepared.opId, signedXdr: prepared.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject(refusal);
    await expire(b.id);
    await expect(prepareFund(b.id, actor, escrow, openGate(), conn)).rejects.toMatchObject(refusal);
    expect(escrow.submits).toBe(submits);
    expect((await campaignRow(a.id)).fundedAt).toBeNull();
  });
});

describe("abandoning a deployed campaign that was never funded", () => {
  it("closes it without touching the chain, frees the cap, and the campaign can no longer be funded", async () => {
    const a = await deployed("60");
    const b = await deployed("40");
    await expect(draft("10")).rejects.toMatchObject({ code: "CONFLICT" });
    // A fund prepared before the campaign is abandoned, never signed and by now expired.
    const stale = await prepareFund(a.id, actor, escrow, openGate(), conn);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
    const submits = escrow.submits;

    const closed = await abandonCampaign(a.id, actor, escrow, conn);
    expect(closed.closedAt).toBeInstanceOf(Date);
    expect(closed.fundedAt).toBeNull();
    expect(escrow.submits).toBe(submits);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "40" });

    // The cap is free again: a new campaign is created and deployed.
    const c = await draft("60");
    await deploy(c);
    expect((await campaignRow(c.id)).escrowContractId).not.toBeNull();

    // No money goes into the abandoned one, by a new fund or by the one prepared earlier.
    await expect(prepareFund(a.id, actor, escrow, openGate(), conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign is closed" });
    await expect(confirmFund({ campaignId: a.id, opId: stale.opId, signedXdr: stale.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "campaign is closed",
    });
    expect(escrow.submits).toBe(submits + 1); // the deploy of the new campaign, nothing else
    expect((await escrow.getEscrow((await campaignRow(a.id)).escrowContractId ?? "")).balance).toBe("0");
    await expect(abandonCampaign(a.id, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign already closed" });
    expect((await campaignRow(b.id)).closedAt).toBeNull();
  });

  it("is refused for a funded campaign", async () => {
    const c = await deployed("50");
    await fund(c);
    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("campaign is funded") });
    expect((await campaignRow(c.id)).closedAt).toBeNull();
  });

  it.each(["submitted", "failed", "confirmed"] as const)("is refused when a fund transaction was sent and its record is %s", async (status) => {
    const c = await deployed("50");
    const f = await prepareFund(c.id, actor, escrow, openGate(), conn);
    await conn.update(escrowOps).set({ status }).where(eq(escrowOps.id, f.opId));
    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("a fund transaction was sent for this campaign"),
    });
    expect((await campaignRow(c.id)).closedAt).toBeNull();
  });

  it("is refused from a cent up, when somebody's money would be left behind, and not for less", async () => {
    const c = await deployed("50");
    const state = escrow.escrows.get((await campaignRow(c.id)).escrowContractId ?? "");
    if (!state) throw new Error("escrow missing");

    state.balance = "0.01";
    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("the escrow holds 0.01 USDC, so this campaign cannot be abandoned") });

    state.balance = "0.0099999";
    // A fund that was prepared, never sent and has expired is no reason to keep it either.
    await prepareFund(c.id, actor, escrow, openGate(), conn);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 });
    await abandonCampaign(c.id, actor, escrow, conn);
    expect((await campaignRow(c.id)).closedAt).not.toBeNull();
  });

  it("is refused when the escrow holds money the app has no record of: a fund signed and sent outside the app", async () => {
    const c = await deployed("50");
    const f = await prepareFund(c.id, actor, escrow, openGate(), conn);
    // The prepared transaction reaches the network without the app: its record stays `intent`.
    await escrow.submit(f.unsignedXdr);
    expect((await opRows()).find((o) => o.id === f.opId)?.status).toBe("intent");
    expect((await escrow.getEscrow((await campaignRow(c.id)).escrowContractId ?? "")).balance).toBe("50");

    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("a fund transaction of this campaign reached the escrow"),
    });
    expect((await campaignRow(c.id)).closedAt).toBeNull();
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "50" });
  });

  it("is refused with a try-again message when the escrow cannot be read, and the failure is logged", async () => {
    const c = await deployed("50");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const read = vi.spyOn(escrow, "readOnChain").mockRejectedValue(new Error("trustless work unreachable"));
    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({ code: "ESCROW", message: "couldn't read the escrow, try again" });
    expect(read).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("escrow read failed before abandon", { campaignId: c.id, err: "trustless work unreachable" });
    expect((await campaignRow(c.id)).closedAt).toBeNull();

    // Once the escrow answers and is empty, the same call goes through.
    read.mockRestore();
    expect((await abandonCampaign(c.id, actor, escrow, conn)).closedAt).toBeInstanceOf(Date);
  });

  it("is refused when a fund is prepared while the escrow is being read, and the campaign stays open", async () => {
    const c = await deployed("50");
    const read = escrow.readOnChain.bind(escrow);
    // The funder presses Fund in another tab, between the app's own checks and its write.
    vi.spyOn(escrow, "readOnChain").mockImplementationOnce(async (id) => {
      const before = await read(id);
      await prepareFund(c.id, actor, escrow, openGate(), conn);
      return before;
    });
    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign changed; reload and try again" });
    expect((await campaignRow(c.id)).closedAt).toBeNull();
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "50" });
  });

  it.each(["fundedAt", "closedAt"] as const)("is refused when %s is written while the escrow is being read, and what was written stays", async (column) => {
    const c = await deployed("50");
    const read = escrow.readOnChain.bind(escrow);
    const at = new Date(Date.now() - 60_000);
    vi.spyOn(escrow, "readOnChain").mockImplementationOnce(async (id) => {
      const before = await read(id);
      await conn.update(campaigns).set({ [column]: at }).where(eq(campaigns.id, c.id));
      return before;
    });
    await expect(abandonCampaign(c.id, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign changed; reload and try again" });
    expect(await campaignRow(c.id)).toMatchObject({ fundedAt: null, closedAt: null, [column]: at });
  });

  it("is refused for a draft, and for a wallet that does not own the campaign", async () => {
    const d = await draft("50");
    await expect(abandonCampaign(d.id, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("not deployed") });
    const c = await deployed("50");
    await expect(abandonCampaign(c.id, { pubkey: Keypair.random().publicKey() }, escrow, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect((await campaignRow(c.id)).closedAt).toBeNull();
  });
});

describe("assessFunding", () => {
  it("is ready when the wallet covers the budget and the fees still ahead of it", () => {
    expect(assessFunding(wallet("50", "1"), "50", "deploy")).toEqual({ status: "ready", usdc: "50", xlm: "1" });
    expect(assessFunding(wallet("50", "0.5"), "50", "fund")).toEqual({ status: "ready", usdc: "50", xlm: "0.5" });
  });

  it("needs the fees of two transactions before deploy and of one before fund", () => {
    expect(TX_FEE_FLOOR_XLM).toBe("0.5");
    expect([feeFloor("deploy"), feeFloor("fund")]).toEqual(["1", "0.5"]);
    expect(assessFunding(wallet("50", "0.9999999"), "50", "deploy")).toEqual({
      status: "not-ready",
      missing: [{ item: "xlm", have: "0.9999999", need: "1" }],
    });
    expect(assessFunding(wallet("50", "0.9999999"), "50", "fund").status).toBe("ready");
    expect(assessFunding(wallet("50", "0.4999999"), "50", "fund")).toEqual({
      status: "not-ready",
      missing: [{ item: "xlm", have: "0.4999999", need: "0.5" }],
    });
  });

  it("lists everything a wallet with no account lacks, at once", () => {
    expect(assessFunding({ kind: "no-account" }, "50", "deploy")).toEqual({
      status: "not-ready",
      missing: [
        { item: "account" },
        { item: "trustline" },
        { item: "usdc", have: "0", need: "50" },
        { item: "xlm", have: "0", need: "1.5", forTrustline: true },
      ],
    });
  });

  it("counts the reserve of a missing trustline in the XLM needed, so the shortage shows before the line is added", () => {
    expect(TRUSTLINE_RESERVE_XLM).toBe("0.5");
    // 2.2 XLM and no subentries: 1.2 XLM free. Deploy and fund need 1, and the trustline will lock 0.5 more.
    const account = funderAccountFrom(horizonAccount(null, "2.2000000"), USDC_ISSUER);
    expect(account).toMatchObject({ kind: "account", usdc: null, xlm: { spendable: "1.2" } });
    expect(assessFunding(account, "50", "deploy")).toEqual({
      status: "not-ready",
      missing: [{ item: "trustline" }, { item: "usdc", have: "0", need: "50" }, { item: "xlm", have: "1.2", need: "1.5", forTrustline: true }],
    });
    // With the line in place the same free XLM is enough: the reserve is already out of it.
    expect(assessFunding(wallet("50", "1.2"), "50", "deploy").status).toBe("ready");
    // 0.5 more free and the wallet without the line lacks only the line and the USDC.
    expect(assessFunding(wallet(null, "1.5"), "50", "deploy")).toEqual({
      status: "not-ready",
      missing: [{ item: "trustline" }, { item: "usdc", have: "0", need: "50" }],
    });
    expect(describeMissing({ item: "xlm", have: "1.2", need: "1.5", forTrustline: true })).toMatch(
      /needs 1\.5 XLM, 0\.5 XLM of it for the reserve the USDC trustline will hold\./,
    );
  });

  it("lists the trustline and the USDC for an account without the line", () => {
    expect(assessFunding(wallet(null), "50", "deploy")).toEqual({
      status: "not-ready",
      missing: [{ item: "trustline" }, { item: "usdc", have: "0", need: "50" }],
    });
  });

  it("compares amounts as decimals, to the stroop", () => {
    expect(assessFunding(wallet("49.9999999"), "50", "deploy")).toEqual({
      status: "not-ready",
      missing: [{ item: "usdc", have: "49.9999999", need: "50" }],
    });
    expect(assessFunding(wallet("50.0000000"), "50", "deploy").status).toBe("ready");
    // 0.1 + 0.2 as floats is not 0.3; as stroops it is.
    expect(assessFunding(wallet("0.3"), "0.3000000", "fund").status).toBe("ready");
    // A budget beyond what a float holds exactly is still compared exactly.
    expect(assessFunding(wallet("9007199254740993"), "9007199254740993.0000001", "fund").status).toBe("not-ready");
  });

  it("counts what can be spent, not the balance", () => {
    const tiedUp = { ...wallet("50"), usdc: { balance: "50", sellingLiabilities: "20", spendable: "30" } };
    expect(assessFunding(tiedUp, "50", "fund")).toEqual({ status: "not-ready", missing: [{ item: "usdc", have: "30", need: "50" }] });
  });

  it("says what to do about each missing item", () => {
    expect(describeMissing({ item: "account" })).toMatch(/Activate it/);
    expect(describeMissing({ item: "trustline" })).toMatch(/Add the USDC trustline/);
    const usdc = describeMissing({ item: "usdc", have: "3", need: "50" });
    expect(usdc).toContain("3 USDC");
    expect(usdc).toContain("50 USDC");
    expect(usdc).toContain(USDC_FAUCET_URL);
    expect(usdc).toContain("Stellar Testnet");
    expect(describeMissing({ item: "xlm", have: "0.2", need: "1" })).toMatch(/has 0\.2 XLM free.*needs 1 XLM\. /);
  });
});

describe("readiness gate on deploy and fund", () => {
  const ready = () => ({ limits: LIMITS, account: reading(wallet("50", "5")) });
  const gateFor = (account: FunderAccountReader) => ({ limits: LIMITS, account });
  const down: FunderAccountReader = async () => {
    throw new Error("Horizon answered 503");
  };

  it("ready: the deploy and the fund transactions are built, each after one read of the funder's wallet", async () => {
    const c = await draft("50");
    const seen: string[] = [];
    const account: FunderAccountReader = async (pubkey) => {
      seen.push(pubkey);
      return wallet("50", "5");
    };
    const d = await prepareDeploy(c.id, actor, escrow, gateFor(account), conn);
    expect(d.unsignedXdr).not.toBe("");
    await confirmDeploy({ campaignId: c.id, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
    const f = await prepareFund(c.id, actor, escrow, { limits: LIMITS, account: account }, conn);
    await confirmFund({ campaignId: c.id, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
    expect((await campaignRow(c.id)).fundedAt).toBeInstanceOf(Date);
    expect(seen).toEqual([FUNDER, FUNDER]);
    expect(await fundingReadiness(FUNDER, "50", "deploy", ready().account)).toEqual({ status: "ready", usdc: "50", xlm: "5" });
  });

  it.each([
    ["no account", { kind: "no-account" } as const, /does not exist on Stellar testnet.*Activate it/],
    ["no trustline", wallet(null, "5"), /no USDC trustline\. Add the USDC trustline/],
    ["short of USDC", wallet("49.9999999", "5"), /has 49\.9999999 USDC to spend and the budget is 50 USDC.*faucet\.circle\.com/],
    ["short of XLM", wallet("50", "0.2"), /has 0\.2 XLM free for network fees and needs 1 XLM/],
    ["a second signature", { ...wallet("50", "5"), signing: { weight: 1, needed: 2 } }, /counts for 1 and an escrow transaction needs 2/],
  ])("%s: the deploy is refused with what is missing, and no op is recorded", async (_label, account, message) => {
    const c = await draft("50");
    const reader = reading(account);
    const refusal = await prepareDeploy(c.id, actor, escrow, gateFor(reader), conn).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: "CONFLICT", message: expect.stringMatching(message) });
    expect((refusal as Error).message).toMatch(/^your wallet is not ready to deploy the escrow\. /);
    expect(reader.reads).toBe(1);
    expect(await opRows()).toEqual([]);
    expect((await campaignRow(c.id)).escrowContractId).toBeNull();
  });

  it("no account: the refusal lists all four missing items at once", async () => {
    const c = await draft("50");
    const refusal = await prepareDeploy(c.id, actor, escrow, gateFor(reading({ kind: "no-account" })), conn).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ details: { missing: [{ item: "account" }, { item: "trustline" }, { item: "usdc" }, { item: "xlm" }] } });
  });

  it("short of USDC: the fund is refused too, and no fund op is recorded", async () => {
    const c = await deployed("50");
    const reader = reading(wallet("12.5", "5"));
    await expect(prepareFund(c.id, actor, escrow, { limits: LIMITS, account: reader }, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/^your wallet is not ready to fund the budget\. The wallet has 12\.5 USDC to spend and the budget is 50 USDC\./),
      details: { missing: [{ item: "usdc", have: "12.5", need: "50" }] },
    });
    expect((await opRows()).filter((o) => o.kind === "fund")).toEqual([]);
    expect((await campaignRow(c.id)).fundedAt).toBeNull();
  });

  it("a fund needs the fee of one transaction only", async () => {
    const c = await deployed("50");
    await expect(prepareFund(c.id, actor, escrow, { limits: LIMITS, account: reading(wallet("50", "0.6")) }, conn)).resolves.toMatchObject({ kind: "fund" });
  });

  it("Horizon down: readiness is not checked, deploy and fund are refused with a try-again message, and the failure is logged", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    expect(await fundingReadiness(FUNDER, "50", "deploy", down)).toEqual({ status: "unchecked" });

    const c = await draft("50");
    await expect(prepareDeploy(c.id, actor, escrow, gateFor(down), conn)).rejects.toMatchObject({
      code: "LEDGER",
      message: "couldn't check your wallet on Stellar, try again",
    });
    expect(await opRows()).toEqual([]);

    await deploy(c);
    await expect(prepareFund(c.id, actor, escrow, { limits: LIMITS, account: down }, conn)).rejects.toMatchObject({ code: "LEDGER", message: expect.stringContaining("try again") });
    expect((await opRows()).filter((o) => o.kind === "fund")).toEqual([]);
    expect(warn).toHaveBeenCalledWith("funder wallet read failed", { wallet: FUNDER, step: "fund", err: "Horizon answered 503" });
    expect(warn).toHaveBeenCalledTimes(3);
  });

  it("only a failed read is reported as not checked: an error in the rules is thrown, not blamed on Stellar", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    await expect(fundingReadiness(FUNDER, "not an amount", "deploy", reading(wallet("50", "5")))).rejects.toMatchObject({ code: "VALIDATION" });
    expect(warn).not.toHaveBeenCalled();
  });

  it("a fund already on chain is reconciled without reading the wallet, which the budget has left", async () => {
    const c = await deployed("50");
    const f = await prepareFund(c.id, actor, escrow, ready(), conn);
    // The transaction lands, but the server never records the answer: the op stays `submitted`.
    await escrow.submit(f.unsignedXdr);
    await conn.update(escrowOps).set({ status: "submitted", updatedAt: new Date(Date.now() - STALE_SUBMITTED_MS - 1000) }).where(eq(escrowOps.id, f.opId));

    const emptied = reading(wallet("0", "5"));
    await expect(prepareFund(c.id, actor, escrow, { limits: LIMITS, account: emptied }, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("fund already confirmed"),
    });
    expect(emptied.reads).toBe(0);
    expect((await campaignRow(c.id)).fundedAt).toBeInstanceOf(Date);
    expect((await opRows()).find((o) => o.id === f.opId)?.status).toBe("confirmed");
  });

  it("a fund that failed without landing is rebuilt only for a wallet that is ready", async () => {
    const c = await deployed("50");
    const f = await prepareFund(c.id, actor, escrow, ready(), conn);
    await conn.update(escrowOps).set({ status: "failed", error: "send-transaction timed out" }).where(eq(escrowOps.id, f.opId));

    await expect(prepareFund(c.id, actor, escrow, { limits: LIMITS, account: reading(wallet("0", "5")) }, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("not ready to fund the budget"),
    });
    expect((await opRows()).find((o) => o.id === f.opId)?.status).toBe("failed");

    const rebuilt = await prepareFund(c.id, actor, escrow, ready(), conn);
    expect(rebuilt.opId).toBe(f.opId);
    expect((await opRows()).find((o) => o.id === f.opId)?.status).toBe("intent");
  });
});

/**
 * The real route handlers and server components, with a signed session
 * cookie. Only the database, the escrow provider (the in-memory fake) and
 * Horizon (a fetch stub) are swapped. The caps are set in the environment to
 * values that are not the defaults, so a page or a message that shows 3 and
 * 250 read them from there.
 */
describe("caps and readiness through the routes and pages", () => {
  const HORIZON = "https://horizon-testnet.stellar.org";
  const ORIGIN = "https://proofwork.test";

  /** What Horizon answers for the funder's account in this test, and every URL it was asked for. */
  let horizon: () => FakeReply;
  let asked: string[];

  beforeEach(async () => {
    // A fresh environment and fresh modules for every test: nothing an earlier test loaded or cached
    // (the parsed environment, the in-memory rate limiter) carries into the routes and pages below.
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
    vi.stubEnv("STELLAR_NETWORK", "testnet");
    vi.stubEnv("TW_API_KEY", "k".repeat(16));
    // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
    vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
    vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
    vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
    vi.stubEnv("SESSION_SECRET", "s".repeat(43));
    vi.stubEnv("APP_HOSTS", "https://proofwork.test");
    vi.stubEnv("FUNDER_MAX_OPEN_CAMPAIGNS", "3");
    vi.stubEnv("FUNDER_MAX_OPEN_BUDGET", "250");

    asked = [];
    horizon = () => ({ status: 200, body: horizonAccount("1000.0000000") });
    // Only the funder's account may be read: any other request fails the test that made it.
    vi.stubGlobal(
      "fetch",
      horizonAccountsOnly((url) => {
        asked.push(url);
        return horizon();
      }),
    );
    await changeRole({ pubkey: FUNDER, role: "funder", action: "grant" }, { via: "script" }, conn);
    const { encodeSession } = await import("@/lib/session");
    world.jar.set("pw_session", encodeSession(FUNDER));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const post = (path: string, body: unknown) =>
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
  const forCampaign = (id: string) => ({ params: Promise.resolve({ id }) });
  const body = (budget: string) => ({ ...base, title: "Launch week", budget });

  async function createCall(budget: string): Promise<Response> {
    const { POST } = await import("@/app/api/campaigns/route");
    return POST(post("/api/campaigns", body(budget)));
  }

  async function escrowCall(id: string, payload: unknown): Promise<Response> {
    const { POST } = await import("@/app/api/campaigns/[id]/escrow/route");
    return POST(post(`/api/campaigns/${id}/escrow`, payload), forCampaign(id));
  }

  async function payoutsCall(id: string, payload: unknown): Promise<Response> {
    const { POST } = await import("@/app/api/campaigns/[id]/payouts/route");
    return POST(post(`/api/campaigns/${id}/payouts`, payload), forCampaign(id));
  }

  async function created(budget: string): Promise<{ id: string; slug: string }> {
    const res = await createCall(budget);
    expect(res.status).toBe(200);
    return (await res.json()) as { id: string; slug: string };
  }

  async function escrowStep(id: string, kind: "deploy" | "fund"): Promise<void> {
    const prepared = await escrowCall(id, { action: "prepare", kind });
    expect(prepared.status).toBe(200);
    const { opId, unsignedXdr } = (await prepared.json()) as { opId: string; unsignedXdr: string };
    expect((await escrowCall(id, { action: "submit", kind, opId, signedXdr: unsignedXdr })).status).toBe(200);
  }

  async function newCampaignPage(): Promise<string> {
    const { default: Page } = await import("@/app/(workspace)/campaigns/new/page");
    return renderToStaticMarkup((await Page()) as ReactElement);
  }

  async function campaignPage(slug: string): Promise<string> {
    const { default: Page } = await import("@/app/(workspace)/campaigns/[slug]/page");
    return renderToStaticMarkup((await Page({ params: Promise.resolve({ slug }) })) as ReactElement);
  }

  /** Whether the button whose text starts with `label` (a regex source) is disabled; a missing button fails the test. */
  const disabled = (html: string, label: string) => {
    const m = new RegExp(`<button([^>]*)>(?:<span[^>]*>)*${label}`).exec(html);
    if (!m) throw new Error(`no "${label}" button on the page`);
    return /disabled=""/.test(m[1] ?? "");
  };

  it("with a pinned resolver the page shows it read-only and the route refuses any other key", async () => {
    const pinned = Keypair.random().publicKey();
    vi.stubEnv("DEFAULT_DISPUTE_RESOLVER_PUBKEY", pinned);
    // The session import in beforeEach parsed the environment already: start from fresh modules.
    vi.resetModules();
    const html = await newCampaignPage();
    const inputs = html.match(/<input[^>]*name="disputeResolverPubkey"[^>]*>/g) ?? [];
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('type="hidden"');
    expect(inputs[0]).toContain(`value="${pinned}"`);

    const refused = await createCall("40");
    expect(refused.status).toBe(400);
    expect(await campaignRows()).toHaveLength(0);
    const { POST } = await import("@/app/api/campaigns/route");
    const ok = await POST(post("/api/campaigns", { ...body("40"), disputeResolverPubkey: pinned }));
    expect(ok.status).toBe(200);
  });

  it("the new-campaign page shows both limits and the current usage, from the environment", async () => {
    const empty = await newCampaignPage();
    expect(empty).toContain("0 of 3 in use");
    expect(empty).toContain("0 USDC of 250 USDC in use, 250 USDC left");
    expect(empty).toContain("A campaign starts to count when its escrow is deployed and stops when it is closed.");
    expect(empty).toContain("be created while a limit is reached");

    const { id } = await created("40");
    // A draft counts for nothing until its escrow is deployed.
    expect(await newCampaignPage()).toContain("0 of 3 in use");
    await escrowStep(id, "deploy");
    const html = await newCampaignPage();
    expect(html).toContain("1 of 3 in use");
    expect(html).toContain("40 USDC of 250 USDC in use, 210 USDC left");
    // No limit is reached; Save waits only on the empty form's prizes, and says so.
    expect(html).not.toContain("limit, so a new campaign can");
    expect(disabled(html, "Save campaign")).toBe(true);
    expect(html).toContain("Set a budget.");
  });

  it("a refused create answers 409 with the environment's limit in the message and stores nothing", async () => {
    const res = await createCall("300");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: "CONFLICT",
      message: "open-budget limit exceeded: this wallet has 0 of 250 USDC in use, which leaves no room for a 300 USDC campaign",
    });
    expect(await campaignRows()).toHaveLength(0);
    // Above the default of 100 and under the configured 250.
    expect((await createCall("150")).status).toBe(200);
  });

  it("at the campaign cap the page says so, the form is off and the routes refuse create and deploy", async () => {
    const spare = await created("10");
    for (let i = 0; i < 3; i++) await escrowStep((await created("10")).id, "deploy");

    const html = await newCampaignPage();
    expect(html).toContain("3 of 3 in use");
    expect(html).toContain("You have reached the open-campaign limit, so a new campaign can&#x27;t be created.");
    expect(disabled(html, "Save campaign")).toBe(true);

    const create = await createCall("10");
    expect(create.status).toBe(409);
    expect(await create.json()).toMatchObject({ message: expect.stringContaining("3 of 3 open campaigns") });

    const deployRes = await escrowCall(spare.id, { action: "prepare", kind: "deploy" });
    expect(deployRes.status).toBe(409);
    expect(await deployRes.json()).toMatchObject({ error: "CONFLICT", message: expect.stringContaining("3 of 3 open campaigns") });
    expect((await opRows()).filter((o) => o.campaignId === spare.id)).toEqual([]);
    expect(await campaignRows()).toHaveLength(4);
  });

  it("reads the session wallet at the configured Horizon host, once for the page and once for the deploy", async () => {
    const { id, slug } = await created("50");
    const html = await campaignPage(slug);
    expect(asked).toEqual([`${HORIZON}/accounts/${FUNDER}`]);
    expect(html).toContain("Ready");
    expect(html).toContain("1000 USDC to spend");
    expect(disabled(html, "1 · Deploy escrow")).toBe(false);

    expect((await escrowCall(id, { action: "prepare", kind: "deploy" })).status).toBe(200);
    expect(asked).toEqual([`${HORIZON}/accounts/${FUNDER}`, `${HORIZON}/accounts/${FUNDER}`]);
  });

  it("not ready: the campaign page lists every missing item at once and the deploy button is off", async () => {
    horizon = () => ({ status: 404, body: { status: 404 } });
    const { id, slug } = await created("50");
    const html = await campaignPage(slug);
    expect(html).toContain("Not ready");
    expect(html).toContain("The account does not exist on Stellar testnet yet.");
    expect(html).toContain("The account has no USDC trustline.");
    expect(html).toContain("The wallet has 0 USDC to spend and the budget is 50 USDC.");
    expect(html).toContain("The wallet has 0 XLM free for network fees and needs 1.5 XLM, 0.5 XLM of it for the reserve the USDC trustline will hold.");
    expect(html).toContain(`href="${USDC_FAUCET_URL}"`);
    expect(html).toContain("Activate testnet account");
    expect(html).toContain("Check again");
    expect(disabled(html, "1 · Deploy escrow")).toBe(true);

    const res = await escrowCall(id, { action: "prepare", kind: "deploy" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "CONFLICT", message: expect.stringContaining("not ready to deploy the escrow") });
    expect(await opRows()).toEqual([]);
  });

  it("short of USDC after deploy: the page shows balance and budget and the fund is refused", async () => {
    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    horizon = () => ({ status: 200, body: horizonAccount("12.5000000") });
    const html = await campaignPage(slug);
    expect(html).toContain("The wallet has 12.5 USDC to spend and the budget is 50 USDC.");
    expect(html).not.toContain("no USDC trustline");
    expect(disabled(html, "2 · Fund budget")).toBe(true);

    const res = await escrowCall(id, { action: "prepare", kind: "fund" });
    expect(res.status).toBe(409);
    expect((await opRows()).filter((o) => o.kind === "fund")).toEqual([]);
  });

  it("Horizon down: the page shows the wallet as not checked with a retry, and deploy answers 502 with a try-again message", async () => {
    // The logger the routes use, loaded after this test's module reset.
    const warn = vi.spyOn((await import("@/lib/logger")).log, "warn").mockImplementation(() => undefined);
    horizon = () => ({ status: 503, body: {} });
    const { id, slug } = await created("50");
    const html = await campaignPage(slug);
    expect(html).toContain("Not checked");
    expect(html).toContain("Deploy and fund stay off until it has.");
    expect(html).toContain("Retry");
    expect(disabled(html, "1 · Deploy escrow")).toBe(true);

    const res = await escrowCall(id, { action: "prepare", kind: "deploy" });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: "LEDGER", message: "couldn't check your wallet on Stellar, try again" });
    expect(await opRows()).toEqual([]);
    expect(warn).toHaveBeenCalledWith("funder wallet read failed", expect.objectContaining({ wallet: FUNDER, err: "Horizon answered 503" }));
  });

  it("a fund already sent keeps its button on while the wallet reads as short, so the escrow can be read", async () => {
    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    const prepared = await escrowCall(id, { action: "prepare", kind: "fund" });
    const { opId, unsignedXdr } = (await prepared.json()) as { opId: string; unsignedXdr: string };
    await escrow.submit(unsignedXdr);
    await conn.update(escrowOps).set({ status: "submitted", updatedAt: new Date(Date.now() - STALE_SUBMITTED_MS - 1000) }).where(eq(escrowOps.id, opId));
    horizon = () => ({ status: 200, body: horizonAccount("0.0000000") });

    const html = await campaignPage(slug);
    expect(html).toContain("Not ready");
    expect(html).toContain("A fund transaction was already sent for this campaign, so the Fund budget button stays on.");
    expect(html).toContain("Pressing it reads the escrow");
    expect(disabled(html, "2 · Fund budget")).toBe(false);
    // Nothing was ever "not sent" here, so the campaign cannot be abandoned.
    expect(html).not.toContain("Abandon this campaign");
    expect((await escrowCall(id, { action: "abandon" })).status).toBe(409);

    // The same when Horizon cannot answer: the panel must not say the fund stays off beside a button that is on.
    vi.spyOn((await import("@/lib/logger")).log, "warn").mockImplementation(() => undefined);
    horizon = () => ({ status: 503, body: {} });
    const unchecked = await campaignPage(slug);
    expect(unchecked).toContain("Not checked");
    expect(unchecked).toContain("so the Fund budget button stays on.");
    expect(unchecked).not.toContain("Deploy and fund stay off");
    expect(disabled(unchecked, "2 · Fund budget")).toBe(false);
    horizon = () => ({ status: 200, body: horizonAccount("0.0000000") });

    const res = await escrowCall(id, { action: "prepare", kind: "fund" });
    expect(await res.json()).toMatchObject({ error: "CONFLICT", message: expect.stringContaining("fund already confirmed") });
    expect((await campaignRow(id)).fundedAt).toBeInstanceOf(Date);
  });

  it("a draft that does not fit under the limits says so on its page and keeps deploy off, although the wallet is ready", async () => {
    const spare = await created("10");
    for (let i = 0; i < 3; i++) await escrowStep((await created("10")).id, "deploy");

    const html = await campaignPage(spare.slug);
    expect(html).toContain("Ready");
    expect(html).toContain("be deployed while a limit is reached: open-campaign limit reached: this wallet has 3 of 3 open campaigns in use: close one first, or abandon one that was never funded.");
    expect(disabled(html, "1 · Deploy escrow")).toBe(true);

    // A draft that fits shows no such line and can deploy.
    const closing = (await campaignRows()).find((c) => c.escrowContractId !== null);
    if (!closing) throw new Error("no deployed campaign");
    expect((await escrowCall(closing.id, { action: "abandon" })).status).toBe(200);
    const fits = await campaignPage(spare.slug);
    expect(fits).not.toContain("while a limit is reached:");
    expect(disabled(fits, "1 · Deploy escrow")).toBe(false);
  });

  it("the budget limit shows on the draft page as well", async () => {
    const big = await created("200");
    await escrowStep((await created("100")).id, "deploy");
    const html = await campaignPage(big.slug);
    expect(html).toContain("open-budget limit exceeded: this wallet has 100 of 250 USDC in use, which leaves no room for a 200 USDC campaign.");
    expect(disabled(html, "1 · Deploy escrow")).toBe(true);
  });

  it("two deploys prepared for the last place under the cap: the second signed one is refused at submit and never sent", async () => {
    for (let i = 0; i < 2; i++) await escrowStep((await created("10")).id, "deploy");
    const prepared = [];
    for (const d of [await created("10"), await created("10")]) {
      const res = await escrowCall(d.id, { action: "prepare", kind: "deploy" });
      expect(res.status).toBe(200);
      prepared.push({ id: d.id, ...((await res.json()) as { opId: string; unsignedXdr: string }) });
    }
    const statuses = [];
    for (const p of prepared) {
      statuses.push((await escrowCall(p.id, { action: "submit", kind: "deploy", opId: p.opId, signedXdr: p.unsignedXdr })).status);
    }
    expect(statuses).toEqual([200, 409]);
    expect(escrow.submits).toBe(3);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 3, openBudget: "30" });
  });

  it("the fund step needs the fee of one transaction: 0.7 XLM free after deploy is ready, with the fund button on", async () => {
    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    // 2.2 XLM with one subentry: 1.5 XLM of reserve, 0.7 XLM free. Short of the 1 XLM a deploy needs, enough for a fund.
    horizon = () => ({ status: 200, body: horizonAccount("50.0000000", "2.2000000") });
    const html = await campaignPage(slug);
    expect(html).toContain("Ready");
    expect(html).toContain("This wallet can fund the budget: 50 USDC to spend and 0.7 XLM free for network fees.");
    expect(disabled(html, "2 · Fund budget")).toBe(false);
    expect((await escrowCall(id, { action: "prepare", kind: "fund" })).status).toBe(200);

    // The same wallet on a draft is short: deploy needs the fees of two transactions.
    const other = await created("50");
    const draftPage = await campaignPage(other.slug);
    expect(draftPage).toContain("The wallet has 0.7 XLM free for network fees and needs 1 XLM.");
    expect(disabled(draftPage, "1 · Deploy escrow")).toBe(true);
  });

  it("the form's open-budget block: budget used up with a campaign slot free says so and Save is off", async () => {
    await escrowStep((await created("250")).id, "deploy");
    const html = await newCampaignPage();
    expect(html).toContain("1 of 3 in use");
    expect(html).toContain("250 USDC of 250 USDC in use");
    expect(html).not.toContain("USDC left");
    expect(html).toContain("You have reached the open-budget limit, so a new campaign can&#x27;t be created.");
    expect(html).not.toContain("open-campaign limit");
    expect(disabled(html, "Save campaign")).toBe(true);
  });

  it("a deployed campaign that was never funded can be abandoned from its page, and that frees the cap", async () => {
    const { id, slug } = await created("250");
    await escrowStep(id, "deploy");
    const html = await campaignPage(slug);
    expect(html).toContain("Abandon this campaign instead");
    expect((await createCall("10")).status).toBe(409);

    const submits = escrow.submits;
    const res = await escrowCall(id, { action: "abandon" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ closedAt: expect.any(String) });
    expect(escrow.submits).toBe(submits);
    expect((await campaignRow(id)).closedAt).toBeInstanceOf(Date);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 0, openBudget: "0" });
    expect((await createCall("10")).status).toBe(200);

    // Closed: no escrow controls, and neither fund step is served.
    const after = await campaignPage(slug);
    expect(after).toContain(">Abandoned<");
    expect(after).not.toContain("2 · Fund budget");
    expect(after).not.toContain("Abandon this campaign");
    const fundRes = await escrowCall(id, { action: "prepare", kind: "fund" });
    expect(fundRes.status).toBe(409);
    expect(await fundRes.json()).toMatchObject({ message: "campaign is closed" });
  });

  it("abandon reads the escrow first: 502 with a try-again message when it cannot be read, 409 when it holds money", async () => {
    const { id } = await created("50");
    await escrowStep(id, "deploy");
    vi.spyOn((await import("@/lib/logger")).log, "warn").mockImplementation(() => undefined);
    const read = vi.spyOn(escrow, "readOnChain").mockRejectedValue(new Error("trustless work unreachable"));
    const down = await escrowCall(id, { action: "abandon" });
    expect(down.status).toBe(502);
    expect(await down.json()).toMatchObject({ error: "ESCROW", message: "couldn't read the escrow, try again" });
    expect((await campaignRow(id)).closedAt).toBeNull();
    read.mockRestore();

    const prepared = await escrowCall(id, { action: "prepare", kind: "fund" });
    const { unsignedXdr } = (await prepared.json()) as { unsignedXdr: string };
    await escrow.submit(unsignedXdr);
    const holds = await escrowCall(id, { action: "abandon" });
    expect(holds.status).toBe(409);
    expect(await holds.json()).toMatchObject({ error: "CONFLICT", message: expect.stringContaining("a fund transaction of this campaign reached the escrow") });
    expect((await campaignRow(id)).closedAt).toBeNull();
  });

  it("an unfunded escrow that holds somebody's money offers Close instead of Abandon, beside the fund step, and says who returns it", async () => {
    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    expect(await campaignPage(slug)).not.toContain("Close campaign");
    const held = escrow.escrows.get((await campaignRow(id)).escrowContractId ?? "")!;
    held.balance = "0.0099999";
    expect(await campaignPage(slug)).toContain("Abandon this campaign instead");

    held.balance = "1";
    const html = await campaignPage(slug);
    expect(disabled(html, "2 · Fund budget")).toBe(false);
    expect(html).not.toContain("Abandon this campaign");
    expect(disabled(html, "Close campaign")).toBe(false);
    expect(html).toContain("This escrow holds 1 USDC although the campaign was never funded. If you fund it, that money comes back with the remainder. If you give the campaign up, close it");
    // The whole budget is there, and no wallet was ever given a fund of this campaign: it gets no other.
    held.balance = "50.0000000";
    const full = await campaignPage(slug);
    expect(full).toContain("The escrow already holds 50 USDC from a transaction this app did not record. Close the campaign to get it back, or write to the operator.");
    expect(full).not.toContain("Fund budget");
    // Once one was, this may be that fund, whose reply was lost.
    held.balance = "1";
    expect((await escrowCall(id, { action: "prepare", kind: "fund" })).status).toBe(200);
    held.balance = "50";
    expect(await campaignPage(slug)).toContain("This escrow holds 50 USDC and no fund of this campaign is recorded. If you sent it from here, press Fund budget first: that records it and nothing more leaves your wallet.");
    held.balance = "1";
    // After the deadline there is no fund step to speak of.
    const deadlineAt = (await campaignRow(id)).deadlineAt;
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, id));
    const late = await campaignPage(slug);
    expect(late).toContain("This escrow holds 1 USDC although the campaign was never funded. To get the money back, close it: the dispute resolver then returns the money to your wallet");
    expect(late).not.toContain("If you fund it");
    await conn.update(campaigns).set({ deadlineAt }).where(eq(campaigns.id, id));

    const prepared = await payoutsCall(id, { action: "prepare", kind: "close" });
    expect(prepared.status).toBe(200);
    const { ops } = (await prepared.json()) as { ops: Array<{ opId: string; unsignedXdr: string }> };
    expect((await payoutsCall(id, { action: "submit", kind: "close", opId: ops[0]?.opId, signedXdr: ops[0]?.unsignedXdr })).status).toBe(200);
    const after = await campaignPage(slug);
    expect(after).toContain("The dispute resolver returns what this escrow holds to your wallet.");
    expect(after).not.toContain("Close campaign");
    await conn.update(campaigns).set({ remainderTxHash: "a".repeat(64) }).where(eq(campaigns.id, id));
    expect(await campaignPage(slug)).toContain("What this escrow held went back to your wallet.");
  });

  it("an unfunded escrow that cannot be read keeps Abandon: the server reads it again before anything changes", async () => {
    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    vi.spyOn((await import("@/lib/logger")).log, "warn").mockImplementation(() => undefined);
    vi.spyOn(escrow, "readOnChain").mockRejectedValue(new Error("rpc unreachable"));
    expect(await campaignPage(slug)).toContain("Abandon this campaign instead");
  });

  it("abandon is refused for a funded campaign, a draft, another wallet, and a wallet without the funder role", async () => {
    const draftOne = await created("10");
    expect((await escrowCall(draftOne.id, { action: "abandon" })).status).toBe(409);
    expect((await campaignPage(draftOne.slug))).not.toContain("Abandon this campaign");

    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    const funded = await escrowCall(id, { action: "abandon" });
    expect(funded.status).toBe(409);
    expect(await funded.json()).toMatchObject({ message: expect.stringContaining("campaign is funded") });
    expect(await campaignPage(slug)).not.toContain("Abandon this campaign");

    const deployedOnly = await created("10");
    await escrowStep(deployedOnly.id, "deploy");
    const { encodeSession } = await import("@/lib/session");
    const stranger = Keypair.random().publicKey();
    world.jar.set("pw_session", encodeSession(stranger));
    expect((await escrowCall(deployedOnly.id, { action: "abandon" })).status).toBe(403);
    await changeRole({ pubkey: stranger, role: "funder", action: "grant" }, { via: "script" }, conn);
    expect((await escrowCall(deployedOnly.id, { action: "abandon" })).status).toBe(403);
    expect((await campaignRow(deployedOnly.id)).closedAt).toBeNull();
  });

  it("a funded winner campaign with submissions offers Close only after its deadline; with none it may close early", async () => {
    const { id, slug } = await created("50");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    // Nobody has submitted: the funder may take the budget back before the deadline.
    const empty = await campaignPage(slug);
    expect(empty).toContain("No submissions yet.");
    expect(disabled(empty, "Close campaign")).toBe(false);

    await conn.insert(submissions).values({ id: "sub_r", shortId: "sr", campaignId: id, contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/9", status: "rejected" });
    const early = await campaignPage(slug);
    expect(disabled(early, "Close campaign")).toBe(true);
    expect(early).toContain("a winner campaign with submissions closes after its deadline, once you can give its places");
    const refused = await payoutsCall(id, { action: "prepare", kind: "close" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ message: "a winner campaign with submissions closes after its deadline" });

    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, id));
    const html = await campaignPage(slug);
    expect(html).toContain("Close campaign");
    expect(disabled(html, "Close campaign")).toBe(false);

    const prepared = await payoutsCall(id, { action: "prepare", kind: "close" });
    expect(prepared.status).toBe(200);
    const op = ((await prepared.json()) as { ops: Array<{ opId: string; unsignedXdr: string }> }).ops[0];
    if (!op) throw new Error("no close prepared");
    expect((await payoutsCall(id, { action: "submit", kind: "close", opId: op.opId, signedXdr: op.unsignedXdr })).status).toBe(200);
    const closedPage = await campaignPage(slug);
    expect(closedPage).not.toContain("Close campaign");
  });

  it("saving a campaign is limited per wallet: the 21st in ten minutes answers 429 and stores nothing", async () => {
    for (let i = 0; i < 20; i++) expect((await createCall("10")).status).toBe(200);
    const res = await createCall("10");
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "RATE_LIMITED" });
    expect(await campaignRows()).toHaveLength(20);

    // Another wallet has its own count.
    const { encodeSession } = await import("@/lib/session");
    const other = Keypair.random().publicKey();
    await changeRole({ pubkey: other, role: "funder", action: "grant" }, { via: "script" }, conn);
    world.jar.set("pw_session", encodeSession(other));
    expect((await createCall("10")).status).toBe(200);
  });

  it("asking for an escrow transaction is limited per wallet: the 31st prepare answers 429 without reading Horizon", async () => {
    horizon = () => ({ status: 200, body: horizonAccount("0.0000000") });
    const { id } = await created("50");
    for (let i = 0; i < 30; i++) expect((await escrowCall(id, { action: "prepare", kind: "deploy" })).status).toBe(409);
    expect(asked).toHaveLength(30);
    const res = await escrowCall(id, { action: "prepare", kind: "deploy" });
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "RATE_LIMITED" });
    expect(asked).toHaveLength(30);
    // Submit and abandon are not counted against it.
    expect((await escrowCall(id, { action: "abandon" })).status).toBe(409);
  });

  it("approve, release and close are limited per wallet: the 301st call in ten minutes answers 429", async () => {
    const { id } = await created("50");
    const statuses: number[] = [];
    for (let i = 0; i < 301; i++) statuses.push((await payoutsCall(id, { action: "submit", kind: "close", opId: "op_none", signedXdr: "AAAA" })).status);
    expect(new Set(statuses.slice(0, 300))).not.toContain(429);
    expect(statuses[300]).toBe(429);
  });

  it("asking for a release or a close to sign has a smaller limit: the 61st in ten minutes answers 429 and asks Trustless Work for nothing", async () => {
    const { id } = await created("50");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    const built = vi.spyOn(escrow, "buildDispute");
    const prepare = () => payoutsCall(id, { action: "prepare", kind: "close" });
    let op: { opId: string; unsignedXdr: string } | undefined;
    for (let i = 0; i < 60; i++) {
      const res = await prepare();
      expect(res.status).toBe(200);
      op = ((await res.json()) as { ops: Array<{ opId: string; unsignedXdr: string }> }).ops[0];
    }
    expect((await prepare()).status).toBe(429);
    expect(built).toHaveBeenCalledTimes(60);
    // What the wallet has already signed still goes out.
    expect((await payoutsCall(id, { action: "submit", kind: "close", opId: op?.opId, signedXdr: op?.unsignedXdr })).status).toBe(200);
  });

  /** One rubric-passed submission `sub_1` on the campaign. */
  async function passedSubmission(campaignId: string): Promise<void> {
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId, contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1", status: "decided" });
    await conn.insert(decisions).values({
      id: "dec_1",
      submissionId: "sub_1",
      reviewerPubkey: Keypair.random().publicKey(),
      outcome: "PASS",
      reasonCode: "R00_PASS",
      signals: {},
      note: "",
      canonicalJson: "{}",
      decisionHash: "h",
      ledgerKey: "pw:s1",
    });
    // A winner campaign's places are given after its deadline: move it into the past.
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, campaignId));
  }

  async function contractOf(id: string): Promise<string> {
    const contractId = (await conn.select().from(campaigns).where(eq(campaigns.id, id)))[0]?.escrowContractId;
    if (!contractId) throw new Error("no escrow");
    return contractId;
  }

  const balanceLine = async (slug: string, contractId: string) => renderToStaticMarkup(await EscrowBalance({ slug, contractId }));

  /** The logger writes warnings to stderr; the parsed `escrow balance read failed` line, if any. */
  function balanceWarning(stderr: { mock: { calls: unknown[][] } }): unknown {
    const line = stderr.mock.calls.map((c) => String(c[0])).find((l) => l.includes("escrow balance read failed"));
    return line ? JSON.parse(line) : undefined;
  }

  it("the funder page streams the escrow balance: a reading line first, then the chain figure, and no figure when the read fails", async () => {
    const { id, slug } = await created("40");
    expect(await campaignPage(slug)).not.toContain("Balance");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    // The page does not wait on the chain read: the balance streams in after it.
    const page = await campaignPage(slug);
    expect(page).toContain("Reading balance from Stellar…");
    expect(page).not.toContain("Balance <strong>");
    const contractId = await contractOf(id);
    expect(await balanceLine(slug, contractId)).toContain("Balance <strong>40 USDC</strong>");

    // After a 10 USDC release the line follows the chain, not the 40 USDC budget.
    await passedSubmission(id);
    expect((await payoutsCall(id, { action: "approve", winners: [{ submissionId: "sub_1", place: 1 }] })).status).toBe(200);
    const prepared = await payoutsCall(id, { action: "prepare", kind: "release", submissionIds: ["sub_1"] });
    const op = ((await prepared.json()) as { ops: Array<{ opId: string; unsignedXdr: string }> }).ops[0];
    if (!op) throw new Error("no release prepared");
    expect((await payoutsCall(id, { action: "submit", kind: "release", opId: op.opId, signedXdr: op.unsignedXdr })).status).toBe(200);
    expect(await balanceLine(slug, contractId)).toContain("Balance <strong>30 USDC</strong>");

    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    // The balance is a ledger read, never a Trustless Work one.
    const twRead = vi.spyOn(escrow, "getEscrow");
    vi.spyOn(escrow, "readOnChain").mockRejectedValueOnce(new Error("RPC answered 503"));
    const failed = await balanceLine(slug, contractId);
    expect(twRead).not.toHaveBeenCalled();
    expect(failed).toContain("Balance unavailable, check on-chain");
    expect(failed).toContain(`https://stellar.expert/explorer/testnet/contract/${contractId}`);
    expect(failed).not.toContain("<strong>");
    expect(balanceWarning(stderr)).toMatchObject({ level: "warn", slug, err: "RPC answered 503" });
  });

  it("a balance read that never answers shows no figure once the cap passes, and is logged as timed out", async () => {
    const { id, slug } = await created("40");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    const contractId = await contractOf(id);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.spyOn(escrow, "readOnChain").mockReturnValueOnce(new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = EscrowBalance({ slug, contractId });
      await vi.advanceTimersByTimeAsync(BALANCE_TIMEOUT_MS);
      const html = renderToStaticMarkup(await pending);
      expect(html).toContain("Balance unavailable, check on-chain");
      expect(html).not.toContain("<strong>");
    } finally {
      vi.useRealTimers();
    }
    expect(BALANCE_TIMEOUT_MS).toBe(10_000);
    expect(balanceWarning(stderr)).toMatchObject({ level: "warn", slug, err: "read timed out after 10000 ms" });
  });

  it("a winner campaign's passes get a place picker, locked until the deadline, and no tick-all button", async () => {
    const { id, slug } = await created("40");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await passedSubmission(id);
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() + 86_400_000) }).where(eq(campaigns.id, id));
    const before = await campaignPage(slug);
    expect(before).toMatch(/<select aria-label="Place for s1"[^>]*disabled=""/);
    expect(before).toContain("Winners are picked after the deadline");
    expect(before).not.toContain("Pick winners");
    expect(before).toContain("1st 10 USDC");

    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, id));
    const after = await campaignPage(slug);
    expect(after).toMatch(/<select aria-label="Place for s1"(?![^>]*disabled="")/);
    expect(after).toContain("Pick winners");
    expect(after).toContain("Pick winners on the board");
    expect(after).not.toMatch(/Select the \d+ ready/);
  });

  it("an approved payout renders selectable, and Release starts at 0 with a hint until it is ticked", async () => {
    const { id, slug } = await created("40");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await passedSubmission(id);
    expect((await payoutsCall(id, { action: "approve", winners: [{ submissionId: "sub_1", place: 1 }] })).status).toBe(200);
    const html = await campaignPage(slug);
    expect(html).toMatch(/<input type="checkbox"/);
    expect(disabled(html, "Release 0 payouts")).toBe(true);
    expect(html).toContain("Tick the approved rows to release them.");
    expect(html).toContain('title="1 approved payout not yet released"');
    expect(disabled(html, "Close campaign")).toBe(true);
  });

  it("the funder's board names a missing post and a removed one, and links neither removed post", async () => {
    const { id, slug } = await created("40");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await passedSubmission(id);
    await conn.insert(submissions).values({ id: "sub_2", shortId: "s2", campaignId: id, contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/2", status: "decided" });
    await conn.update(submissions).set({ status: "rejected", postMissingAt: new Date(), postRemovedAt: new Date(), withdrawnAt: new Date() }).where(eq(submissions.id, "sub_1"));
    await conn.update(submissions).set({ postMissingAt: new Date() }).where(eq(submissions.id, "sub_2"));
    const html = await campaignPage(slug);
    expect(html).toContain("Post removed");
    expect(html).not.toContain('href="https://x.com/a/status/1"');
    expect(html).toContain("Post not found on X");
    expect(html).toContain('href="https://x.com/a/status/2"');
  });

  it("the funder's board flags a post edited after submission with a link to its newest version, and a removed one without it", async () => {
    const { id, slug } = await created("40");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    await passedSubmission(id);
    await conn.update(submissions).set({ postLatestId: "1841300000000000000" }).where(eq(submissions.id, "sub_1"));
    let html = await campaignPage(slug);
    expect(html).toContain("Edited after submission");
    expect(html).toContain('href="https://x.com/i/status/1841300000000000000"');

    await conn.update(submissions).set({ postLatestId: null }).where(eq(submissions.id, "sub_1"));
    expect(await campaignPage(slug)).not.toContain("Edited after submission");

    await conn.update(submissions).set({ status: "rejected", postLatestId: "1841300000000000000", postRemovedAt: new Date(), withdrawnAt: new Date() }).where(eq(submissions.id, "sub_1"));
    html = await campaignPage(slug);
    expect(html).toContain("Post removed");
    expect(html).not.toContain("Edited after submission");
    expect(html).not.toContain("/i/status/");
  });

  it("a funded campaign whose funder is over both caps and not ready still approves, releases and closes, and the wallet is never read", async () => {
    const { id, slug } = await created("100");
    await escrowStep(id, "deploy");
    await escrowStep(id, "fund");
    // Three more open campaigns of 100 each: 4 of 3 campaigns and 400 of 250 USDC.
    for (let i = 0; i < 3; i++) {
      await conn.insert(campaigns).values({
        id: `cmp_over_${i}`,
        slug: `over-${i}`,
        title: "Over the cap",
        brief: "A brief long enough to pass validation.",
        rewardAmount: "10",
        budget: "100",
        deadlineAt: new Date(Date.now() + 86_400_000),
        funderPubkey: FUNDER,
        disputeResolverPubkey: base.disputeResolverPubkey,
        escrowContractId: `C_OVER_${i}`,
      });
    }
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 4, openBudget: "400" });
    expect((await createCall("10")).status).toBe(409);

    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: id, contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1", status: "decided" });
    await conn.insert(decisions).values({
      id: "dec_1",
      submissionId: "sub_1",
      reviewerPubkey: Keypair.random().publicKey(),
      outcome: "PASS",
      reasonCode: "R00_PASS",
      signals: {},
      note: "",
      canonicalJson: "{}",
      decisionHash: "h",
      ledgerKey: "pw:s1",
    });

    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, id));

    // From here the wallet has no account at all, and nothing below may ask.
    horizon = () => ({ status: 404, body: { status: 404 } });
    asked = [];

    const html = await campaignPage(slug);
    expect(html).toContain("Submissions and payouts");
    expect(html).not.toContain("Before you ");

    expect((await payoutsCall(id, { action: "approve", winners: [{ submissionId: "sub_1", place: 1 }] })).status).toBe(200);
    for (const kind of ["release", "close"] as const) {
      const prepared = await payoutsCall(id, kind === "release" ? { action: "prepare", kind, submissionIds: ["sub_1"] } : { action: "prepare", kind });
      expect(prepared.status).toBe(200);
      const op = ((await prepared.json()) as { ops: Array<{ opId: string; unsignedXdr: string }> }).ops[0];
      if (!op) throw new Error(`no ${kind} prepared`);
      expect((await payoutsCall(id, { action: "submit", kind, opId: op.opId, signedXdr: op.unsignedXdr })).status).toBe(200);
    }
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "released" });
    expect((await campaignRow(id)).closedAt).toBeInstanceOf(Date);
    expect(asked).toEqual([]);
  });

  describe("stage, dates and next step on the list and the campaign page", () => {
    const DAY = 86_400_000;
    const RESOLVER = Keypair.random().publicKey();
    const TX = (c: string) => c.repeat(64);
    /** The release hash seeded for a submission: one per payout, as the database requires. */
    const RELEASE_TX = (sid: string) => Buffer.from(sid).toString("hex").padEnd(64, "0").slice(0, 64);

    async function campaignsPage(): Promise<string> {
      const { default: Page } = await import("@/app/(workspace)/campaigns/page");
      return renderToStaticMarkup((await Page()) as ReactElement);
    }

    /** Markup as the reader sees it: tags dropped, whitespace collapsed. */
    const text = (html: string) =>
      html
        .replace(/<!-- -->/g, "")
        .replace(/<[^>]+>/g, " ")
        .replace(/&#x27;/g, "'")
        .replace(/\s+/g, " ")
        .replace(/ ([.,)])/g, "$1");

    let n = 0;
    /** A campaign of FUNDER's, written straight to the columns the stage is read from, with submissions in the given states. */
    async function seeded(over: Partial<Campaign>, subs: Array<{ status: "pending" | "decided" | "paid" | "rejected"; payout?: "approved" | "released" }> = []): Promise<Campaign> {
      n += 1;
      const id = `cmp_seed_${n}`;
      const [c] = await conn
        .insert(campaigns)
        .values({
          id,
          slug: `seed-${n}`,
          title: `Seeded ${n}`,
          brief: "A brief long enough to pass validation.",
          rewardAmount: "5",
          budget: "50",
          deadlineAt: new Date(Date.now() + DAY),
          funderPubkey: FUNDER,
          disputeResolverPubkey: RESOLVER,
          ...over,
          // The contract ID is unique per campaign.
          escrowContractId: over.escrowContractId ? `${over.escrowContractId}_${n}` : null,
        })
        .returning();
      if (!c) throw new Error("no campaign");
      for (const [i, sub] of subs.entries()) {
        const sid = `${id}_s${i}`;
        await conn.insert(submissions).values({ id: sid, shortId: `${n}x${i}`, campaignId: id, contributorPubkey: Keypair.random().publicKey(), workUrl: `https://x.com/a/status/${n}${i}`, status: sub.status });
        if (sub.status === "decided" || sub.status === "paid") {
          await conn.insert(decisions).values({
            id: `${sid}_d`,
            submissionId: sid,
            reviewerPubkey: Keypair.random().publicKey(),
            outcome: "PASS",
            reasonCode: "R00_PASS",
            signals: {},
            note: "",
            canonicalJson: "{}",
            decisionHash: "h",
            ledgerKey: `pw:${sid}`,
          });
        }
        if (sub.payout) {
          await conn.insert(payouts).values({
            id: `${sid}_p`,
            submissionId: sid,
            milestoneIndex: i + 1,
            amount: "5",
            status: sub.payout,
            releaseTxHash: sub.payout === "released" ? RELEASE_TX(sid) : null,
          });
        }
      }
      return c;
    }

    const funded = { escrowContractId: "C_SEEDED", fundedAt: new Date(Date.now() - 3 * DAY) };
    const ended = { ...funded, deadlineAt: new Date(Date.now() - DAY) };

    /** The list row's words for one campaign: its card, from the stage pill to the next step. */
    function rowText(list: string, c: Campaign): string {
      const at = list.indexOf(`href="/campaigns/${c.slug}"`);
      if (at < 0) throw new Error(`no row for ${c.slug}`);
      return text(list.slice(list.indexOf(">", at) + 1, list.indexOf("</a>", at)));
    }

    async function both(c: Campaign): Promise<{ row: string; page: string; html: string }> {
      const html = await campaignPage(c.slug);
      return { row: rowText(await campaignsPage(), c), page: text(html), html };
    }

    it("an empty list names the connected wallet and says campaigns are listed under the wallet that funded them", async () => {
      const html = await campaignsPage();
      expect(text(html)).toContain(`No campaigns funded by ${shortKey(FUNDER)}. Campaigns are listed under the wallet that funded them.`);
      expect(html).toContain(`title="${FUNDER}"`);
      expect(html).toContain('href="/campaigns/new"');
    });

    it("open: funded before the deadline with nothing pending, the next step is the contributors' to share the link", async () => {
      const c = await seeded(funded);
      const { row, page, html } = await both(c);
      for (const t of [row, page]) {
        expect(t).toContain("Open");
        expect(t).toContain("Submissions close");
      }
      expect(row).toContain("Next: Share the link · Contributors");
      expect(page).toContain("Share the link");
      expect(page).toContain("Waits on Contributors");
      expect(page).toContain("Signed in with");
      expect(html).toContain(`title="${FUNDER}"`);
    });

    const contest = { prizes: ["50", "30", "20"], rewardAmount: "50", budget: "100" };

    it("a prize campaign after its deadline with a pass: the funder's step is to pick winners, on the list and the page", async () => {
      const c = await seeded({ ...ended, ...contest }, [{ status: "decided" }]);
      const { row, page } = await both(c);
      expect(row).toContain("Next: Pick winners · Funder");
      expect(page).toContain("Pick winners");
      expect(page).toContain("1 pass is eligible. Give each winner a place on the board; the place sets the prize.");
      expect(page).toContain("Waits on Funder");
    });

    it("a prize campaign's slot meter draws one slot per place: open places when funded, the prize count when not", async () => {
      const funded3 = await seeded({ ...funded, ...contest });
      expect(slotParts(funded3, NO_SUBMISSIONS).total).toBe(3);
      const page = text((await both(funded3)).html);
      expect(page).toContain("3 places open");
      expect(page).toContain("1st 50 USDC · 2nd 30 USDC · 3rd 20 USDC");

      const unfunded = await seeded(contest);
      expect(slotParts(unfunded, NO_SUBMISSIONS).total).toBe(3);
      expect(text(await campaignPage(unfunded.slug))).toContain("3 prizes, given after the deadline");

      const equal = await seeded({ ...funded, prizes: ["10", "10", "10", "10"], rewardAmount: "10", budget: "40" });
      expect(text(await campaignPage(equal.slug))).toContain("4 × 10 USDC");
    });

    it("prizes 50/30/20 on 100: with two places given and one pass left, no escrow-room note, unlike a per-post campaign of the same shape", async () => {
      for (const payout of ["approved", "released"] as const) {
        const c = await seeded({ ...ended, ...contest }, [{ status: payout === "released" ? "paid" : "decided", payout }, { status: payout === "released" ? "paid" : "decided", payout }, { status: "decided" }]);
        expect(await campaignPage(c.slug)).not.toContain("no room left");
      }
      const legacy = await seeded({ ...ended, rewardAmount: "50", budget: "100" }, [{ status: "paid", payout: "released" }, { status: "paid", payout: "released" }, { status: "decided" }]);
      expect(await campaignPage(legacy.slug)).toContain("no room left");
    });

    it("a prize campaign with every place given: the pass left over reads No places left and gets no picker", async () => {
      const c = await seeded({ ...ended, prizes: ["50"], rewardAmount: "50", budget: "100" }, [{ status: "decided", payout: "approved" }, { status: "decided" }]);
      const html = await campaignPage(c.slug);
      expect(html).toContain("No places left");
      expect(html).not.toContain("<select");
    });

    it("reviewing and paying: after the deadline with one in review, the reviewer's step, and never shown as open", async () => {
      const c = await seeded(ended, [{ status: "pending" }]);
      const { row, page, html } = await both(c);
      expect(row).toContain("Reviewing and paying");
      expect(row).toContain("Next: Review 1 · Reviewer");
      expect(row).toContain("Submissions closed");
      expect(page).toContain("Review 1");
      expect(page).toContain("Waits on Reviewer");
      for (const h of [html, await campaignsPage()]) expect(h).not.toContain(">Open<");
      // Close is off while a submission is in review, and says why.
      expect(disabled(html, "Close campaign")).toBe(true);
      expect(page).toContain("1 submission still in review");
    });

    it("approved and not released: the funder's step to release them, and the row counts them as awaiting your signature", async () => {
      const c = await seeded(ended, [{ status: "decided", payout: "approved" }, { status: "decided", payout: "approved" }]);
      const { row, page, html } = await both(c);
      expect(row).toContain("Reviewing and paying");
      expect(row).toContain("2 awaiting your signature");
      expect(row).toContain("Next: Release 2 · Funder");
      expect(page).toContain("Release 2");
      expect(page).toContain("Waits on Funder (you)");
      // Story 8's flow: each approved row has a checkbox, Release counts the ticked ones only.
      expect(html.match(/<input type="checkbox"/g)).toHaveLength(2);
      expect(disabled(html, "Release 0 payouts")).toBe(true);
      expect(disabled(html, "Approve 0 for payout")).toBe(true);
      expect(html).toContain('title="2 approved payouts not yet released"');
    });

    it("ready to close: after the deadline with nothing pending, the funder's step is Close campaign, and Close is on", async () => {
      const c = await seeded(ended, [{ status: "paid", payout: "released" }, { status: "rejected" }]);
      const { row, page, html } = await both(c);
      expect(row).toContain("Ready to close");
      expect(row).toContain("Next: Close campaign · Funder");
      expect(page).toContain("Waits on Funder (you)");
      expect(disabled(html, "Close campaign")).toBe(false);
    });

    it("a payout run holding the lease keeps Close off with its reason", async () => {
      const c = await seeded({ ...ended, payoutLockUntil: new Date(Date.now() + 60_000) });
      const html = await campaignPage(c.slug);
      expect(text(html)).toContain("Ready to close");
      expect(disabled(html, "Close campaign")).toBe(true);
      expect(text(html)).toContain("payout run in progress");
      expect(html).toContain('title="payout run in progress"');
      // A lapsed lease blocks nothing.
      await conn.update(campaigns).set({ payoutLockUntil: new Date(Date.now() - 1000) }).where(eq(campaigns.id, c.id));
      expect(disabled(await campaignPage(c.slug), "Close campaign")).toBe(false);
    });

    it("closed without a remainder tx: closed awaiting return, the resolver's step, named by its wallet", async () => {
      const closedAt = new Date(Date.now() - 1000);
      const c = await seeded({ ...ended, closedAt });
      const { row, page, html } = await both(c);
      expect(row).toContain("Closed, awaiting return");
      expect(row).toContain("Next: Return remainder · Resolver");
      expect(row).toContain("Closed");
      expect(page).toContain("Return remainder");
      expect(page).toContain("Waits on Resolver");
      expect(html).toContain(`title="${RESOLVER}"`);
      expect(html).not.toContain("Close campaign");
    });

    it("settled: funded, paid and returned, each with its transaction", async () => {
      const c = await seeded({ ...ended, closedAt: new Date(Date.now() - 2000), remainderTxHash: TX("f") }, [{ status: "paid", payout: "released" }]);
      await conn.insert(escrowOps).values({ id: "op_fund", campaignId: c.id, kind: "fund", idempotencyKey: "fund-seed", payload: {}, status: "confirmed", txHash: TX("e") });
      await conn.insert(escrowOps).values({ id: "op_close", campaignId: c.id, kind: "dispute", idempotencyKey: "close-seed", payload: {}, status: "confirmed", txHash: TX("d") });
      const { row, page, html } = await both(c);
      expect(row).toContain("Settled");
      expect(row).toContain("Next: Nothing left to do");
      expect(page).toContain("Funded 50 USDC");
      expect(page).toContain("Paid 5 USDC in 1 payout");
      expect(page).toContain("Returned Remainder to the funder");
      for (const tx of [TX("e"), RELEASE_TX(`${c.id}_s0`), TX("f"), TX("d")]) expect(html).toContain(`title="${tx}"`);
    });

    it("an expired draft or unfunded campaign says the deadline passed and is not nudged to deploy or fund; abandon stays", async () => {
      const past = new Date(Date.now() - DAY);
      const d = await seeded({ deadlineAt: past });
      const draftView = await both(d);
      expect(draftView.row).toContain("Draft");
      expect(draftView.row).toContain("Deadline passed");
      expect(draftView.row).toContain("Next: Deadline passed");
      expect(draftView.row).not.toContain("Deploy");
      expect(draftView.html).not.toContain("1 · Deploy escrow");
      expect(draftView.html).not.toContain("Before you ");

      const a = await seeded({ deadlineAt: past, escrowContractId: "C_EXPIRED" });
      const unfunded = await both(a);
      expect(unfunded.row).toContain("Awaiting funding");
      expect(unfunded.row).toContain("Deadline passed");
      expect(unfunded.row).not.toContain("Fund 50");
      expect(unfunded.html).not.toContain("2 · Fund budget");
      expect(unfunded.html).toContain("Abandon this campaign instead");
      expect(asked).toEqual([]);
    });

    it("an expired unfunded campaign with a fund already sent keeps Fund on, offers no abandon and does not say fund is not offered", async () => {
      const c = await seeded({ deadlineAt: new Date(Date.now() - DAY), escrowContractId: "C_SENT" });
      await conn.insert(escrowOps).values({ id: "op_sent", campaignId: c.id, kind: "fund", idempotencyKey: "fund-sent", payload: {}, status: "submitted", txHash: TX("9") });
      const html = await campaignPage(c.slug);
      expect(disabled(html, "2 · Fund budget")).toBe(false);
      expect(html).not.toContain("Abandon this campaign instead");
      expect(html).not.toContain("not offered");
    });

    it("the list groups by stage, and the row and the page agree on the stage and the next step", async () => {
      const cs = [
        await seeded(funded),
        await seeded(ended, [{ status: "pending" }]),
        await seeded(ended),
        await seeded({ ...ended, closedAt: new Date(Date.now() - 1000) }),
      ];
      const list = await campaignsPage();
      const sections = [...list.matchAll(/<section[^>]*aria-label="([^"]+)"/g)].map((m) => m[1]);
      expect(sections).toEqual(["Ready to close", "Reviewing and paying", "Open", "Closed, awaiting return"]);
      for (const c of cs) {
        const row = rowText(list, c);
        const page = text(await campaignPage(c.slug));
        const stage = /^\s*(\S.*?) Seeded/.exec(row)?.[1];
        const next = / Next: (.+?)(?: · \w+)?\s*$/.exec(row)?.[1];
        if (!stage || !next) throw new Error(`row without stage or next step: ${row}`);
        expect(page).toContain(`${stage} ${c.title}`);
        expect(page).toContain(`Next step ${next}`);
      }
    });
  });
});

describe("slugify", () => {
  it("never yields the reserved profile return target", () => {
    for (const title of ["Profile", "profile", "PROFILE", " profile ", "Prófile", "", "---", "profile-", "x".repeat(80)]) {
      for (let i = 0; i < 20; i++) {
        const slug = slugify(title);
        expect(slug).not.toBe(PROFILE_RETURN);
        expect(slug).not.toBe(WELCOME_RETURN);
        expect(returnSlugSchema.safeParse(slug).success).toBe(true);
      }
    }
  });
});

describe("a fund Trustless Work converted a stroop short", () => {
  /** A 0.41 USDC campaign whose fund lands as `landed`: TW sends 0.41 * 10^7 = 4099999.9999999995, the contract takes the integer. */
  async function fundedAs(landed: string): Promise<Campaign> {
    const c = await createCampaign(createCampaignSchema.parse({ ...base, prizes: ["0.41"], budget: "0.41" }), actor, LIMITS, conn);
    await deploy(c);
    const real = escrow.buildFund.bind(escrow);
    vi.spyOn(escrow, "buildFund").mockImplementation((id, signer, _amount, roles) => real(id, signer, landed, roles));
    return c;
  }

  it("is confirmed: 4099999 stroops is the 0.41 USDC fund asked for", async () => {
    const c = await fundedAs("0.4099999");
    await fund(c);
    expect((await campaignRow(c.id)).fundedAt).toBeInstanceOf(Date);
  });

  it("two stroops short is not", async () => {
    const c = await fundedAs("0.4099998");
    await expect(fund(c)).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "unresolved" } });
    expect((await campaignRow(c.id)).fundedAt).toBeNull();
  });
});
