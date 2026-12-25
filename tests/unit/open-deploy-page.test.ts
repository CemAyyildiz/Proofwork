import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, escrowOps, roleGrants } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { abandonCampaign, confirmDeploy, confirmFund, funderUsage, prepareDeploy, prepareFund } from "@/services/campaign";
import { makeTestDb } from "./db";
import { LIMITS, openGate, wallet } from "./funder-wallet";

/**
 * A deploy whose outcome is open tells the funder to press again, and the
 * server looks it up first. It also counts against the funder's limits, so
 * the button has to be there and on until its outcome is recorded: whatever
 * the limits say, and after the deadline. The same goes for a fund, whose
 * budget may be in the escrow already.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, escrow: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null, usdc: "1000" }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async (id: string) => (await (h.escrow as FakeEscrow).readOnChain(id)).balance, within: async (p: Promise<unknown>) => p }));
// The funder's wallet holds enough for every step, unless a test takes that away.
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet(h.usdc) }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");

const FUNDER = Keypair.random().publicKey();
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  ({ db: conn, close } = await makeTestDb());
  h.db = conn;
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
  h.usdc = "1000";
  h.escrow = escrow = new FakeEscrow();
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await close();
});

const draft = (id: string, budget: string) =>
  conn.insert(campaigns).values({
    id, slug: id, title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: budget, prizes: [budget], budget,
    deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: Keypair.random().publicKey(),
  });

/** The deploy goes out and lands; the network cannot be asked about it, so its outcome stays open. */
async function deployLeftOpen(id: string): Promise<string> {
  const op = await prepareDeploy(id, actor, escrow, openGate(), conn);
  const down = vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new Error("Horizon is down"));
  const said = await confirmDeploy({ campaignId: id, opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, LIMITS, conn).then(() => "", (e: Error) => e.message);
  down.mockRestore();
  expect((await conn.select().from(escrowOps).where(eq(escrowOps.id, op.opId)))[0]?.status).toBe("submitted");
  return said;
}

/** The Deploy button as the funder finds it: on, off or not there. */
async function deployButton(slug: string): Promise<string> {
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug }) })) as ReactElement);
  const tag = /<button[^>]*>(?:(?!<\/button>).)*1 · Deploy escrow/.exec(html)?.[0];
  return tag === undefined ? "gone" : /<button[^>]*\sdisabled=""/.test(tag) ? "off" : "on";
}

describe("a deploy whose outcome is open", () => {
  it.each([
    ["its budget is more than half of the open-budget limit", async () => {
      await draft("contest", "60");
    }],
    ["it is the funder's second campaign of two", async () => {
      await draft("first", "10");
      const d = await prepareDeploy("first", actor, escrow, openGate(), conn);
      await confirmDeploy({ campaignId: "first", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
      await draft("contest", "10");
    }],
  ])("can be pressed again as its message says, when %s", async (_when, seed) => {
    await seed();
    expect(await deployButton("contest")).toBe("on");
    expect(await deployLeftOpen("contest")).toContain("press again; it is looked up first");
    expect(await deployButton("contest")).toBe("on");
    // What that press would do: the server finds the escrow and records it.
    await expect(prepareDeploy("contest", actor, escrow, openGate(), conn)).rejects.toMatchObject({ details: { reason: "confirmed" } });
  });

  it("can still be looked up after the deadline, so that it stops counting against the funder's limits", async () => {
    await draft("contest", "60");
    await deployLeftOpen("contest");
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) });
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "60" });
    // Without a look-up there is no escrow to abandon either.
    await expect(abandonCampaign("contest", actor, escrow, conn)).rejects.toThrow("the escrow is not deployed");
    expect(await deployButton("contest")).toBe("on");
    await expect(prepareDeploy("contest", actor, escrow, openGate(), conn)).rejects.toMatchObject({ details: { reason: "confirmed" } });
    await abandonCampaign("contest", actor, escrow, conn);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 0, openBudget: "0" });
  });
});

