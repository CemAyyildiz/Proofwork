import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, sealedReviews, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund, submissionCountsFor } from "@/services/campaign";
import { approveForPayout, campaignForEscrow, MAX_PICKS_PER_APPROVE, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp, recordRemainder } from "@/services/payout";
import { STALE_SUBMITTED_MS } from "@/services/escrow-ops";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { FakeX } from "@/x/fake";
import { AppError } from "@/lib/errors";
import { asOwner, makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";
import type { PostAuthorReader } from "@/services/submission";

/** X finds every post: these tests are not about the post re-check. */
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_1";

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "10",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: "G_DR",
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

/** Deploy and fund through the services, as the funder's wallet would. */
async function funded(): Promise<string> {
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  return contractId;
}

/** A rubric-passed submission `sN` from contributor `G_CN`. */
async function pass(n: number): Promise<string> {
  const id = `sub_${n}`;
  await conn.insert(submissions).values({ id, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/a/status/${n}`, status: "decided" });
  await conn.insert(decisions).values({
    id: `dec_${n}`,
    submissionId: id,
    reviewerPubkey: "G_REV",
    outcome: "PASS",
    reasonCode: "R00_PASS",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:s${n}`,
  });
  return id;
}

/** Funded campaign with `count` passed submissions. */
async function passed(count: number): Promise<{ contractId: string; ids: string[] }> {
  const contractId = await funded();
  const ids: string[] = [];
  for (let n = 1; n <= count; n++) ids.push(await pass(n));
  return { contractId, ids };
}

const approve = (ids: string[]) => approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost);

async function payoutOf(submissionId: string) {
  return (await conn.select().from(payouts).where(eq(payouts.submissionId, submissionId)))[0];
}

async function opsOf(kind: "append_milestones" | "mark_delivered" | "approve" | "dispute") {
  return conn.select().from(escrowOps).where(eq(escrowOps.kind, kind));
}

async function lease() {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];
  if (!c) throw new Error("campaign missing");
  return { token: c.payoutLockToken, until: c.payoutLockUntil };
}

