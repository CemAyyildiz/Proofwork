import { Keypair } from "@stellar/stellar-sdk";
import { eq, sql } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import type { Unsigned } from "@/escrow/port";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * A prize can be released with another client than the app, or settled by the
 * dispute resolver. The escrow shows it at once, the records only after the
 * operator wrote the transaction down. Until then the funder's pages must not
 * wait for a release the server refuses.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, escrow: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.escrow }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");

const DAY = 86_400_000;
const [FUNDER, RESOLVER, FIRST, SECOND] = [0, 1, 2, 3].map(() => Keypair.random().publicKey()) as [string, string, string, string];
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const ESCROW = "C_0001";
let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

/** Funded, its deadline passed, and two posts that passed. */
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  for (const name of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(name, Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  ({ db: conn, close } = await makeTestDb());
  h.db = conn;
  h.escrow = escrow = new FakeEscrow();
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "contest", title: "A contest", brief: "Write about our wallet and link to it.", rewardAmount: "60", prizes: ["60", "30", "10"], budget: "100",
    createdAt: new Date(Date.now() - 9 * DAY), deadlineAt: new Date(Date.now() + DAY), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
  });
  const d = await prepareDeploy("cmp_1", actor, escrow, openGate(), conn);
  await confirmDeploy({ campaignId: "cmp_1", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund("cmp_1", actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: "cmp_1", opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  for (const [i, contributorPubkey] of [FIRST, SECOND].entries()) {
    const n = i + 1;
    await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: "cmp_1", contributorPubkey, workUrl: `https://x.com/a/status/${n}`, status: "decided" });
    await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:s${n}` });
  }
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - DAY) });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await close();
});

/** The first posts get the first places. */
const approve = (...posts: number[]) =>
  approveWinners("cmp_1", posts.map((n) => ({ submissionId: `sub_${n}`, place: n })), actor, escrow, conn, async () => ({ found: true as const, authorId: "x", latestId: null }));
const release = () => prepareReleaseOp("cmp_1", ["sub_1"], actor, escrow, conn);
/** Signed and sent by some other client than the app. */
const outside = async (built: Unsigned[] | Unsigned) => escrow.submit([built].flat()[0]!.unsignedXdr);
const releasedByTheFunder = async () => outside(await escrow.buildRelease(ESCROW, FUNDER, [1]));
const disputed = async () => outside(await escrow.buildDispute(ESCROW, FIRST, [1]));
const settledByTheResolver = async () => {
  await disputed();
  await outside(await escrow.buildResolve(ESCROW, RESOLVER, 1, [{ address: FIRST, amount: "60" }]));
};
/** The transaction of the app's own release can be in no ledger to come. */
const itsTimeIsOver = () => conn.update(escrowOps).set({ payload: sql`${escrowOps.payload} || '{"maxTime": 1}'::jsonb` }).where(eq(escrowOps.kind, "release"));

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
/** What the funder's page says, its next step, and what a funder can do there. */
async function page() {
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest" }) })) as ReactElement);
  const on = (label: string) => [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)].some(([, attributes = "", inside = ""]) => text(inside).trim() === label && !/ disabled=""/.test(attributes));
  return {
    text: text(html),
    // Behind the label of its panel.
    step: /aria-label="Next step"[\s\S]*?<\/section>/.exec(html)?.[0].match(/>[^<>]+(?=<)/g)?.[1]?.slice(1),
    canClose: on("Close campaign"),
    canTick: ["s1", "s2"].filter((id) => html.includes(`aria-label="Select ${id}"`)),
  };
}
const list = async () => text(renderToStaticMarkup((await CampaignsPage()) as ReactElement));

const NOT_RECORDED = "1 prize was already released or settled on the escrow, and its transaction is not recorded here. Nothing is left to sign for it. Write to @proofworkapp on X to have it recorded.";

describe("a prize that was released or settled on the escrow, outside the app", () => {
  it.each([
    ["the funder released it with another client", releasedByTheFunder],
    ["the dispute resolver settled it", settledByTheResolver],
  ])("does not hold the campaign up on its page: %s", async (_how, settle) => {
    await approve(1);
    expect(await page()).toMatchObject({ step: "Release 1", canClose: false, canTick: ["s1"] });
    await settle();
    await expect(release()).rejects.toThrow(/s1 was (already released|settled) on the escrow/);
    await expect(prepareClose("cmp_1", actor, escrow, conn)).resolves.toMatchObject({ kind: "dispute" });

    const p = await page();
    // The other post can still be given a place, as before.
    expect(p).toMatchObject({ step: "Pick winners", canClose: true, canTick: [] });
    expect(p.text).toContain("1st · Not recorded");
    expect(p.text).toContain(NOT_RECORDED);
    expect(p.text).toContain("Left of budget 40 USDC of 100 still in escrow Ready to pay 1 1 to approve · 0 to release");
    // Its place is taken all the same.
    expect(p.text).toContain("1 not recorded 2 places not given");
    expect(p.text).not.toMatch(/Awaiting signature 1|not yet released/);
  });

  it("does not hold it up either when its approval had stopped half way", async () => {
    vi.spyOn(escrow, "approveMilestones").mockRejectedValueOnce(new Error("rpc down"));
    await expect(approve(1)).rejects.toThrow("rpc down");
    expect(await page()).toMatchObject({ step: "Pick winners", canClose: false });
    await settledByTheResolver();
    const p = await page();
    expect(p).toMatchObject({ canClose: true, canTick: [] });
    expect(p.text).toContain("1st · Not recorded");
    expect(p.text).not.toContain("Approve again");
  });

  it("leaves the next step and the close to the prizes that are still to be released", async () => {
    await approve(1, 2);
    expect((await page()).text).toContain("Left of budget 100 USDC of 100 still in escrow Ready to pay 2 0 to approve · 2 to release");
    await releasedByTheFunder();
    const p = await page();
    expect(p).toMatchObject({ step: "Release 1", canClose: false, canTick: ["s2"] });
    expect(p.text).toContain("1 approved payout not yet released");
    expect(p.text).toContain("1st · Not recorded");
    expect(p.text).toContain("2nd · Awaiting signature");
  });

  it("holds the close up while it is in dispute, and as long as the escrow cannot be read", async () => {
    await approve(1);
    await disputed();
    expect(await page()).toMatchObject({ step: "Release 1", canClose: false });
    await outside(await escrow.buildResolve(ESCROW, RESOLVER, 1, [{ address: FUNDER, amount: "60" }]));
    vi.spyOn(escrow, "readOnChain").mockRejectedValueOnce(new Error("rpc down"));
    expect(await page()).toMatchObject({ step: "Release 1", canClose: false });
    expect(await page()).toMatchObject({ canClose: true });
  });

  it("waits for nobody once the campaign is closed, on its page and in the list", async () => {
    await approve(1);
    await releasedByTheFunder();
    const op = await prepareClose("cmp_1", actor, escrow, conn);
    await confirmClose({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, conn);
    const p = await page();
    expect(p.step).toBe("Return remainder");
    expect(p.text).toContain("1st · Not recorded");
    expect(p.text).toContain(NOT_RECORDED);
    const row = await list();
    expect(row).toContain("2 submissions · 1 not selected · 1 not recorded");
    for (const said of [p.text, row]) expect(said).not.toMatch(/Awaiting signature 1|· Awaiting signature|to release|awaiting your signature|posts? ready to pay 1/i);
  });
});

describe("a prize the app released itself, with nothing recorded of it", () => {
  const lost = async () => {
    const [op] = await release();
    vi.spyOn(escrow, "txSucceeded").mockRejectedValueOnce(new Error("horizon down"));
    escrow.failNextSubmit("landed-then-throw");
    await expect(confirmReleaseOp({ campaignId: "cmp_1", opId: op!.opId, signedXdr: op!.unsignedXdr }, actor, escrow, conn)).rejects.toThrow();
  };
  const sentByTheWallet = async () => escrow.submit((await release())[0]!.unsignedXdr);

  it.each([
    ["the answer to it was lost", lost],
    ["the wallet sent by itself what it signed", sentByTheWallet],
  ])("stays the next step, because another press records it: %s", async (_how, send) => {
    await approve(1);
    await send();
    expect((await escrow.readOnChain(ESCROW)).milestones[1]).toMatchObject({ released: true });
    for (const wait of [async () => undefined, itsTimeIsOver]) {
      await wait();
      const p = await page();
      expect(p).toMatchObject({ step: "Release 1", canClose: false, canTick: ["s1"] });
      expect(p.text).not.toContain(NOT_RECORDED);
    }
    await conn.update(escrowOps).set({ updatedAt: new Date(Date.now() - DAY) }).where(eq(escrowOps.kind, "release"));
    await expect(release()).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await conn.select().from(payouts))[0]).toMatchObject({ status: "released" });
    expect(await page()).toMatchObject({ step: "Pick winners", canClose: true });
  });

  it("is somebody else's release once the app's own can no longer turn up and did not", async () => {
    await approve(1);
    await release();
    await releasedByTheFunder();
    expect(await page()).toMatchObject({ step: "Release 1", canClose: false });
    await itsTimeIsOver();
    await expect(release()).rejects.toThrow(/already released on the escrow, outside Proofwork/);
    expect(await page()).toMatchObject({ canClose: true, canTick: [] });
  });
});
