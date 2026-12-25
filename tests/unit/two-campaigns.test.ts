import { Keypair } from "@stellar/stellar-sdk";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, roleGrants, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import type { DecisionLedger, DecisionTxStatus, SignedDecision } from "@/ledger/decision-ledger";
import { abandonCampaign, confirmDeploy, confirmFund, prepareDeploy, prepareFund, submissionCountsFor } from "@/services/campaign";
import { CLOSING } from "@/services/escrow-ops";
import { loadCampaignEvidence } from "@/services/evidence";
import { approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { decide, decideSchema, requestAppeal, reviewLog } from "@/services/review";
import { createSubmission, mySubmission, payoutCount, type PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * Two teams run a campaign at the same time, in one database and on the same
 * platform keys. Nothing done in one may read or change the other's rows. The
 * neighbour always has the same milestone numbers and places, and open work of
 * every kind, so a query that forgets which campaign it is about shows here.
 */
type K = "a" | "b";
const id = (k: K) => `cmp_${k}`;
const funder = (k: K) => ({ pubkey: `G_F${k}` });
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });
const DAY = 86_400_000;

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const actor = (k: K) => ({ ...funder(k), platformAdmin: "G_ADMIN", platformOps: "G_OPS" });
const signed = (k: K, op: { opId: string; unsignedXdr: string }) => ({ campaignId: id(k), opId: op.opId, signedXdr: op.unsignedXdr });

async function deployed(k: K): Promise<string> {
  await conn.insert(campaigns).values({
    id: id(k),
    slug: `camp-${k}`,
    title: `Campaign ${k}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "50",
    prizes: ["50", "30"],
    budget: "100",
    deadlineAt: new Date(Date.now() + DAY),
    funderPubkey: funder(k).pubkey,
    disputeResolverPubkey: "G_DR",
  });
  const op = await prepareDeploy(id(k), actor(k), escrow, openGate(), conn);
  return (await confirmDeploy(signed(k, op), actor(k), escrow, LIMITS, conn)).contractId;
}
async function funded(k: K): Promise<string> {
  const contractId = await deployed(k);
  await confirmFund(signed(k, await prepareFund(id(k), actor(k), escrow, openGate(), conn)), actor(k), escrow, LIMITS, conn);
  return contractId;
}

/** Post `n` of campaign `k`, decided as `outcome`, or still in review. */
async function post(k: K, n: number, outcome: "PASS" | "FAIL" | null, wallet = `G_C${k}${n}`): Promise<string> {
  const sub = `sub_${k}${n}`;
  const postId = `${k === "a" ? 1 : 2}00${n}`;
  await conn.insert(submissions).values({
    id: sub,
    shortId: `${k}${n}`,
    campaignId: id(k),
    contributorPubkey: wallet,
    workUrl: `https://x.com/${k}/status/${postId}`,
    postId,
    status: outcome === null ? "pending" : outcome === "PASS" ? "decided" : "rejected",
  });
  if (outcome !== null) {
    await conn.insert(decisions).values({
      id: `dec_${k}${n}`,
      submissionId: sub,
      reviewerPubkey: "G_REV",
      outcome,
      reasonCode: outcome === "PASS" ? "R00_PASS" : "R06_SPAM",
      signals: {},
      note: `about ${k}${n}`,
      canonicalJson: "{}",
      decisionHash: "h",
      ledgerKey: `pw:${k}${n}`,
    });
  }
  return sub;
}
const over = (k: K) => conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, id(k)));
const setStatus = (sub: string, status: "pending" | "rejected" | "appealed") => conn.update(submissions).set({ status }).where(eq(submissions.id, sub));

const award = (k: K, submissionId: string, place = 1) => approveWinners(id(k), [{ submissionId, place }], funder(k), escrow, conn, livePost);
const prepareRelease = (k: K, submissionId: string) => prepareReleaseOp(id(k), [submissionId], funder(k), escrow, conn);
async function release(k: K, submissionId: string): Promise<string> {
  const [op] = await prepareRelease(k, submissionId);
  if (!op) throw new Error("no release prepared");
  return (await confirmReleaseOp(signed(k, op), funder(k), escrow, conn)).txHash;
}
const closeCampaign = async (k: K) => confirmClose(signed(k, await prepareClose(id(k), funder(k), escrow, conn)), funder(k), escrow, conn);