describe("approveForPayout", () => {
  it("a line written before, with the X handle in its link, is finished as it stands and not written again", async () => {
    const { contractId, ids } = await passed(1);
    await conn.update(submissions).set({ postId: null }).where(eq(submissions.id, "sub_1"));
    await escrow.appendMilestones(contractId, [{ description: "s1 https://x.com/a/status/1", amount: "10", receiver: "G_C1" }], escrow.rolesOf(contractId));
    await escrow.markDelivered(contractId, [{ index: 1, evidence: "https://x.com/a/status/1" }]);
    const deliver = vi.spyOn(escrow, "markDelivered");
    await expect(approve(ids)).resolves.toMatchObject({ appended: 0 });
    expect(deliver).not.toHaveBeenCalled();
    const ms = (await escrow.getEscrow(contractId)).milestones;
    expect(ms).toHaveLength(2);
    expect(ms[1]).toMatchObject({ description: "s1 https://x.com/a/status/1", evidence: "https://x.com/a/status/1", approved: true });
  });

  it("fresh approve: one append, payouts at chain indexes, one deliver and one approve op each", async () => {
    const { contractId, ids } = await passed(2);
    const append = vi.spyOn(escrow, "appendMilestones");
    const res = await approve(ids);

    expect(res.appended).toBe(2);
    expect(res.txHash).not.toBe("");
    expect(append).toHaveBeenCalledTimes(1);
    const ms = (await escrow.getEscrow(contractId)).milestones;
    expect(ms).toHaveLength(3);
    // The line stays public for good, so it names the post by its ID and leaves the X handle in the link out.
    expect(ms[1]).toMatchObject({ description: "s1 https://x.com/i/status/1", receiver: "G_C1", evidence: "https://x.com/i/status/1", approved: true });
    expect(ms[2]).toMatchObject({ description: "s2 https://x.com/i/status/2", receiver: "G_C2", evidence: "https://x.com/i/status/2", approved: true });
    expect(await payoutOf("sub_1")).toMatchObject({ milestoneIndex: 1, status: "approved" });
    expect(await payoutOf("sub_2")).toMatchObject({ milestoneIndex: 2, status: "approved" });
    expect((await opsOf("append_milestones")).map((o) => o.status)).toEqual(["confirmed"]);
    expect((await opsOf("mark_delivered")).map((o) => o.status)).toEqual(["confirmed", "confirmed"]);
    expect((await opsOf("approve")).map((o) => o.status)).toEqual(["confirmed", "confirmed"]);
    expect((await lease()).token).toBeNull();
  });

  it("retry after a landed append: no second append, same indexes, budget not double-counted", async () => {
    const { contractId, ids } = await passed(2);
    // 2 x 40 fits the 100 budget once; counting the landed milestones twice would not.
    await conn.update(campaigns).set({ rewardAmount: "40" }).where(eq(campaigns.id, CAMPAIGN));
    const append = vi.spyOn(escrow, "appendMilestones");
    const read = escrow.readOnChain.bind(escrow);
    let reads = 0;
    // Reads: initial, append verify, then the post-append re-read, which dies here.
    vi.spyOn(escrow, "readOnChain").mockImplementation(async (id) => {
      reads += 1;
      if (reads === 3) throw new Error("rpc down");
      return read(id);
    });
    await expect(approve(ids)).rejects.toThrow("rpc down");
    expect(await payoutOf("sub_1")).toBeUndefined();
    expect((await opsOf("append_milestones"))[0]?.status).toBe("confirmed");

    const res = await approve(ids);
    expect(res).toEqual({ appended: 0, txHash: "", remaining: [] });
    expect(append).toHaveBeenCalledTimes(1);
    expect((await read(contractId)).milestones).toHaveLength(3);
    expect(await payoutOf("sub_1")).toMatchObject({ milestoneIndex: 1, status: "approved" });
    expect(await payoutOf("sub_2")).toMatchObject({ milestoneIndex: 2, status: "approved" });
  });

  it("resumes a milestone_added payout: delivers and approves without a new append", async () => {
    const { ids } = await passed(1);
    const deliver = vi.spyOn(escrow, "markDelivered").mockRejectedValueOnce(new Error("timeout"));
    await expect(approve(ids)).rejects.toThrow("timeout");
    expect(await payoutOf("sub_1")).toMatchObject({ milestoneIndex: 1, status: "milestone_added" });

    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve(ids)).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
    expect(append).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(await payoutOf("sub_1")).toMatchObject({ milestoneIndex: 1, status: "approved" });
  });

  it("resumes a delivered payout: approves without delivering again", async () => {
    const { contractId, ids } = await passed(1);
    vi.spyOn(escrow, "approveMilestones").mockRejectedValueOnce(new Error("timeout"));
    await expect(approve(ids)).rejects.toThrow("timeout");
    expect(await payoutOf("sub_1")).toMatchObject({ status: "delivered" });

    const deliver = vi.spyOn(escrow, "markDelivered");
    await approve(ids);
    expect(deliver).not.toHaveBeenCalled();
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
    expect((await escrow.getEscrow(contractId)).milestones[1]?.approved).toBe(true);
  });

  it("re-selecting an approved payout makes no chain call", async () => {
    const { ids } = await passed(1);
    await approve(ids);
    const calls = [vi.spyOn(escrow, "appendMilestones"), vi.spyOn(escrow, "markDelivered"), vi.spyOn(escrow, "approveMilestones")];
    await expect(approve(ids)).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
    for (const c of calls) expect(c).not.toHaveBeenCalled();
    expect(await payoutOf("sub_1")).toMatchObject({ milestoneIndex: 1, status: "approved" });
  });

  it("re-selecting a released payout is refused", async () => {
    const { ids } = await passed(1);
    await approve(ids);
    await conn.update(payouts).set({ status: "released" }).where(eq(payouts.submissionId, "sub_1"));
    await expect(approve(ids)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released" });
  });

  it("a lease held by another run is refused before any chain call", async () => {
    const { ids } = await passed(1);
    await conn.update(campaigns).set({ payoutLockToken: "lease_other", payoutLockUntil: new Date(Date.now() + 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    const read = vi.spyOn(escrow, "readOnChain");
    await expect(approve(ids)).rejects.toMatchObject({ code: "CONFLICT", message: "payout run in progress" });
    expect(read).not.toHaveBeenCalled();
    expect((await lease()).token).toBe("lease_other");
  });

  it("two concurrent approves: one runs, the other is refused", async () => {
    const { ids } = await passed(1);
    const append = vi.spyOn(escrow, "appendMilestones");
    const results = await Promise.allSettled([approve(ids), approve(ids)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(rejected?.status === "rejected" ? rejected.reason : null).toMatchObject({ code: "CONFLICT", message: "payout run in progress" });
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("a stale lease is taken over and the run completes", async () => {
    const { ids } = await passed(1);
    await conn.update(campaigns).set({ payoutLockToken: "lease_dead", payoutLockUntil: new Date(Date.now() - 1_000) }).where(eq(campaigns.id, CAMPAIGN));
    await expect(approve(ids)).resolves.toMatchObject({ appended: 1 });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
    expect(await lease()).toEqual({ token: null, until: null });
  });

  it("a milestone with the prefix but another receiver is not taken as appended", async () => {
    const { contractId, ids } = await passed(1);
    await escrow.appendMilestones(contractId, [{ description: "s1 https://x.com/a/status/1", amount: "10", receiver: "G_OTHER" }], escrow.rolesOf(contractId));
    await expect(approve(ids)).resolves.toMatchObject({ appended: 1 });
    const ms = (await escrow.getEscrow(contractId)).milestones;
    expect(ms[1]).toMatchObject({ receiver: "G_OTHER", approved: false });
    expect(ms[2]).toMatchObject({ receiver: "G_C1", approved: true });
    expect(await payoutOf("sub_1")).toMatchObject({ milestoneIndex: 2, status: "approved" });
  });

  it("a budget that is an exact multiple of the reward pays every slot", async () => {
    // 100 / 10 = 10 slots; the close milestone's stroop must not take the last one.
    const { ids } = await passed(10);
    await expect(approve(ids.slice(0, 9))).resolves.toMatchObject({ appended: 9 });
    await expect(approve(ids.slice(9))).resolves.toMatchObject({ appended: 1 });
    expect(await payoutOf("sub_10")).toMatchObject({ status: "approved" });
  });

  it("one reward past an exact-multiple budget is still refused", async () => {
    const { ids } = await passed(11);
    await expect(approve(ids.slice(0, 10))).resolves.toMatchObject({ appended: 10 });
    await expect(approve(ids.slice(10))).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/cannot cover/) });
  });

  it("refused while a close is in flight, before any chain write", async () => {
    const { ids } = await passed(1);
    await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^campaign is closing: .*Press Close to finish it/) });
    expect(append).not.toHaveBeenCalled();
    expect(await payoutOf(ids[0] ?? "")).toBeUndefined();
    expect((await lease()).token).toBeNull();
  });

  it("missing rewards over the free balance are refused before any chain write", async () => {
    const { ids } = await passed(2);
    await conn.update(campaigns).set({ rewardAmount: "60" }).where(eq(campaigns.id, CAMPAIGN));
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/cannot cover/) });
    expect(append).not.toHaveBeenCalled();
    expect(await conn.select().from(escrowOps).where(eq(escrowOps.kind, "append_milestones"))).toHaveLength(0);
    expect((await lease()).token).toBeNull();
  });

  it("a lost lease aborts before the next chain step", async () => {
    const { ids } = await passed(1);
    const deliver = escrow.markDelivered.bind(escrow);
    vi.spyOn(escrow, "markDelivered").mockImplementation(async (id, updates) => {
      // Another run takes the lease while this one is mid-step.
      await conn.update(campaigns).set({ payoutLockToken: "lease_thief" }).where(eq(campaigns.id, CAMPAIGN));
      return deliver(id, updates);
    });
    const approveMs = vi.spyOn(escrow, "approveMilestones");
    await expect(approve(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/lost its lease/) });
    expect(approveMs).not.toHaveBeenCalled();
    expect(await payoutOf("sub_1")).toMatchObject({ status: "delivered" });
    expect((await lease()).token).toBe("lease_thief");
  });

  it("renew moves the lease expiry forward under the same token", async () => {
    const { ids } = await passed(1);
    let token: string | null = null;
    const deliver = escrow.markDelivered.bind(escrow);
    vi.spyOn(escrow, "markDelivered").mockImplementation(async (id, updates) => {
      token = (await lease()).token;
      await conn.update(campaigns).set({ payoutLockUntil: new Date(Date.now() - 1_000) }).where(eq(campaigns.id, CAMPAIGN));
      return deliver(id, updates);
    });
    const approveMs = escrow.approveMilestones.bind(escrow);
    let checked = false;
    vi.spyOn(escrow, "approveMilestones").mockImplementation(async (id, idx) => {
      const l = await lease();
      expect(token).not.toBeNull();
      expect(l.token).toBe(token);
      expect(l.until?.getTime()).toBeGreaterThan(Date.now());
      checked = true;
      return approveMs(id, idx);
    });
    await approve(ids);
    expect(checked).toBe(true);
  });

  it("one submission's failed deliver leaves the others approved, and a retry finishes it", async () => {
    const { ids } = await passed(3);
    const deliver = escrow.markDelivered.bind(escrow);
    let failed = false;
    vi.spyOn(escrow, "markDelivered").mockImplementation(async (id, updates) => {
      if (!failed && updates[0]?.index === 2) {
        failed = true;
        throw new Error("timeout");
      }
      return deliver(id, updates);
    });
    const approveMs = vi.spyOn(escrow, "approveMilestones");
    await expect(approve(ids)).rejects.toThrow("timeout");
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
    expect(await payoutOf("sub_2")).toMatchObject({ milestoneIndex: 2, status: "milestone_added" });
    expect(await payoutOf("sub_3")).toMatchObject({ status: "approved" });

    await expect(approve(ids)).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
    expect(await payoutOf("sub_2")).toMatchObject({ milestoneIndex: 2, status: "approved" });
    expect(approveMs.mock.calls.map((c) => c[1])).toEqual([[1], [3], [2]]);
  });

  it.each([
    ["appendMilestones", "append_milestones"],
    ["markDelivered", "mark_delivered"],
    ["approveMilestones", "approve"],
  ] as const)("%s accepted, and Stellar does not show it: the step stays open, and the next press finishes it", async (method, kind) => {
    const { ids } = await passed(1);
    const noop = { txHash: "tx_noop" };
    if (method === "appendMilestones") vi.spyOn(escrow, method).mockResolvedValueOnce(noop);
    else vi.spyOn(escrow, method).mockResolvedValueOnce([noop]);
    await expect(approve(ids)).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "unresolved" } });
    expect((await opsOf(kind))[0]).toMatchObject({ status: "submitted", error: expect.stringMatching(/was sent, but Stellar does not show it yet/) });
    await approve(ids);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
  });
});

