import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow, type SendFailure } from "@/escrow/fake";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund, submissionCountsFor } from "@/services/campaign";
import { approveForPayout, approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp, type Winner } from "@/services/payout";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { FakeX } from "@/x/fake";
import { asOwner, makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";
import type { PostAuthorReader } from "@/services/submission";

/** X finds every post: these tests are not about the post re-check. */
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

/**
 * Winner campaigns through the payout service: the funder gives places to
 * eligible passes after the deadline, each place pays its own prize, and the
 * passes left without one are not selected. FakeEscrow stands in for the chain.
 */
const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_w";
const PRIZES = ["50", "30", "20"];

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "contest-1",
    title: "Contest",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "50",
    prizes: PRIZES,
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

async function funded(): Promise<string> {
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  return contractId;
}

async function decided(n: number, outcome: "PASS" | "FAIL"): Promise<string> {
  const id = `sub_${n}`;
  const status = outcome === "PASS" ? "decided" : "rejected";
  await conn.insert(submissions).values({ id, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/a/status/${n}`, status });
  await conn.insert(decisions).values({
    id: `dec_${n}`,
    submissionId: id,
    reviewerPubkey: "G_REV",
    outcome,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R06_SPAM",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:s${n}`,
  });
  return id;
}

const pass = (n: number) => decided(n, "PASS");

/** Funded, with `count` passes, and the deadline moved into the past unless `open`. */
async function contest(count: number, open = false): Promise<{ contractId: string; ids: string[] }> {
  const contractId = await funded();
  const ids: string[] = [];
  for (let n = 1; n <= count; n++) ids.push(await pass(n));
  if (!open) await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
  return { contractId, ids };
}

const award = (winners: Winner[]) => approveWinners(CAMPAIGN, winners, { pubkey: FUNDER }, escrow, conn, livePost);
const w = (n: number, place: number): Winner => ({ submissionId: `sub_${n}`, place });
const payoutOf = async (submissionId: string) => (await conn.select().from(payouts).where(eq(payouts.submissionId, submissionId)))[0];
const appends = async () => conn.select().from(escrowOps).where(eq(escrowOps.kind, "append_milestones"));

async function releaseAll(ids: string[]): Promise<void> {
  for (;;) {
    const [op] = await prepareReleaseOp(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn);
    if (!op) return;
    await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
  }
}

async function closeCampaign(): Promise<void> {
  const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
  await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
}

describe("approveWinners", () => {
  it("3 prizes, 5 passes: places 1–3 each pay their own prize, and the 2 others are not selected after close", async () => {
    const { contractId, ids } = await contest(5);
    const res = await award([w(3, 1), w(1, 2), w(5, 3)]);
    expect(res.appended).toBe(3);

    const ms = (await escrow.getEscrow(contractId)).milestones;
    expect(ms.slice(1).map((m) => [m.description, m.amount, m.receiver])).toEqual(
      expect.arrayContaining([
        ["s3 #1 https://x.com/i/status/3", "50", "G_C3"],
        ["s1 #2 https://x.com/i/status/1", "30", "G_C1"],
        ["s5 #3 https://x.com/i/status/5", "20", "G_C5"],
      ]),
    );
    expect(await payoutOf("sub_3")).toMatchObject({ place: 1, amount: "50.0000000", status: "approved" });
    expect(await payoutOf("sub_1")).toMatchObject({ place: 2, amount: "30.0000000", status: "approved" });
    expect(await payoutOf("sub_5")).toMatchObject({ place: 3, amount: "20.0000000", status: "approved" });

    await releaseAll(ids);
    for (const id of ["sub_1", "sub_3", "sub_5"]) expect((await payoutOf(id))?.status).toBe("released");
    // Every place is given: the two passes left over are not ready to pay, so nothing waits on the funder.
    expect((await submissionCountsFor([CAMPAIGN], conn)).get(CAMPAIGN)).toMatchObject({ paid: 3, readyToPay: 0, paidAmount: "100" });

    await closeCampaign();
    expect(await payoutOf("sub_2")).toBeUndefined();
    expect(await payoutOf("sub_4")).toBeUndefined();
    const rest = await conn.select().from(submissions).where(eq(submissions.status, "decided"));
    expect(rest.map((s) => s.id).sort()).toEqual(["sub_2", "sub_4"]);
  });

  it("refuses before the deadline with nothing on chain", async () => {
    const { contractId } = await contest(2, true);
    await expect(award([w(1, 1)])).rejects.toMatchObject({ code: "CONFLICT", message: "winners are picked after the deadline" });
    expect((await escrow.getEscrow(contractId)).milestones).toHaveLength(1);
    expect(await appends()).toHaveLength(0);
  });

  it("before the deadline the passes do not count as ready to pay; after it they do while places are free", async () => {
    await contest(2, true);
    expect((await submissionCountsFor([CAMPAIGN], conn)).get(CAMPAIGN)).toMatchObject({ readyToPay: 0 });
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    expect((await submissionCountsFor([CAMPAIGN], conn)).get(CAMPAIGN)).toMatchObject({ readyToPay: 2 });
  });

  it("refuses a place another submission holds, and the same place twice in one request, with nothing on chain", async () => {
    const { contractId } = await contest(3);
    await award([w(1, 1)]);
    const before = (await escrow.getEscrow(contractId)).milestones.length;
    await expect(award([w(2, 1)])).rejects.toMatchObject({ code: "CONFLICT", message: "place 1 is already given to s1" });
    await expect(award([w(2, 2), w(3, 2)])).rejects.toMatchObject({ code: "CONFLICT", message: "place 2 is given twice" });
    expect((await escrow.getEscrow(contractId)).milestones).toHaveLength(before);
    expect(await appends()).toHaveLength(1);
  });

  it("refuses moving a winner to another place", async () => {
    await contest(2);
    await award([w(1, 1)]);
    await expect(award([w(1, 2)])).rejects.toMatchObject({ code: "CONFLICT", message: "s1 already holds place 1" });
    // Approving again at its own place resumes, with no second append.
    await expect(award([w(1, 1)])).resolves.toEqual({ appended: 0, txHash: "", remaining: [] });
  });

  it.each([0, 4])("refuses place %i on a 3-prize campaign as a validation error", async (place) => {
    const { contractId } = await contest(1);
    await expect(award([w(1, place)])).rejects.toMatchObject({ code: "VALIDATION" });
    expect((await escrow.getEscrow(contractId)).milestones).toHaveLength(1);
  });

  it("a place whose milestone landed before its payout was recorded is still held", async () => {
    const { contractId } = await contest(2);
    const read = escrow.readOnChain.bind(escrow);
    let reads = 0;
    // Reads: initial, append verify, then the post-append re-read, which dies here.
    vi.spyOn(escrow, "readOnChain").mockImplementation(async (id) => {
      reads += 1;
      if (reads === 3) throw new Error("rpc down");
      return read(id);
    });
    await expect(award([w(1, 1)])).rejects.toThrow("rpc down");
    expect(await payoutOf("sub_1")).toBeUndefined();

    await expect(award([w(2, 1)])).rejects.toMatchObject({ code: "CONFLICT", message: "place 1 is already given to s1" });
    await expect(award([w(1, 2)])).rejects.toMatchObject({ code: "CONFLICT", message: "s1 already holds place 1" });
    await award([w(1, 1)]);
    expect(await payoutOf("sub_1")).toMatchObject({ place: 1, amount: "50.0000000", status: "approved" });
    expect((await read(contractId)).milestones).toHaveLength(2);
  });

  it("fewer winners: 1 of 3 places given, released and closed; the unassigned prizes stay for the remainder", async () => {
    const { contractId, ids } = await contest(3);
    await award([w(2, 1)]);
    await releaseAll(ids);
    expect((await escrow.getEscrow(contractId)).balance).toBe("50");
    await closeCampaign();
    expect((await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0]?.closedAt).toBeInstanceOf(Date);
    expect((await escrow.getEscrow(contractId)).milestones[0]?.disputed).toBe(true);
  });

  it("a winner campaign takes places, never a per-post approval, and a per-post campaign never takes places", async () => {
    await contest(1);
    await expect(approveForPayout(CAMPAIGN, ["sub_1"], { pubkey: FUNDER }, escrow, conn, livePost)).rejects.toMatchObject({ code: "VALIDATION" });
    await conn.update(campaigns).set({ prizes: null }).where(eq(campaigns.id, CAMPAIGN));
    await expect(award([w(1, 1)])).rejects.toMatchObject({ code: "VALIDATION" });
    expect(await appends()).toHaveLength(0);
  });

  it("a funded winner campaign nobody submitted to closes before its deadline; one submission arriving meanwhile stops the confirm", async () => {
    const contractId = await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    await conn.insert(submissions).values({ id: "sub_late", shortId: "late", campaignId: CAMPAIGN, contributorPubkey: "G_LATE", workUrl: "https://x.com/a/status/7", status: "rejected" });
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "a winner campaign with submissions closes after its deadline",
    });
    expect((await escrow.getEscrow(contractId)).milestones[0]?.disputed).toBe(false);

    await asOwner(conn, async () => void (await conn.delete(submissions).where(eq(submissions.id, "sub_late"))));
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).resolves.toMatchObject({ txHash: expect.any(String) });
    expect((await escrow.getEscrow(contractId)).milestones[0]?.disputed).toBe(true);
    const row = (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];
    expect(row?.closedAt).toBeInstanceOf(Date);
    expect(row && row.deadlineAt.getTime() > Date.now()).toBe(true);
  });

  it("a submission landing after the confirm's own checks is still caught by the claim, under the intake lock", async () => {
    const contractId = await funded();
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    // The claim is the confirm's one transaction: the submission lands just before it starts.
    const transaction = conn.transaction.bind(conn);
    let landed = false;
    vi.spyOn(conn, "transaction").mockImplementation((async (fn: Parameters<Db["transaction"]>[0]) => {
      if (!landed) {
        landed = true;
        await conn.insert(submissions).values({ id: "sub_race", shortId: "race", campaignId: CAMPAIGN, contributorPubkey: "G_RACE", workUrl: "https://x.com/a/status/8", status: "pending" });
      }
      return transaction(fn);
    }) as Db["transaction"]);
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "a winner campaign with submissions closes after its deadline",
    });
    expect(landed).toBe(true);
    expect((await escrow.getEscrow(contractId)).milestones[0]?.disputed).toBe(false);
    expect((await conn.select().from(escrowOps).where(eq(escrowOps.id, op.opId)))[0]?.status).toBe("intent");
  });

  it("a winner campaign cannot close before its deadline, at prepare or at submit; a per-post one still can", async () => {
    const { contractId } = await contest(2, true);
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "a winner campaign with submissions closes after its deadline",
    });
    // A close prepared after the deadline is not sent if the deadline is somehow ahead again.
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() + 86_400_000) }).where(eq(campaigns.id, CAMPAIGN));
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "a winner campaign with submissions closes after its deadline",
    });
    expect((await escrow.getEscrow(contractId)).milestones[0]?.disputed).toBe(false);

    await conn.update(campaigns).set({ prizes: null }).where(eq(campaigns.id, CAMPAIGN));
    await expect(confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn)).resolves.toMatchObject({
      txHash: expect.any(String),
    });
  });

  it("a post that failed the rubric gets no place, alone or beside a pass, and nothing is written", async () => {
    const { contractId } = await contest(1);
    await decided(2, "FAIL");
    for (const winners of [[w(2, 1)], [w(1, 1), w(2, 2)]]) {
      await expect(award(winners)).rejects.toMatchObject({ code: "CONFLICT", message: "s2 has not passed the rubric" });
    }
    // The status alone does not make a pass either: the decision itself has to be one.
    await conn.update(submissions).set({ status: "decided" }).where(eq(submissions.id, "sub_2"));
    await expect(award([w(2, 1)])).rejects.toMatchObject({ code: "CONFLICT", message: "s2 has not passed the rubric" });
    expect(await conn.select().from(payouts)).toEqual([]);
    expect(await appends()).toEqual([]);
    expect((await escrow.getEscrow(contractId)).milestones).toHaveLength(1);
  });

  it("a release recorded while the same place is approved again stays recorded", async () => {
    await contest(1);
    await award([w(1, 1)]);
    const update = conn.update.bind(conn);
    let released = false;
    vi.spyOn(conn, "update").mockImplementation(((table: Parameters<typeof conn.update>[0]) => {
      // The second run's first write to the payout: the release lands just before it.
      if (table === payouts && !released) {
        released = true;
        void update(payouts).set({ status: "released", releaseTxHash: "h_release" }).where(eq(payouts.submissionId, "sub_1")).execute();
      }
      return update(table);
    }) as typeof conn.update);
    await award([w(1, 1)]);
    expect(released).toBe(true);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", releaseTxHash: "h_release" });
  });

  it("only the funder gives places", async () => {
    await contest(1);
    await expect(approveWinners(CAMPAIGN, [w(1, 1)], { pubkey: "G_OTHER" }, escrow, conn, livePost)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("a platform step that breaks half-way while places are given", () => {
  const steps = ["appendMilestones", "markDelivered", "approveMilestones"] as const;
  const failures: SendFailure[] = ["landed-then-throw", "throw", "refused", "accept-without-effect", "lands-late"];

  it.each(steps.flatMap((step) => failures.map((how) => [step, how] as const)))("%s, %s: pressed again, each winner has one milestone, their own place and prize", async (step, how) => {
    const { contractId, ids } = await contest(3);
    const winners = [w(3, 1), w(1, 3)];
    const real = escrow[step].bind(escrow) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(escrow, step as "appendMilestones").mockImplementationOnce((async (...args: unknown[]) => {
      escrow.failNextServerOp(how);
      return real(...args);
    }) as typeof escrow.appendMilestones);

    // What the page does with an error: it says so, and the funder presses again.
    let presses = 0;
    for (;;) {
      presses += 1;
      const done = await award(winners).then(() => true, () => false);
      escrow.landLate();
      if (done) break;
      expect(presses).toBeLessThan(4);
    }

    const { milestones } = await escrow.getEscrow(contractId);
    const given = milestones.slice(1).map((m) => [m.description, m.amount, m.receiver, m.approved]);
    expect(given.sort()).toEqual([
      ["s1 #3 https://x.com/i/status/1", "20", "G_C1", true],
      ["s3 #1 https://x.com/i/status/3", "50", "G_C3", true],
    ]);
    for (const [submissionId, place, amount] of [["sub_1", 3, "20.0000000"], ["sub_3", 1, "50.0000000"]] as const) {
      const row = await payoutOf(submissionId);
      expect(row).toMatchObject({ status: "approved", place, amount });
      expect(milestones[row?.milestoneIndex ?? 0]?.description).toMatch(new RegExp(`^s${submissionId.slice(4)} #${place} `));
    }

    await releaseAll(ids);
    expect((await escrow.getEscrow(contractId)).balance).toBe("30");
    await closeCampaign();
    expect((await conn.select().from(payouts)).map((p) => p.status)).toEqual(["released", "released"]);
  });
});

describe("an approval whose prize is on the escrow already when Stellar does not show the next step", () => {
  it.each(["markDelivered", "approveMilestones"] as const)("%s: the funder reads that the prize stands and to press again", async (step) => {
    await contest(2);
    const real = escrow[step].bind(escrow) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(escrow, step as "markDelivered").mockImplementationOnce((async (...args: unknown[]) => {
      escrow.failNextServerOp("accept-without-effect");
      return real(...args);
    }) as typeof escrow.markDelivered);

    await expect(award([w(1, 1)])).rejects.toMatchObject({
      code: "CONFLICT",
      message: "the payout for s1 is on the escrow, but the next step of its approval is not confirmed yet. Reload the page in a minute and press again to go on from there",
      details: { reason: "unresolved" },
    });
    // The place is given: it can go to nobody else any more, and the next press finishes it.
    await expect(award([w(2, 1)])).rejects.toThrow("place 1 is already given to s1");
    await award([w(1, 1)]);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved", place: 1 });
  });
});

describe("approveWinners re-checks the posts", () => {
  it("a winner X cannot find refuses every place before any chain write; 10 minutes later it is removed and withdrawn", async () => {
    await contest(2);
    const x = new FakeX();
    x.addPost("1", "111");
    const reader = (id: string) => x.postAuthor(id);
    const write = vi.spyOn(escrow, "appendMilestones");
    await expect(approveWinners(CAMPAIGN, [w(1, 1), w(2, 2)], { pubkey: FUNDER }, escrow, conn, reader)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "s2: Post not found on X. Try again after 10 minutes.",
    });
    expect(write).not.toHaveBeenCalled();
    expect(await conn.select().from(payouts)).toEqual([]);

    await conn.update(submissions).set({ postMissingAt: new Date(Date.now() - POST_RECHECK_MS - 1000) }).where(eq(submissions.id, "sub_2"));
    await expect(approveWinners(CAMPAIGN, [w(1, 1), w(2, 2)], { pubkey: FUNDER }, escrow, conn, reader)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "s2: Post deleted on X",
    });
    expect(write).not.toHaveBeenCalled();
    const s2 = (await conn.select().from(submissions).where(eq(submissions.id, "sub_2")))[0];
    expect(s2).toMatchObject({ status: "rejected" });
    expect(s2?.withdrawnAt).toBeInstanceOf(Date);
    // The remaining winner is still given its place.
    await expect(approveWinners(CAMPAIGN, [w(1, 1)], { pubkey: FUNDER }, escrow, conn, reader)).resolves.toMatchObject({ appended: 1 });
  });
});

describe("a budget Trustless Work funded a stroop short", () => {
  /** A one-prize 0.41 USDC contest whose fund landed as `landed` (TW: 0.41 * 10^7 = 4099999.9999999995). */
  async function fundedAs(landed: string): Promise<string> {
    await conn.update(campaigns).set({ prizes: ["0.41"], budget: "0.41", rewardAmount: "0.41" }).where(eq(campaigns.id, CAMPAIGN));
    const real = escrow.buildFund.bind(escrow);
    vi.spyOn(escrow, "buildFund").mockImplementation((id, signer, _amount, roles) => real(id, signer, landed, roles));
    return (await contest(1)).contractId;
  }

  it("still pays its last prize at 4099999 stroops: TW floors that milestone the same way", async () => {
    await fundedAs("0.4099999");
    await expect(award([w(1, 1)])).resolves.toMatchObject({ appended: 1 });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "approved" });
  });

  it("two stroops short cannot cover it", async () => {
    const contractId = await fundedAs("0.4099999");
    const state = escrow.escrows.get(contractId);
    if (!state) throw new Error("no escrow");
    state.balance = "0.4099998";
    await expect(award([w(1, 1)])).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/cannot cover/) });
  });

  it("no new place while a submission is still in review; a place already on chain is still finished", async () => {
    await contest(2);
    await conn.insert(submissions).values({ id: "sub_wait", shortId: "wait", campaignId: CAMPAIGN, contributorPubkey: "G_WAIT", workUrl: "https://x.com/a/status/99", status: "appealed" });
    await expect(award([w(1, 1)])).rejects.toMatchObject({ code: "CONFLICT", message: "1 submission(s) still in review; give places once they are decided" });
    expect(await appends()).toEqual([]);
    expect(await conn.select().from(payouts)).toEqual([]);

    await conn.update(submissions).set({ status: "rejected" }).where(eq(submissions.id, "sub_wait"));
    await expect(award([w(1, 1)])).resolves.toMatchObject({ appended: 1 });

    // Another one goes back to review: the place already given is resumed, a new one waits.
    await conn.update(submissions).set({ status: "appealed" }).where(eq(submissions.id, "sub_wait"));
    await expect(award([w(1, 1)])).resolves.toMatchObject({ appended: 0 });
    await expect(award([w(2, 2)])).rejects.toMatchObject({ code: "CONFLICT" });
  });
});