describe("deploys the wallet sent by itself, recorded without a look at the caps", () => {
  const IDS = ["first", "second", "contest"];
  const record = (id: string) => expect(prepareDeploy(id, actor, escrow, openGate(), conn)).rejects.toMatchObject({ details: { reason: "confirmed" } });

  // Three are deployed before the app hears of the first; two may be open.
  beforeEach(async () => {
    for (const id of IDS) await draft(id, "30");
    for (const id of IDS) await escrow.submit((await prepareDeploy(id, actor, escrow, openGate(), conn)).unsignedXdr);
    await record("first");
    await record("second");
  });

  it("stop a fund that was handed out before the last of them was recorded", async () => {
    const op = await prepareFund("first", actor, escrow, openGate(), conn);
    await record("contest");
    const sent = escrow.submits;
    await expect(confirmFund({ campaignId: "first", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, LIMITS, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("open-campaign limit reached"),
      details: { sent: false },
    });
    expect(escrow.submits).toBe(sent);
  });

  it("keep Fund off while the others use the caps up, and the page says why and what helps", async () => {
    await record("contest");
    const page = async () => renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest" }) })) as ReactElement);
    const fundButton = (html: string) => /<button[^>]*>(?:(?!<\/button>).)*2 · Fund budget/.exec(html)![0];
    const over = await page();
    expect(fundButton(over)).toMatch(/\sdisabled=""/);
    expect(plain(over)).toContain("This wallet already runs 2 of the 2 open campaigns it may have at once, so this one would be one too many. Close one campaign first, or abandon one that was never funded; Fund budget stays off until this one fits.");
    expect(plain(over)).toContain("This campaign can't be funded while a limit is reached: open-campaign limit reached: this wallet has 2 of 2 open campaigns in use: close one first, or abandon one that was never funded.");
    await expect(prepareFund("contest", actor, escrow, openGate(), conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("open-campaign limit reached") });

    // Giving one of them up makes room, and the budget goes in.
    await abandonCampaign("first", actor, escrow, conn);
    expect(fundButton(await page())).not.toMatch(/\sdisabled=""/);
    const op = await prepareFund("contest", actor, escrow, openGate(), conn);
    await confirmFund({ campaignId: "contest", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, LIMITS, conn);
    expect((await conn.select().from(campaigns).where(eq(campaigns.id, "contest")))[0]?.fundedAt).not.toBeNull();
  });
});

const plain = (html: string) => html.replace(/<(style|svg)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const drawn = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement);
const section = (html: string, mark: string, end: string) => plain(html.slice(html.indexOf(">", html.indexOf(mark)) + 1).split(end)[0] ?? "");

/** The funder's page and list, and the operator's table, as words: all of it, and what each names as the next step. */
async function pages() {
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
  const page = await drawn(CampaignPage({ params: Promise.resolve({ slug: "contest" }) }));
  const list = await drawn(CampaignsPage());
  const OPERATOR = Keypair.random().publicKey();
  await conn.insert(roleGrants).values({ pubkey: OPERATOR, role: "ops" });
  h.user = { pubkey: OPERATOR, roles: new Set(["ops"]) };
  const table = await drawn(AdminPage({ searchParams: Promise.resolve({}) }));
  return {
    said: [plain(page), plain(list), section(table, 'id="campaigns-heading"', "</table>")],
    next: [section(page, 'aria-label="Next step"', "</section>"), plain(list.slice(list.indexOf(">Next:<") + 1)), section(table, 'data-label="Waits on"', "</td>")],
  };
}

const deadlinePasses = () => conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) });
const pressFund = () => prepareFund("contest", actor, escrow, openGate(), conn);
/** The escrow of a contest is deployed, and its fund is signed; `trouble` begins just before that is sent. What the funder is told then. */
async function sendFund(trouble: () => void): Promise<string> {
  await draft("contest", "60");
  const d = await prepareDeploy("contest", actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: "contest", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await pressFund();
  trouble();
  return confirmFund({ campaignId: "contest", opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn).then(() => "", (e: Error) => e.message);
}

describe("a fund whose outcome is open", () => {
  it("waits on its funder on every page after the deadline, and none of them says that the budget is not in escrow", async () => {
    // The budget goes into the escrow, and the network cannot be asked about it.
    expect(await sendFund(() => vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new Error("Horizon is down")))).toContain("press again; it is looked up first");
    vi.mocked(escrow.txSucceeded).mockRestore();
    await deadlinePasses();

    const { said, next } = await pages();
    expect(next[0]).toMatch(/^Next step Fund 60 USDC The fund transaction was sent and is not recorded yet\. Press Fund budget again: .* Waits on Funder \(you\)/);
    expect(next[1]).toMatch(/^Next: Fund 60 USDC · Funder/);
    expect(next[2]).toMatch(/^Funder Fund 60 USDC/);
    expect(said[0]).toContain("2 · Fund budget");
    // No other one can be sent any more, so nothing is asked of the wallet.
    expect(said[0]).not.toContain("Before you fund");
    for (const text of said) {
      expect(text).toContain("sent and not recorded yet");
      for (const untrue of ["not in escrow yet", "not funded", "never funded", "before this campaign was funded", "Share it once"]) expect.soft(text, untrue).not.toContain(untrue);
    }

    // That press finds the fund and records it, and the campaign can be closed.
    await expect(pressFund()).rejects.toThrow("fund already confirmed");
    expect((await pages()).next[0]).toMatch(/^Next step Close campaign .* Waits on Funder/);
  });
});

describe("a fund that failed, once its envelope can land no more", () => {
  /** What became of it: the network refused it, or lost sight of it, which a row from an earlier version calls failed too. That was an hour ago. */
  async function fundFailed(how: "refused" | "lands-late"): Promise<void> {
    await sendFund(() => escrow.failNextSubmit(how));
    const [op] = await conn.select().from(escrowOps).where(eq(escrowOps.kind, "fund"));
    expect(op?.status).toBe(how === "refused" ? "failed" : "submitted");
    const then = Date.now() - 3_600_000;
    await conn.update(escrowOps).set({ status: "failed", payload: { ...op!.payload, maxTime: Math.floor(then / 1000) }, updatedAt: new Date(then) }).where(eq(escrowOps.kind, "fund"));
  }

  it.each([
    ["the deadline passed", "the deadline has passed", deadlinePasses],
    ["the funder's wallet was blocked", "this wallet is blocked", () => conn.insert(accounts).values({ pubkey: FUNDER, blockedAt: new Date(), blockedReason: "spam", blockedBy: "G_OPS" })],
  ])("is not offered again after %s: the server takes no other, and the campaign can be given up", async (_what, refusal, happens) => {
    await fundFailed("refused");
    await happens();
    await expect(pressFund()).rejects.toThrow(refusal);
    const { said } = await pages();
    for (const gone of ["2 · Fund budget", "Before you fund", "sent and not recorded yet"]) expect.soft(said[0], gone).not.toContain(gone);
    expect(said[0]).toContain("Abandon this campaign instead");
    await abandonCampaign("contest", actor, escrow, conn);
  });

  it("is still looked up when the escrow holds the budget after all", async () => {
    await fundFailed("lands-late");
    expect(escrow.landLate()).toBe(1);
    await deadlinePasses();
    const { said, next } = await pages();
    expect(next[0]).toMatch(/^Next step Fund 60 USDC The fund transaction was sent and is not recorded yet/);
    expect(said[0]).toContain("2 · Fund budget");
    await expect(pressFund()).rejects.toThrow("fund already confirmed");
  });

  it("does not keep the button on for a wallet that cannot pay for another one", async () => {
    await fundFailed("refused");
    h.usdc = "12.5";
    const html = await drawn(CampaignPage({ params: Promise.resolve({ slug: "contest" }) }));
    expect(plain(html)).toContain("The wallet has 12.5 USDC to spend and the budget is 60 USDC.");
    expect(plain(html)).not.toContain("so the Fund budget button stays on");
    expect(html).toMatch(/<button[^>]*\sdisabled=""[^>]*>(?:(?!<\/button>).)*2 · Fund budget/);
  });
});