describe("approve time budget and pick cap", () => {
  it("refuses more than MAX_PICKS_PER_APPROVE picks with a clear message, before any chain call or lease", async () => {
    const { ids } = await passed(MAX_PICKS_PER_APPROVE);
    const extra = [...ids, "sub_99"];
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve(extra)).rejects.toMatchObject({ code: "VALIDATION", message: "approve at most 10 submissions per request; send the rest in another request" });
    expect(append).not.toHaveBeenCalled();
    expect((await lease()).token).toBeNull();
    expect(MAX_PICKS_PER_APPROVE).toBe(10);
  });

  it("once the budget is spent no new pick starts: the run returns the rest, the lease is released, and the next call finishes them", async () => {
    const { ids } = await passed(3);
    // The clock passes the budget once the first pick has been approved on chain.
    const approveMs = vi.spyOn(escrow, "approveMilestones");
    const clock = () => (approveMs.mock.calls.length > 0 ? 1_000 : 0);
    const res = await approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost, { budgetMs: 500, clock });
    expect(res).toMatchObject({ appended: 3, remaining: ["sub_2", "sub_3"] });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
    expect(await payoutOf("sub_2")).toMatchObject({ status: "milestone_added" });
    expect(await payoutOf("sub_3")).toMatchObject({ status: "milestone_added" });
    expect(await lease()).toEqual({ token: null, until: null });

    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve(res.remaining)).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
    expect(append).not.toHaveBeenCalled();
    expect(await payoutOf("sub_2")).toMatchObject({ status: "approved" });
    expect(await payoutOf("sub_3")).toMatchObject({ status: "approved" });
  });

  it("a run that throws after the budget is spent still releases its lease", async () => {
    const { ids } = await passed(2);
    const deliver = vi.spyOn(escrow, "markDelivered").mockRejectedValueOnce(new Error("TW answered 500"));
    const clock = () => (deliver.mock.calls.length > 0 ? 1_000 : 0);
    await expect(approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost, { budgetMs: 500, clock })).rejects.toThrow("TW answered 500");
    expect(await lease()).toEqual({ token: null, until: null });
  });

  it("a budget spent before the X checks returns every pick with nothing written", async () => {
    const { ids } = await passed(2);
    const read = vi.spyOn(escrow, "readOnChain");
    const clock = () => (read.mock.calls.length > 0 ? 1_000 : 0);
    const post = vi.fn(livePost);
    const append = vi.spyOn(escrow, "appendMilestones");
    const res = await approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, post, { budgetMs: 500, clock });
    expect(res).toEqual({ appended: 0, txHash: "", remaining: ids });
    expect(post).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(await lease()).toEqual({ token: null, until: null });
  });

  it("a budget spent between deliver and approve leaves that pick delivered and in remaining", async () => {
    const { ids } = await passed(2);
    const deliver = vi.spyOn(escrow, "markDelivered");
    const approveMs = vi.spyOn(escrow, "approveMilestones");
    const clock = () => (deliver.mock.calls.length > 0 ? 1_000 : 0);
    const res = await approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost, { budgetMs: 500, clock });
    expect(res.remaining).toEqual(ids);
    expect(approveMs).not.toHaveBeenCalled();
    expect(await payoutOf("sub_1")).toMatchObject({ status: "delivered" });
    await expect(approve(res.remaining)).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
    expect(deliver).toHaveBeenCalledTimes(2);
  });

  it("an error carries the picks the request finished on chain", async () => {
    const { ids } = await passed(2);
    const real = escrow.approveMilestones.bind(escrow);
    vi.spyOn(escrow, "approveMilestones").mockImplementation(async (id, indexes) => {
      if (indexes[0] === 2) throw new AppError("ESCROW", "TW answered 500");
      return real(id, indexes);
    });
    await expect(approve(ids)).rejects.toMatchObject({ code: "ESCROW", details: { finished: ["sub_1"] } });
  });
});