const payoutOf = async (submissionId: string) => (await conn.select().from(payouts).where(eq(payouts.submissionId, submissionId)))[0];
/** Every row that belongs to campaign `k`. */
async function rowsOf(k: K) {
  const subs = await conn.select().from(submissions).where(eq(submissions.campaignId, id(k))).orderBy(asc(submissions.id));
  return {
    campaign: await conn.select().from(campaigns).where(eq(campaigns.id, id(k))),
    subs,
    payouts: (await Promise.all(subs.map((s) => payoutOf(s.id)))).filter((p) => p !== undefined),
    ops: await conn.select().from(escrowOps).where(eq(escrowOps.campaignId, id(k))).orderBy(asc(escrowOps.id)),
  };
}

/** B: a prize approved and not released yet, a post in review and one in re-review. A: one passed post, nothing given yet. */
async function bothRunning(): Promise<void> {
  await funded("b");
  await post("b", 1, "PASS");
  await post("b", 2, null);
  await post("b", 3, "FAIL");
  await over("b");
  await setStatus("sub_b2", "rejected");
  await award("b", "sub_b1");
  await setStatus("sub_b2", "pending");
  await setStatus("sub_b3", "appealed");
  await funded("a");
  await post("a", 1, "PASS");
  await over("a");
}

describe("two campaigns at once", () => {
  it("one gives its prize, releases it and closes, while the other's rows stay as they were", async () => {
    await bothRunning();
    const before = await rowsOf("b");
    expect(before.payouts).toMatchObject([{ submissionId: "sub_b1", milestoneIndex: 1, status: "approved" }]);

    await award("a", "sub_a1");
    const hash = await release("a", "sub_a1");
    expect(await payoutOf("sub_a1")).toMatchObject({ milestoneIndex: 1, status: "released", releaseTxHash: hash });
    await closeCampaign("a");

    expect((await rowsOf("a")).campaign[0]?.closedAt).toBeInstanceOf(Date);
    expect(await rowsOf("b")).toEqual(before);
    // The neighbour's own release still finds its own payout.
    const own = await release("b", "sub_b1");
    expect(own).not.toBe(hash);
    expect(await payoutOf("sub_b1")).toMatchObject({ status: "released", releaseTxHash: own });
  });

  it("a post of the other campaign can be given no prize and no release", async () => {
    await bothRunning();
    await award("a", "sub_a1");
    const before = await rowsOf("a");
    await setStatus("sub_b2", "rejected");
    await setStatus("sub_b3", "rejected");
    await expect(award("b", "sub_a1", 2)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await prepareRelease("b", "sub_a1")).toEqual([]);
    expect(await rowsOf("a")).toEqual(before);
    expect((await rowsOf("b")).payouts).toHaveLength(1);
  });

  it("a step prepared in one campaign cannot be confirmed through the other", async () => {
    await bothRunning();
    await award("a", "sub_a1");
    const [releaseOp] = await prepareRelease("a", "sub_a1");
    await expect(confirmReleaseOp({ ...signed("a", releaseOp!), campaignId: id("b") }, funder("b"), escrow, conn)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await release("a", "sub_a1");
    const closeOp = await prepareClose(id("a"), funder("a"), escrow, conn);
    await expect(confirmClose({ ...signed("a", closeOp), campaignId: id("b") }, funder("b"), escrow, conn)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect((await conn.select().from(escrowOps).where(eq(escrowOps.id, closeOp.opId)))[0]).toMatchObject({ status: "intent", campaignId: id("a") });
  });

  it("a close under way in one stops new posts and re-reviews there only", async () => {
    const open = async (k: K, wallet: string, n: number) =>
      createSubmission({ campaignSlug: `camp-${k}`, workUrl: `https://x.com/w/status/77${n}` }, { pubkey: wallet }, conn, async () => true, async () => null, async () => ({ found: true, authorId: `x${n}`, latestId: null }), async () => ({ xUserId: `x${n}` }));
    await funded("a");
    await funded("b");
    await post("a", 1, "FAIL");
    // No post in B yet, so its funder may close it before the deadline.
    await prepareClose(id("b"), funder("b"), escrow, conn);
    await expect(open("b", Keypair.random().publicKey(), 1)).rejects.toMatchObject({ code: "CONFLICT", message: CLOSING });
    await expect(open("a", Keypair.random().publicKey(), 2)).resolves.toMatchObject({ campaignId: id("a"), status: "pending" });
    await expect(requestAppeal("sub_a1", { pubkey: "G_Ca1" }, conn)).resolves.toBeUndefined();
  });

  it("one wallet and one X account can enter both, and each page shows its own submission", async () => {
    await funded("a");
    await funded("b");
    const wallet = Keypair.random().publicKey();
    const enter = (k: K, n: number) =>
      createSubmission({ campaignSlug: `camp-${k}`, workUrl: `https://x.com/w/status/88${n}` }, { pubkey: wallet }, conn, async () => true, async () => null, async () => ({ found: true, authorId: "x1", latestId: null }), async () => ({ xUserId: "x1" }));
    const first = await enter("a", 1);
    const second = await enter("b", 2);
    expect((await mySubmission(id("a"), wallet, conn))?.submission.id).toBe(first.id);
    expect((await mySubmission(id("b"), wallet, conn))?.submission.id).toBe(second.id);
    await expect(enter("a", 3)).rejects.toMatchObject({ code: "CONFLICT", message: "you already submitted to this campaign" });
  });

  it("counts, the review log and the evidence report hold one campaign's rows only", async () => {
    await bothRunning();
    await award("a", "sub_a1");
    await release("a", "sub_a1");
    expect(await payoutCount(id("a"), conn)).toBe(1);
    const counts = await submissionCountsFor([id("a"), id("b")], conn);
    expect(counts.get(id("a"))).toMatchObject({ total: 1, inReview: 0, paid: 1 });
    expect(counts.get(id("b"))).toMatchObject({ total: 3, inReview: 2, paid: 0 });

    const log = await reviewLog(id("a"), funder("a"), conn);
    expect(log.rows.map((r) => [r.submission_short_id, r.contributor_pubkey, r.note])).toEqual([["a1", "G_Ca1", "about a1"]]);
    await expect(reviewLog(id("b"), funder("a"), conn)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Both prizes sit on milestone 1 of their own escrow: each report names its own winner for it.
    await release("b", "sub_b1");
    for (const [k, decided] of [["a", ["a1"]], ["b", ["b1", "b3"]]] as const) {
      const evidence = await loadCampaignEvidence(conn, `camp-${k}`);
      expect(evidence.decisions.map((d) => d.shortId).sort()).toEqual(decided);
      const lines = [...evidence.ops].flatMap(([kind, rows]) => rows.map((r) => `${kind} ${r.detail}`));
      expect(lines).toHaveLength((await rowsOf(k)).ops.length);
      for (const kind of ["mark_delivered", "approve", "release"]) {
        expect(lines.filter((l) => l.startsWith(`${kind} `))).toEqual([expect.stringMatching(new RegExp(`^${kind} ${k}1 · G_C${k}1`))]);
      }
    }
  });

  it("a reviewer who entered one campaign can still review the other, not that one", async () => {
    await funded("a");
    await funded("b");
    const reviewer = { pubkey: "G_REVIEWER" };
    await conn.insert(roleGrants).values({ pubkey: reviewer.pubkey, role: "reviewer" });
    await post("b", 1, null, reviewer.pubkey);
    await post("b", 2, null);
    await post("a", 1, null);
    const ledger: DecisionLedger = {
      serialize: async (fn) => fn(),
      sign: async (): Promise<SignedDecision> => ({ txHash: "tx_1", envelopeXdr: "env", expiresAt: new Date(Date.now() + 60_000) }),
      submit: async () => undefined,
      status: async (): Promise<DecisionTxStatus> => "success",
    };
    const answers = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
    const judge = (submissionId: string) =>
      decide(decideSchema.parse({ submissionId, signals: answers, reasonCode: "R00_PASS", note: "Looks fine", secondsTotal: 30 }), reviewer, ledger, conn, {}, livePost);
    await expect(judge("sub_b2")).rejects.toMatchObject({ code: "FORBIDDEN", details: { reason: "own_campaign" } });
    await expect(judge("sub_a1")).resolves.toMatchObject({ outcome: "PASS" });
  });

  it("an escrow never funded can be given up while the other campaign's is funded", async () => {
    await funded("b");
    await deployed("a");
    await expect(abandonCampaign(id("a"), funder("a"), escrow, conn)).resolves.toMatchObject({ id: id("a"), closedAt: expect.any(Date) });
    expect((await rowsOf("b")).campaign[0]).toMatchObject({ closedAt: null, fundedAt: expect.any(Date) });
  });
});