describe("approve dry run", () => {
  const dry = (ids: string[]) => approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost, { dryRun: true });

  it("checks the whole selection against the funded balance, above the per-request cap, and writes nothing", async () => {
    const { ids } = await passed(11);
    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(dry(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/cannot cover/) });
    await expect(dry(ids.slice(0, 10))).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
    expect(append).not.toHaveBeenCalled();
    expect(await conn.select().from(payouts)).toEqual([]);
    expect(await lease()).toEqual({ token: null, until: null });
  });

  it("refuses a selection X finds a removed post in", async () => {
    const { ids } = await passed(2);
    const gone: PostAuthorReader = async () => ({ found: false, hidden: false });
    await expect(approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, gone, { dryRun: true })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await conn.select().from(payouts)).toEqual([]);
  });
});

describe("prepareReleaseOp: only the selected payouts", () => {
  const prepare = (ids: string[]) => prepareReleaseOp(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn);

  /** Prepare → sign → submit until the selection has nothing left, as the funder's page does. */
  async function releaseAll(ids: string[]): Promise<number[]> {
    const released: number[] = [];
    for (let i = 0; i <= ids.length; i++) {
      const [op] = await prepare(ids);
      if (!op) return released;
      const res = await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
      released.push(res.milestoneIndex);
    }
    throw new Error("release loop did not end");
  }

  it("3 approved, 2 selected: exactly those 2 milestones release, the 3rd stays approved", async () => {
    const { contractId, ids } = await passed(3);
    await approve(ids);
    const [a, b, c] = ids;
    if (!a || !b || !c) throw new Error("three submissions expected");

    expect(await releaseAll([a, c])).toEqual([1, 3]);
    const ms = (await escrow.getEscrow(contractId)).milestones;
    expect(ms.map((m) => m.released)).toEqual([false, true, false, true]);
    expect(await payoutOf(a)).toMatchObject({ status: "released" });
    expect(await payoutOf(b)).toMatchObject({ status: "approved", releaseTxHash: null });
    expect(await payoutOf(c)).toMatchObject({ status: "released" });

    // The one left out is released on its own later.
    expect(await releaseAll([b])).toEqual([2]);
    expect((await escrow.getEscrow(contractId)).milestones[2]?.released).toBe(true);
  });

  it("builds nothing for a selection that is not approved, already released or another campaign's", async () => {
    const { ids } = await passed(3);
    const [deliveredId, releasedId, passedOnly] = ids;
    if (!deliveredId || !releasedId || !passedOnly) throw new Error("three submissions expected");
    await approve([deliveredId, releasedId]);
    expect(await releaseAll([releasedId])).toEqual([2]);

    // Another campaign of the same funder, with an approved payout of its own.
    await conn.insert(campaigns).values({
      id: "cmp_2",
      slug: "camp-2",
      title: "Other",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "10",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: FUNDER,
      disputeResolverPubkey: "G_DR",
      escrowContractId: "C_OTHER",
    });
    await conn.insert(submissions).values({ id: "sub_x", shortId: "sx", campaignId: "cmp_2", contributorPubkey: "G_CX", workUrl: "https://x.com/a/status/9", status: "decided" });
    await conn.insert(payouts).values({ id: "pay_x", submissionId: "sub_x", milestoneIndex: 1, amount: "10", status: "approved" });
    await conn.update(payouts).set({ status: "delivered" }).where(eq(payouts.submissionId, deliveredId));

    const build = vi.spyOn(escrow, "buildRelease");
    expect(await prepare([releasedId, passedOnly, "sub_x", deliveredId, "sub_missing"])).toEqual([]);
    expect(build).not.toHaveBeenCalled();
    expect(await payoutOf("sub_x")).toMatchObject({ status: "approved" });
  });

  it("an empty selection is refused before anything is read", async () => {
    await passed(1);
    const read = vi.spyOn(escrow, "readOnChain");
    await expect(prepare([])).rejects.toMatchObject({ code: "VALIDATION" });
    expect(read).not.toHaveBeenCalled();
  });

  it("only the campaign's funder can prepare a release", async () => {
    const { ids } = await passed(1);
    await approve(ids);
    await expect(prepareReleaseOp(CAMPAIGN, ids, { pubkey: "G_OTHER" }, escrow, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it.each([
    ["pays another receiver", { receiver: "G_ATTACKER" }],
    ["pays another amount", { amount: "10.0000001" }],
    ["is another submission's", { description: "s9 https://x.com/a/status/9" }],
  ])("refuses to build a release whose milestone on chain %s", async (_name, change) => {
    const { contractId, ids } = await passed(1);
    await approve(ids);
    const m = escrow.escrows.get(contractId)?.milestones[1];
    if (!m) throw new Error("milestone 1 expected");
    Object.assign(m, change);
    const build = vi.spyOn(escrow, "buildRelease");
    await expect(prepare(ids)).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/not the payout for s1/) });
    expect(build).not.toHaveBeenCalled();
    expect(await conn.select().from(escrowOps).where(eq(escrowOps.kind, "release"))).toEqual([]);
  });

  it("decides by the ledger, not by Trustless Work's read of it", async () => {
    const { contractId, ids } = await passed(1);
    await approve(ids);
    // TW reports the payout's milestone; the ledger says it pays someone else.
    const honest = await escrow.getEscrow(contractId);
    vi.spyOn(escrow, "getEscrow").mockResolvedValue(honest);
    const ledger = escrow.escrows.get(contractId)?.milestones[1];
    if (!ledger) throw new Error("milestone 1 expected");
    ledger.receiver = "G_ATTACKER";
    await expect(prepare(ids)).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/not the payout for s1/) });
    // And the other way round: TW misreports, the ledger is right.
    ledger.receiver = "G_C1";
    vi.spyOn(escrow, "getEscrow").mockResolvedValue({ ...honest, milestones: honest.milestones.map((m) => ({ ...m, receiver: "G_ATTACKER" })) });
    await expect(prepare(ids)).resolves.toHaveLength(1);
  });

  it("builds the release when the milestone on chain is the payout's, with the amount stored with trailing zeros", async () => {
    const { ids } = await passed(1);
    await approve(ids);
    await conn.update(payouts).set({ amount: "10.0000000" }).where(eq(payouts.submissionId, "sub_1"));
    await expect(prepare(ids)).resolves.toHaveLength(1);
  });

  it("accepts a 0.69 USDC milestone written one stroop short by the provider's conversion, and nothing further off", async () => {
    const { contractId, ids } = await passed(1);
    await approve(ids);
    await conn.update(payouts).set({ amount: "0.69" }).where(eq(payouts.submissionId, "sub_1"));
    const m = escrow.escrows.get(contractId)?.milestones[1];
    if (!m) throw new Error("milestone 1 expected");
    m.amount = "0.6899998";
    await expect(prepare(ids)).rejects.toMatchObject({ code: "ESCROW" });
    m.amount = "0.6899999";
    await expect(prepare(ids)).resolves.toHaveLength(1);
  });
});

describe("what the append put on the escrow is held against what was asked", () => {
  it("a milestone with another amount is named, and never recorded as the payout", async () => {
    const { contractId, ids } = await passed(1);
    const real = escrow.appendMilestones.bind(escrow);
    vi.spyOn(escrow, "appendMilestones").mockImplementation((id, ms, roles, before) => real(id, ms.map((m) => ({ ...m, amount: "9" })), roles, before));
    await expect(approve(ids)).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/pays 9, not 10/) });
    expect((await escrow.getEscrow(contractId)).milestones[1]).toMatchObject({ receiver: "G_C1", amount: "9" });
    expect(await payoutOf("sub_1")).toBeUndefined();
    // A retry finds the same.
    vi.restoreAllMocks();
    await expect(approve(ids)).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/pays 9, not 10/) });
    expect(await payoutOf("sub_1")).toBeUndefined();
  });
});

describe("founder-sealed payout authority", () => {
  const SEALED_ADMIN = "G_FOUNDER_EXTERNAL";

  async function founderSealedPassed() {
    // Such a campaign is no longer deployed or funded: this one was, before that rule.
    await conn.update(campaigns).set({ releaseSignerPubkey: SEALED_ADMIN }).where(eq(campaigns.id, CAMPAIGN));
    const contractId = await funded();
    await conn.update(campaigns).set({ founderSealedReview: true }).where(eq(campaigns.id, CAMPAIGN));
    const submissionId = await pass(1);
    await conn.insert(sealedReviews).values({
      id: "sealed_1",
      submissionId,
      campaignId: CAMPAIGN,
      status: "finalized",
      itemRef: "proofwork:camp-1:s1",
      schemaRef: "proofwork:rubric-v2",
      revealRound: 1,
      commitDeadline: new Date(Date.now() - 20_000),
      revealDeadline: new Date(Date.now() - 10_000),
      auditorPubkey: "11".repeat(32),
      operatorPubkey: FUNDER,
      receiptVerified: true,
      finalDecisionId: "dec_1",
      createdBy: FUNDER,
    });
    return { contractId, submissionId };
  }

  it("makes the external founder the on-chain release signer and refuses owner or unrelated payout authority", async () => {
    const { contractId, submissionId } = await founderSealedPassed();
    const state = await escrow.getEscrow(contractId);
    expect(state.roles).toMatchObject({ funder: FUNDER, releaseSigner: SEALED_ADMIN, approver: "G_OPS" });

    await expect(approveForPayout(CAMPAIGN, [submissionId], { pubkey: FUNDER }, escrow, conn, livePost)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(approveForPayout(CAMPAIGN, [submissionId], { pubkey: "G_UNRELATED" }, escrow, conn, livePost)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(approveForPayout(CAMPAIGN, [submissionId], { pubkey: SEALED_ADMIN }, escrow, conn, livePost)).resolves.toMatchObject({ appended: 1 });

    await expect(prepareReleaseOp(CAMPAIGN, [submissionId], { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(prepareReleaseOp(CAMPAIGN, [submissionId], { pubkey: "G_UNRELATED" }, escrow, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Bypass the Proofwork service and attempt the release against the escrow
    // itself: the campaign creator is not the contract's release signer.
    const [ownerAttempt] = await escrow.buildRelease(contractId, FUNDER, [1]);
    if (!ownerAttempt) throw new Error("owner release transaction missing");
    await expect(escrow.submit(ownerAttempt.unsignedXdr)).rejects.toThrow("not a release signer");
    expect((await escrow.getEscrow(contractId)).milestones[1]?.released).toBe(false);

    const [op] = await prepareReleaseOp(CAMPAIGN, [submissionId], { pubkey: SEALED_ADMIN }, escrow, conn);
    if (!op) throw new Error("founder release operation missing");
    await expect(
      confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: SEALED_ADMIN }, escrow, conn),
    ).resolves.toMatchObject({ milestoneIndex: 1 });
    expect((await escrow.getEscrow(contractId)).milestones[1]?.released).toBe(true);
  });

  it("requires the sealed round to be receipt-verified and linked to the latest PASS decision", async () => {
    const { submissionId } = await founderSealedPassed();
    await conn.update(sealedReviews).set({ receiptVerified: false }).where(eq(sealedReviews.id, "sealed_1"));
    await expect(approveForPayout(CAMPAIGN, [submissionId], { pubkey: SEALED_ADMIN }, escrow, conn, livePost)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("no verified founder final decision"),
    });
  });
});

describe("approval re-checks each chosen post before any chain call", () => {
  /** X as the approval sees it: every passed post `sub_N` is post `N`, until removed. */
  let x: FakeX;
  const reader: PostAuthorReader = (id) => x.postAuthor(id);
  const approveChecked = (ids: string[]) => approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, reader);

  async function setup(count: number) {
    const out = await passed(count);
    x = new FakeX();
    for (let n = 1; n <= count; n++) x.addPost(String(n), "111");
    return out;
  }

  it("all posts live: the approval runs and each check is recorded", async () => {
    const { ids } = await setup(2);
    await expect(approveChecked(ids)).resolves.toMatchObject({ appended: 2 });
    expect(x.lookedUp.sort()).toEqual(["1", "2"]);
    const rows = await conn.select().from(submissions);
    expect(rows.every((r) => r.postCheckedAt !== null && r.postMissingAt === null)).toBe(true);
  });

  it("one post not found: the whole approval is refused, naming it, with no chain write", async () => {
    const { ids } = await setup(2);
    x.removePost("2");
    const write = vi.spyOn(escrow, "appendMilestones");
    await expect(approveChecked(ids)).rejects.toMatchObject({ code: "CONFLICT", message: "s2: Post not found on X. Try again after 10 minutes." });
    expect(write).not.toHaveBeenCalled();
    expect(await opsOf("append_milestones")).toEqual([]);
    expect(await conn.select().from(payouts)).toEqual([]);
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_2")))[0]?.postMissingAt).toBeInstanceOf(Date);
    expect(await lease()).toEqual({ token: null, until: null });
  });

  it("not found again 10 minutes later: removed, rejected and refused", async () => {
    const { ids } = await setup(1);
    x.removePost("1");
    await conn.update(submissions).set({ postMissingAt: new Date(Date.now() - POST_RECHECK_MS - 1000) }).where(eq(submissions.id, "sub_1"));
    await expect(approveChecked(ids)).rejects.toMatchObject({ code: "CONFLICT", message: "s1: Post deleted on X" });
    const s = (await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0];
    expect(s?.postRemovedAt).toBeInstanceOf(Date);
    expect(s?.withdrawnAt).toEqual(s?.postRemovedAt);
    expect(s?.status).toBe("rejected");
    // Asked again, the removal is named without another X call.
    const asked = x.lookedUp.length;
    await expect(approveChecked(ids)).rejects.toMatchObject({ message: "s1: Post deleted on X" });
    expect(x.lookedUp).toHaveLength(asked);
  });

  it("X down: refused before any chain write, nothing changed", async () => {
    const { ids } = await setup(1);
    x.failPosts();
    const write = vi.spyOn(escrow, "appendMilestones");
    await expect(approveChecked(ids)).rejects.toMatchObject({ code: "X", message: "couldn't check the post with X, try again" });
    expect(write).not.toHaveBeenCalled();
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]).toMatchObject({ postCheckedAt: null, postMissingAt: null, status: "decided" });
  });

  it("a pick resumed with its payout already recorded is not re-checked, so its milestone is never stranded", async () => {
    const { ids } = await setup(1);
    await approveChecked(ids);
    await conn.update(payouts).set({ status: "delivered" }).where(eq(payouts.submissionId, "sub_1"));
    x.failPosts();
    const asked = x.lookedUp.length;
    await expect(approveChecked(ids)).resolves.toMatchObject({ appended: 0 });
    expect(x.lookedUp).toHaveLength(asked);
  });

  it("a pick whose milestone is on chain without a payout row is not re-checked either", async () => {
    const { ids } = await setup(1);
    await approveChecked(ids);
    // As after a run that appended, then lost its payout write.
    await asOwner(conn, async () => void (await conn.delete(payouts)));
    x.failPosts();
    const asked = x.lookedUp.length;
    await expect(approveChecked(ids)).resolves.toMatchObject({ appended: 0 });
    expect(x.lookedUp).toHaveLength(asked);
    expect((await payoutOf("sub_1"))?.status).toBe("approved");
  });
});

describe("a contributor who can no longer be paid", () => {
  const approveLive = (ids: string[]) => approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost);
  const prepare = (ids: string[]) => prepareReleaseOp(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn);

  it("approval refuses a new pick whose wallet dropped its trustline, naming it, with no chain write", async () => {
    const { ids } = await passed(2);
    escrow.cannotReceive.add("G_C2");
    const write = vi.spyOn(escrow, "appendMilestones");
    await expect(approveLive(ids)).rejects.toMatchObject({ code: "CONFLICT", message: "s2: the contributor's wallet cannot take this payout now: it has no USDC trustline, or the trustline has no room for it" });
    expect(write).not.toHaveBeenCalled();
    expect(await conn.select().from(payouts)).toEqual([]);
    expect(await lease()).toEqual({ token: null, until: null });
  });

  it("approval refuses with nothing changed when the wallet cannot be read", async () => {
    const { ids } = await passed(1);
    escrow.receiverRead = "down";
    const write = vi.spyOn(escrow, "appendMilestones");
    await expect(approveLive(ids)).rejects.toMatchObject({ code: "LEDGER" });
    expect(write).not.toHaveBeenCalled();
    expect(await conn.select().from(payouts)).toEqual([]);
  });

  it("a pick already approved is resumed even after its wallet dropped the trustline", async () => {
    const { ids } = await passed(1);
    await approveLive(ids);
    escrow.cannotReceive.add("G_C1");
    await expect(approveLive(ids)).resolves.toMatchObject({ appended: 0 });
  });

  it("no release is built for a wallet that dropped its trustline after approval, and it builds again once the trustline is back", async () => {
    const { ids } = await passed(1);
    await approveLive(ids);
    escrow.cannotReceive.add("G_C1");
    const build = vi.spyOn(escrow, "buildRelease");
    await expect(prepare(ids)).rejects.toMatchObject({ code: "CONFLICT", message: "s1: the contributor's wallet cannot take this payout now: it has no USDC trustline, or the trustline has no room for it" });
    expect(build).not.toHaveBeenCalled();
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });

    escrow.cannotReceive.delete("G_C1");
    await expect(prepare(ids)).resolves.toHaveLength(1);
  });

  it("asks for room for the whole reward at approval, and for what arrives after the 0.3% fee at release", async () => {
    const { ids } = await passed(1);
    escrow.room.set("G_C1", "9.99");
    await expect(approveLive(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("has no room for it") });

    escrow.room.set("G_C1", "10");
    await approveLive(ids);
    escrow.room.set("G_C1", "9.9699999");
    await expect(prepare(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("has no room for it") });
    // 10 USDC leaves the escrow and 9.97 arrives: a limit set to exactly that does not hold the payment up.
    escrow.room.set("G_C1", "9.97");
    await expect(prepare(ids)).resolves.toHaveLength(1);
  });

  it("with others selected, the refusal says how to go on without this one", async () => {
    const { ids } = await passed(2);
    await approveLive(ids);
    escrow.cannotReceive.add("G_C1");
    await expect(prepare(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1: .* has no room for it; untick it to release the others$/) });
    escrow.receiverRead = "down";
    await expect(prepare(ids)).rejects.toMatchObject({ code: "LEDGER", message: "s1: couldn't check the contributor's wallet on Stellar, try again" });
  });

  it("a provider's refusal names the post whose release it was", async () => {
    const { ids } = await passed(1);
    await approveLive(ids);
    vi.spyOn(escrow, "buildRelease").mockRejectedValue(new AppError("ESCROW", "trustless work 400 on /release", { path: "/release", status: 400 }));
    await expect(prepare(ids)).rejects.toMatchObject({ code: "ESCROW", message: "s1: trustless work 400 on /release", details: { path: "/release", status: 400 } });
  });
});

describe("prepareClose", () => {
  const closeIt = () => prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);

  it.each(["pending", "appealed"] as const)("refused while a submission is %s", async (status) => {
    await passed(0);
    await conn.insert(submissions).values({ id: "sub_r", shortId: "sr", campaignId: CAMPAIGN, contributorPubkey: "G_CR", workUrl: "https://x.com/a/status/9", status });
    await expect(closeIt()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^1 submission\(s\) still in review/) });
    expect(await opsOf("dispute")).toHaveLength(0);
  });

  it("a prior close that never reached the chain does not lift the review guard", async () => {
    await passed(0);
    const op = await closeIt();
    await conn.update(escrowOps).set({ status: "failed" }).where(eq(escrowOps.id, op.opId));
    await conn.insert(submissions).values({ id: "sub_r", shortId: "sr", campaignId: CAMPAIGN, contributorPubkey: "G_CR", workUrl: "https://x.com/a/status/9", status: "pending" });
    await expect(closeIt()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/still in review/) });
    expect((await opsOf("dispute")).map((o) => o.status)).toEqual(["failed"]);
  });

  it("refused while an approve run holds the lease", async () => {
    await passed(0);
    await conn.update(campaigns).set({ payoutLockToken: "lease_other", payoutLockUntil: new Date(Date.now() + 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    await expect(closeIt()).rejects.toMatchObject({ code: "CONFLICT", message: "payout run in progress" });
    expect(await opsOf("dispute")).toHaveLength(0);
  });

  it("refused when prepared between an approve run's append and its payout upsert", async () => {
    const { ids } = await passed(1);
    const append = escrow.appendMilestones.bind(escrow);
    let raced: unknown = null;
    vi.spyOn(escrow, "appendMilestones").mockImplementation(async (id, ms, roles) => {
      const res = await append(id, ms, roles);
      raced = await closeIt().then(() => "prepared", (e: unknown) => e);
      return res;
    });
    await approve(ids);
    expect(raced).toMatchObject({ code: "CONFLICT", message: "payout run in progress" });
    expect(await opsOf("dispute")).toHaveLength(0);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
  });

  it("a dead lease does not block the close", async () => {
    await passed(0);
    await conn.update(campaigns).set({ payoutLockToken: "lease_dead", payoutLockUntil: new Date(Date.now() - 1_000) }).where(eq(campaigns.id, CAMPAIGN));
    await expect(closeIt()).resolves.toMatchObject({ kind: "dispute" });
    expect((await opsOf("dispute")).map((o) => o.status)).toEqual(["intent"]);
  });

  it("an unreadable chain behind a prior close gives a retryable conflict and changes no op", async () => {
    await passed(0);
    const op = await closeIt();
    await conn.update(escrowOps).set({ status: "submitted" }).where(eq(escrowOps.id, op.opId));
    await conn.insert(submissions).values({ id: "sub_r", shortId: "sr", campaignId: CAMPAIGN, contributorPubkey: "G_CR", workUrl: "https://x.com/a/status/9", status: "pending" });
    const before = await opsOf("dispute");
    vi.spyOn(escrow, "readOnChain").mockRejectedValue(new Error("rpc down"));
    await expect(closeIt()).rejects.toMatchObject({ code: "CONFLICT", message: "could not read chain state; retry" });
    expect(await opsOf("dispute")).toEqual(before);
  });

  it("confirm is refused when an approve run left an approved payout after the prepare", async () => {
    const { ids } = await passed(1);
    const op = await closeIt();
    // A close prepared and left unsigned stops blocking approval once stale.
    await conn.update(escrowOps).set({ updatedAt: new Date(Date.now() - STALE_SUBMITTED_MS - 1_000) }).where(eq(escrowOps.id, op.opId));
    await approve(ids);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
    const submit = vi.spyOn(escrow, "submit");
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/unreleased/),
    });
    expect(submit).not.toHaveBeenCalled();
    expect((await opsOf("dispute")).map((o) => o.status)).toEqual(["intent"]);
  });

  it("confirm is refused when a submission arrived after the prepare, and it stays pending", async () => {
    await passed(0);
    const op = await closeIt();
    await conn.insert(submissions).values({ id: "sub_late", shortId: "sl", campaignId: CAMPAIGN, contributorPubkey: "G_CL", workUrl: "https://x.com/a/status/8", status: "pending" });
    const submit = vi.spyOn(escrow, "submit");
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringMatching(/^1 submission\(s\) still in review/),
    });
    expect(submit).not.toHaveBeenCalled();
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_late")))[0]?.status).toBe("pending");
    expect((await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0]?.closedAt).toBeNull();
  });

  it("confirm is refused while an approve run holds the lease", async () => {
    await passed(0);
    const op = await closeIt();
    await conn.update(campaigns).set({ payoutLockToken: "lease_other", payoutLockUntil: new Date(Date.now() + 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    const submit = vi.spyOn(escrow, "submit");
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "payout run in progress",
    });
    expect(submit).not.toHaveBeenCalled();
    expect((await opsOf("dispute")).map((o) => o.status)).toEqual(["intent"]);
  });

  it("refused while a payout is unreleased", async () => {
    const { ids } = await passed(1);
    await approve(ids);
    await expect(closeIt()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/unreleased/) });
  });

  it("an unselected PASS submission does not block the close and stays decided", async () => {
    await passed(1);
    const op = await closeIt();
    expect(op.opId).toBeTruthy();
    expect((await opsOf("dispute")).map((o) => o.status)).toEqual(["intent"]);
    const s = (await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0];
    expect(s?.status).toBe("decided");
    expect(await payoutOf("sub_1")).toBeUndefined();
  });

  it("prepares the dispute op when every payout is released and the lease is free", async () => {
    const { ids } = await passed(2);
    await approve(ids);
    for (let n = 0; n < ids.length; n++) {
      const [op] = await prepareReleaseOp(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn);
      if (!op) throw new Error("no release prepared");
      await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    }
    const dispute = vi.spyOn(escrow, "buildDispute");
    await expect(closeIt()).resolves.toMatchObject({ unsignedXdr: expect.any(String) });
    expect(dispute).toHaveBeenCalledWith(expect.any(String), FUNDER, [0]);
    expect(await opsOf("dispute")).toHaveLength(1);
  });
});

describe("the remainder sweep's record", () => {
  const HASH = "a".repeat(64);
  const OTHER = "b".repeat(64);
  const remainder = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0]?.remainderTxHash;

  it("finds the campaign by its escrow, whoever funded it", async () => {
    const contractId = await funded();
    await expect(campaignForEscrow(contractId, conn)).resolves.toMatchObject({ id: CAMPAIGN, slug: "camp-1", funderPubkey: FUNDER });
  });

  it("an escrow no campaign has is not found, also while a campaign without an escrow exists", async () => {
    await expect(campaignForEscrow("C_UNKNOWN", conn)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await funded();
    await expect(campaignForEscrow("C_UNKNOWN", conn)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("records the hash on the campaign and changes nothing else on it", async () => {
    await funded();
    const before = (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];
    const row = await recordRemainder(CAMPAIGN, HASH, conn);
    expect(row).toEqual({ ...before, remainderTxHash: HASH });
  });

  it("recording the same hash again is accepted and leaves it in place", async () => {
    await recordRemainder(CAMPAIGN, HASH, conn);
    await expect(recordRemainder(CAMPAIGN, HASH, conn)).resolves.toMatchObject({ remainderTxHash: HASH });
    expect(await remainder()).toBe(HASH);
  });

  it("a second, different hash is refused and the first one stays", async () => {
    await recordRemainder(CAMPAIGN, HASH, conn);
    await expect(recordRemainder(CAMPAIGN, OTHER, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await remainder()).toBe(HASH);
  });

  it("a campaign that does not exist is not found", async () => {
    await expect(recordRemainder("cmp_none", HASH, conn)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await remainder()).toBeNull();
  });

  it.each(["", "abc", "A".repeat(64), "a".repeat(63), "a".repeat(65), `${"a".repeat(63)}g`])("refuses %j as a transaction hash and writes nothing", async (bad) => {
    await expect(recordRemainder(CAMPAIGN, bad, conn)).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await remainder()).toBeNull();
  });
});

describe("submissionCountsFor", () => {
  it("counts each campaign's submissions and payouts, and zeroes one without any", async () => {
    const { ids } = await passed(3);
    await conn.insert(submissions).values({ id: "sub_p", shortId: "sp", campaignId: CAMPAIGN, contributorPubkey: "G_CP", workUrl: "https://x.com/a/status/99" });
    await approve([ids[0] as string]);
    await conn.insert(campaigns).values({
      id: "cmp_2",
      slug: "camp-2",
      title: "Other",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "1",
      budget: "5",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: FUNDER,
      disputeResolverPubkey: "G_DR",
    });

    const counts = await submissionCountsFor([CAMPAIGN, "cmp_2"], conn);
    expect(counts.get(CAMPAIGN)).toMatchObject({ total: 4, inReview: 1, readyToPay: 2, awaitingSignature: 1, paid: 0, paidAmount: "0" });
    expect(counts.get("cmp_2")).toMatchObject({ total: 0, readyToPay: 0, paidAmount: "0" });
  });

  it("asks nothing of the database for no campaigns", async () => {
    expect((await submissionCountsFor([], conn)).size).toBe(0);
  });
});
