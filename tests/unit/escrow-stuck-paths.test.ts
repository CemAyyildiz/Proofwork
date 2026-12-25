import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisionIntents, decisions, escrowOps, payouts, sealedReviews, submissions } from "@/db/schema";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { addAmounts } from "@/escrow/amount";
import { FakeEscrow } from "@/escrow/fake";
import { txHashOf } from "@/lib/tx";
import { awaitingReturn } from "@/services/access";
import { abandonCampaign, confirmDeploy, confirmFund, fundMayLand, fundSubmitted, prepareDeploy, prepareFund } from "@/services/campaign";
import { CLOSING } from "@/services/escrow-ops";
import { approveForPayout, approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { checkSubmissionPost } from "@/services/post-check";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import { requestAppeal } from "@/services/review";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";
import { otherServer } from "./other-server";

vi.mock("@/db/advisory-lock", async (original) => (await import("./other-server")).beside(original));

/**
 * Ways a campaign's money could end up stuck: a transaction that lands after
 * the app built a second one, a reward milestone on chain that no payout row
 * shows, a campaign given up while its budget is on the way, and a post or an
 * appeal that changes under a close.
 */
const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const funder = { pubkey: FUNDER };
const CAMPAIGN = "cmp_1";
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });
const gonePost: PostAuthorReader = async () => ({ found: false, hidden: false });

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
  otherServer.does = null;
  vi.restoreAllMocks();
  await close();
});

type Prepared = { opId: string; unsignedXdr: string };
const signed = (op: Prepared) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });
const campaign = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0]!;
const opOf = async (id: string) => (await conn.select().from(escrowOps).where(eq(escrowOps.id, id)))[0]!;
const payoutOf = async (submissionId: string) => (await conn.select().from(payouts).where(eq(payouts.submissionId, submissionId)))[0];

async function deployed(): Promise<string> {
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  return (await confirmDeploy(signed(d), actor, escrow, LIMITS, conn)).contractId;
}
const newFund = () => prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
async function funded(): Promise<string> {
  const contractId = await deployed();
  await confirmFund(signed(await newFund()), actor, escrow, LIMITS, conn);
  return contractId;
}

async function pass(n: number): Promise<void> {
  await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/a/status/${n}`, postId: `${n}`, status: "decided" });
  await decision(n, "PASS");
}
async function decision(n: number, outcome: "PASS" | "FAIL", txHash: string | null = null): Promise<void> {
  await conn.insert(decisions).values({
    id: `dec_${n}`,
    submissionId: `sub_${n}`,
    reviewerPubkey: "G_REV",
    outcome,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R01_ACCOUNT",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:s${n}`,
    txHash,
  } as typeof decisions.$inferInsert);
}
const approve = (ids: string[], post = livePost) => approveForPayout(CAMPAIGN, ids, funder, escrow, conn, post);
async function newRelease(id: string): Promise<Prepared> {
  const [op] = await prepareReleaseOp(CAMPAIGN, [id], funder, escrow, conn);
  if (!op) throw new Error("no release prepared");
  return op;
}
/** Sent and answered with an error, while the network still holds the transaction: `escrow.submit` lands it later. */
async function lostInFlight(send: () => Promise<unknown>): Promise<void> {
  escrow.failNextSubmit("throw");
  await expect(send()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/transaction was sent, but Stellar does not show it yet/), details: { reason: "unresolved" } });
}

describe("a transaction that lands after a second one was built for the same step", () => {
  it("release: the first one's hash is recorded once the second is refused", async () => {
    await funded();
    await pass(1);
    await approve(["sub_1"]);
    const first = await newRelease("sub_1");
    await lostInFlight(() => confirmReleaseOp(signed(first), funder, escrow, conn));
    const second = await newRelease("sub_1");
    expect(second.unsignedXdr).not.toBe(first.unsignedXdr);
    await escrow.submit(first.unsignedXdr);
    await expect(confirmReleaseOp(signed(second), funder, escrow, conn)).rejects.toThrow();

    const hash = txHashOf(first.unsignedXdr);
    await expect(newRelease("sub_1")).rejects.toMatchObject({ code: "CONFLICT", message: `release already confirmed (tx ${hash})` });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", releaseTxHash: hash });
    expect(await opOf(first.opId)).toMatchObject({ status: "confirmed", txHash: hash });
  });

  it("release: found also while the second one waits for its signature", async () => {
    await funded();
    await pass(1);
    await approve(["sub_1"]);
    const first = await newRelease("sub_1");
    await lostInFlight(() => confirmReleaseOp(signed(first), funder, escrow, conn));
    await newRelease("sub_1");
    await newRelease("sub_1");
    await escrow.submit(first.unsignedXdr);
    await expect(newRelease("sub_1")).rejects.toMatchObject({ message: expect.stringContaining("already confirmed") });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", releaseTxHash: txHashOf(first.unsignedXdr) });
  });

  it("fund: a second fund is not sent once the first is in the escrow, and the first is recorded", async () => {
    const contractId = await deployed();
    const first = await newFund();
    await lostInFlight(() => confirmFund(signed(first), actor, escrow, LIMITS, conn));
    const second = await newFund();
    await escrow.submit(first.unsignedXdr);
    const sent = escrow.submits;
    await expect(confirmFund(signed(second), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("press Fund budget to record it") });
    expect(escrow.submits).toBe(sent);
    await expect(newFund()).rejects.toMatchObject({ message: expect.stringContaining("already confirmed") });
    expect((await campaign()).fundedAt).toBeInstanceOf(Date);
    expect((await escrow.getEscrow(contractId)).balance).toBe("100");
  });

  it("deploy: the first contract is recorded, not the second one's predicted id", async () => {
    const first = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    await lostInFlight(() => confirmDeploy(signed(first), actor, escrow, LIMITS, conn));
    await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    const { contractId } = await escrow.submit(first.unsignedXdr);
    await expect(prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn)).rejects.toMatchObject({ message: expect.stringContaining("already confirmed") });
    expect((await campaign()).escrowContractId).toBe(contractId);
  });
});

describe("a reward milestone on chain that no payout row shows", () => {
  const orphan = async (contractId: string) =>
    escrow.appendMilestones(contractId, [{ description: "s1 https://x.com/a/status/1", amount: "10", receiver: "G_C1" }], escrow.rolesOf(contractId));

  it("stops the close, becomes a payout to finish, and is paid even if its post was removed since", async () => {
    const contractId = await funded();
    await pass(1);
    await orphan(contractId);
    await conn.update(submissions).set({ status: "rejected", postRemovedAt: new Date(), withdrawnAt: new Date() }).where(eq(submissions.id, "sub_1"));

    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("s1 is on the escrow and not approved yet; approve it again") });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "milestone_added", milestoneIndex: 1, amount: "10.0000000", place: null });
    expect((await campaign()).closedAt).toBeNull();

    await approve(["sub_1"], gonePost);
    await confirmReleaseOp(signed(await newRelease("sub_1")), funder, escrow, conn);
    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
  });

  it("on a winner campaign it keeps its place and that place's prize, and nobody else gets the place", async () => {
    const contractId = await funded();
    await pass(1);
    await pass(2);
    await conn.update(campaigns).set({ prizes: ["50", "30"], deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    await escrow.appendMilestones(contractId, [{ description: "s1 #2 https://x.com/a/status/1", amount: "30", receiver: "G_C1" }], escrow.rolesOf(contractId));
    const award = (submissionId: string, place: number) => approveWinners(CAMPAIGN, [{ submissionId, place }], funder, escrow, conn, livePost);

    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("s1 is on the escrow and not approved yet; approve it again") });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "milestone_added", milestoneIndex: 1, amount: "30.0000000", place: 2 });

    await expect(award("sub_2", 2)).rejects.toMatchObject({ code: "CONFLICT", message: "place 2 is already given to s1" });
    await expect(award("sub_1", 1)).rejects.toMatchObject({ code: "CONFLICT", message: "s1 already holds place 2" });
    await award("sub_1", 2);
    await confirmReleaseOp(signed(await newRelease("sub_1")), funder, escrow, conn);
    expect(escrow.escrows.get(contractId)?.balance).toBe("70");
    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", place: 2 });
    expect(await payoutOf("sub_2")).toBeUndefined();
  });

  it("stops a close that was prepared before the milestone appeared, and nothing is sent", async () => {
    const contractId = await funded();
    await pass(1);
    const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
    await orphan(contractId);
    const sent = escrow.submits;
    await expect(confirmClose(signed(op), funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(escrow.submits).toBe(sent);
  });

  it("one that belongs to no submission is named, not adopted", async () => {
    const contractId = await funded();
    await escrow.appendMilestones(contractId, [{ description: "other", amount: "10", receiver: "G_X" }], escrow.rolesOf(contractId));
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("milestone(s) 1") });
    expect(await conn.select().from(payouts)).toEqual([]);
  });

  it("a close that already landed is still recorded", async () => {
    const contractId = await funded();
    const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
    await lostInFlight(() => confirmClose(signed(op), funder, escrow, conn));
    await escrow.submit(op.unsignedXdr);
    await orphan(contractId);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ message: expect.stringContaining("already confirmed") });
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
  });
});

describe("giving up a campaign and funding it", () => {
  it("a fund confirmed while the campaign is being given up is not sent", async () => {
    await deployed();
    const fund = await newFund();
    const transaction = conn.transaction.bind(conn);
    let first = true;
    // The claim that sends the fund starts right after the campaign was given up.
    vi.spyOn(conn, "transaction").mockImplementation((async (fn: Parameters<Db["transaction"]>[0]) => {
      if (first) {
        first = false;
        await conn.update(campaigns).set({ closedAt: new Date() }).where(eq(campaigns.id, CAMPAIGN));
      }
      return transaction(fn);
    }) as Db["transaction"]);
    const sent = escrow.submits;
    await expect(confirmFund(signed(fund), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign is closed" });
    expect(escrow.submits).toBe(sent);
  });

  const expireAt = async (opId: string, seconds: number) => {
    const op = await opOf(opId);
    await conn.update(escrowOps).set({ payload: { ...op.payload, maxTime: Math.floor(Date.now() / 1000) + seconds } }).where(eq(escrowOps.id, opId));
  };

  it("a failed fund blocks it only while its transaction can still land", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, LIMITS, conn));
    await expireAt(fund.opId, 0);
    expect(await fundMayLand(CAMPAIGN, conn)).toBe(true);
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("a fund transaction was sent") });
    await expireAt(fund.opId, -120);
    expect(await fundMayLand(CAMPAIGN, conn)).toBe(false);
    expect((await abandonCampaign(CAMPAIGN, actor, escrow, conn)).closedAt).toBeInstanceOf(Date);
  });

  const LANDED = "a fund transaction of this campaign reached the escrow. Reload the page and press Fund budget to record it, or close the campaign to get the money back";

  it("a fund that landed keeps it from being given up even after its transaction expired", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, LIMITS, conn));
    await escrow.submit(fund.unsignedXdr);
    await expireAt(fund.opId, -120);
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: LANDED });
  });

  it("so does one the ledger read does not show, and an earlier one behind a newer fund", async () => {
    await deployed();
    const first = await newFund();
    await lostInFlight(() => confirmFund(signed(first), actor, escrow, LIMITS, conn));
    const second = await newFund();
    await lostInFlight(() => confirmFund(signed(second), actor, escrow, LIMITS, conn));
    // The node the app reads stopped before the first fund landed.
    escrow.lag = Infinity;
    await escrow.submit(first.unsignedXdr);
    const { earlier } = (await opOf(second.opId)).payload as { earlier: Array<Record<string, unknown>> };
    const past = Math.floor(Date.now() / 1000) - 120;
    await conn.update(escrowOps).set({ payload: { ...(await opOf(second.opId)).payload, maxTime: past, earlier: earlier.map((a) => ({ ...a, maxTime: past })) } }).where(eq(escrowOps.id, second.opId));
    expect((await escrow.readOnChain((await campaign()).escrowContractId!)).balance).toBe("0");
    expect(await fundMayLand(CAMPAIGN, conn)).toBe(false);
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: LANDED });
    expect((await campaign()).closedAt).toBeNull();
  });

  it("nor is it given up while nobody can say whether a sent fund landed", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, LIMITS, conn));
    await expireAt(fund.opId, -120);
    const asked = vi.spyOn(escrow, "txSucceeded").mockRejectedValue(new Error("Horizon answered 503"));
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "could not read chain state; retry" });
    expect(asked).toHaveBeenCalledWith(txHashOf(fund.unsignedXdr), { once: true });
    expect((await campaign()).closedAt).toBeNull();
  });

  it("an earlier fund still on its way counts although a newer one was prepared", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, LIMITS, conn));
    await newFund();
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("a fund transaction was sent") });
  });
});

describe("a founder-sealed submission nobody can review any more", () => {
  const DAY = 86_400_000;
  /** The sealed campaign of these tests, `days` after its deadline, with one pass and one post whose round was never opened. */
  const sealed = async (days: number) => {
    await funded();
    await pass(1);
    await conn.insert(submissions).values({ id: "sub_2", shortId: "s2", campaignId: CAMPAIGN, contributorPubkey: "G_C2", workUrl: "https://x.com/a/status/2", postId: "2" });
    await conn.update(campaigns).set({ founderSealedReview: true, releaseSignerPubkey: FUNDER, prizes: ["10"], deadlineAt: new Date(Date.now() - days * DAY) }).where(eq(campaigns.id, CAMPAIGN));
    await conn.insert(sealedReviews).values({
      id: "sealed_1",
      submissionId: "sub_1",
      campaignId: CAMPAIGN,
      status: "finalized",
      itemRef: "i",
      schemaRef: "s",
      revealRound: 1,
      commitDeadline: new Date(Date.now() - 20_000),
      revealDeadline: new Date(Date.now() - 10_000),
      auditorPubkey: "11".repeat(32),
      operatorPubkey: FUNDER,
      receiptVerified: true,
      finalDecisionId: "dec_1",
      createdBy: FUNDER,
    });
  };
  const place = () => approveWinners(CAMPAIGN, [{ submissionId: "sub_1", place: 1 }], funder, escrow, conn, livePost);

  it("holds the places and the close for a week after the deadline", async () => {
    await sealed(6);
    await expect(place()).rejects.toMatchObject({ message: expect.stringContaining("still in review") });
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ message: expect.stringContaining("still in review") });
  });

  it("and no longer: the server gives the place and closes, as the page offers", async () => {
    await sealed(8);
    await expect(place()).resolves.toMatchObject({ appended: 1 });
    await confirmReleaseOp(signed(await newRelease("sub_1")), funder, escrow, conn);
    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_2")))[0]?.status).toBe("rejected");
  });
});

describe("money in an escrow that no fund of the app put there", () => {
  const holds = async (balance: string) => {
    escrow.escrows.get(await deployed())!.balance = balance;
  };

  it.each(["0.01", "1", "99.99"])("%s USDC does not stand in the way of the fund, and goes back with the remainder", async (stray) => {
    await holds(stray);
    await confirmFund(signed(await newFund()), actor, escrow, LIMITS, conn);
    expect((await campaign()).fundedAt).toBeInstanceOf(Date);
    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    const back = await prepareRemainderReturn(CAMPAIGN, { pubkey: "G_DR" }, escrow, conn);
    expect(back.amount).toBe(addAmounts("100", stray));
  });

  it.each([
    ["100", "100", "10"],
    ["100", "250", "10"],
    // One stroop short is what Trustless Work may write for 0.41, so it is that fund.
    ["0.41", "0.4099999", "0.1"],
  ])("a budget of %s stops at %s USDC: that may be a fund the app lost sight of", async (budget, balance, rewardAmount) => {
    await conn.update(campaigns).set({ budget, rewardAmount }).where(eq(campaigns.id, CAMPAIGN));
    await holds(balance);
    await expect(newFund()).rejects.toMatchObject({
      code: "CONFLICT",
      message: `the escrow already holds ${balance} USDC from a transaction this app did not record. Close the campaign to get it back, or write to the operator`,
    });
  });

  it("a campaign its funder gives up is closed instead of abandoned, and the resolver returns the money", async () => {
    await holds("1");
    const sent = escrow.submits;
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "the escrow holds 1 USDC, so this campaign cannot be abandoned. Close it instead: the dispute resolver then returns the money to your wallet",
    });
    expect(escrow.submits).toBe(sent);

    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    expect(await campaign()).toMatchObject({ fundedAt: null, closedAt: expect.any(Date) });
    const resolver = { pubkey: "G_DR" };
    expect((await awaitingReturn(resolver, conn)).map((c) => c.id)).toEqual([CAMPAIGN]);
    const back = await prepareRemainderReturn(CAMPAIGN, resolver, escrow, conn);
    expect(back).toMatchObject({ amount: "1", funder: FUNDER });
    await confirmRemainderReturn(signed(back), resolver, escrow, conn);
    expect(await awaitingReturn(resolver, conn)).toEqual([]);
    expect((await campaign()).remainderTxHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("a close the funder signed outside the app", () => {
  /** The funder's own dispute of the close milestone, sent by another client. */
  const closedOutside = async (contractId: string) => (await escrow.submit((await escrow.buildDispute(contractId, FUNDER, [0]))[0]!.unsignedXdr)).txHash;

  it("is recorded by the next press of Close, and the remainder can go back", async () => {
    const contractId = await funded();
    await closedOutside(contractId);
    const sent = escrow.submits;
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "the campaign was already closed on the escrow contract, outside Proofwork; it is recorded here now",
      details: { reason: "confirmed" },
    });
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
    expect(escrow.submits).toBe(sent);
    expect((await prepareRemainderReturn(CAMPAIGN, { pubkey: "G_DR" }, escrow, conn)).amount).toBe("100");
  });

  it("waits for what the app still owes: a review, and a prize not released", async () => {
    const contractId = await funded();
    await pass(1);
    await conn.update(submissions).set({ status: "pending" }).where(eq(submissions.id, "sub_1"));
    await closedOutside(contractId);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ message: expect.stringContaining("still in review") });
    await conn.update(submissions).set({ status: "decided" }).where(eq(submissions.id, "sub_1"));
    await approve(["sub_1"]);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ message: expect.stringContaining("still unreleased") });
    expect((await campaign()).closedAt).toBeNull();
    await confirmReleaseOp(signed(await newRelease("sub_1")), funder, escrow, conn);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
  });

  it("counts too once the resolver settled that dispute", async () => {
    const contractId = await funded();
    await closedOutside(contractId);
    await escrow.submit((await escrow.buildResolve(contractId, "G_DR", 0, [{ address: FUNDER, amount: "0.0000001" }])).unsignedXdr);
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
  });
});

describe("a database that fails between the two writes of a confirmed step", () => {
  /** The `n`th UPDATE from now on fails once, wherever it runs. */
  const failUpdate = (n: number) => {
    let seen = 0;
    const breaking = <T extends Db>(target: T): T =>
      new Proxy(target, {
        get(t, prop) {
          const value = Reflect.get(t, prop) as unknown;
          if (prop === "transaction") return (fn: (tx: Db) => Promise<unknown>) => t.transaction((tx) => fn(breaking(tx as unknown as Db)));
          if (prop === "update") {
            return (table: unknown) => {
              seen += 1;
              if (seen === n) throw new Error("connection lost");
              return (value as (x: unknown) => unknown).call(t, table);
            };
          }
          return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(t) : value;
        },
      });
    return breaking(conn);
  };

  it("a paid prize never reads as unpaid: the release writes payout and submission together, and the next prepare finishes it", async () => {
    await funded();
    await pass(1);
    await approve(["sub_1"]);
    const op = await newRelease("sub_1");
    // Claim, confirm, payout, then the submission.
    await expect(confirmReleaseOp(signed(op), funder, escrow, failUpdate(4))).rejects.toThrow("connection lost");
    expect((await payoutOf("sub_1"))?.status).toBe("approved");
    await expect(newRelease("sub_1")).rejects.toMatchObject({ message: expect.stringContaining("already confirmed") });
    expect((await payoutOf("sub_1"))?.status).toBe("released");
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]?.status).toBe("paid");
  });

  it("a close writes the campaign and its open submissions together", async () => {
    await funded();
    const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
    await expect(confirmClose(signed(op), funder, escrow, failUpdate(4))).rejects.toThrow("connection lost");
    expect((await campaign()).closedAt).toBeNull();
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ message: expect.stringContaining("already confirmed") });
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
  });
});

describe("what changes under a close", () => {
  it("an appeal that lands after the close's own checks stops it", async () => {
    await funded();
    await pass(1);
    const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
    const transaction = conn.transaction.bind(conn);
    let first = true;
    vi.spyOn(conn, "transaction").mockImplementation((async (fn: Parameters<Db["transaction"]>[0]) => {
      if (first) {
        first = false;
        await conn.update(submissions).set({ status: "appealed" }).where(eq(submissions.id, "sub_1"));
      }
      return transaction(fn);
    }) as Db["transaction"]);
    const sent = escrow.submits;
    await expect(confirmClose(signed(op), funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("still in review") });
    expect(escrow.submits).toBe(sent);
  });

  it("an appeal waiting its turn behind a close is refused once the close is on its way", async () => {
    await funded();
    await conn.insert(submissions).values({ id: "sub_2", shortId: "s2", campaignId: CAMPAIGN, contributorPubkey: "G_C2", workUrl: "https://x.com/a/status/2", status: "rejected" });
    await decision(2, "FAIL");
    const op = await prepareClose(CAMPAIGN, funder, escrow, conn);
    // Prepared a while ago: only sending it makes it a close in flight.
    await conn.update(escrowOps).set({ updatedAt: new Date(Date.now() - 600_000) }).where(eq(escrowOps.id, op.opId));
    const transaction = conn.transaction.bind(conn);
    vi.spyOn(conn, "transaction").mockImplementationOnce((async (fn: Parameters<Db["transaction"]>[0]) => {
      await conn.update(escrowOps).set({ status: "submitted", updatedAt: new Date() }).where(eq(escrowOps.id, op.opId));
      return transaction(fn);
    }) as Db["transaction"]);
    await expect(requestAppeal("sub_2", { pubkey: "G_C2" }, conn)).rejects.toMatchObject({ code: "CONFLICT", message: CLOSING });
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_2")))[0]?.status).toBe("rejected");
  });
});

describe("a post that disappears while its decision is on the way to the chain", () => {
  it("is removed only once the decision is finished", async () => {
    await funded();
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", postId: "1", status: "pending" });
    await conn.insert(decisionIntents).values({
      submissionId: "sub_1",
      reviewerPubkey: "G_REV",
      canonicalJson: "{}",
      input: { note: "", appealOf: null, secondsTotal: 1, secondsPerSignal: {}, sharedFundingCount: null },
      txHash: "a".repeat(64),
    });
    const t0 = Date.now();
    const check = (ms: number) => checkSubmissionPost("sub_1", gonePost, conn, new Date(t0 + ms));
    expect(await check(0)).toBe("missing");
    expect(await check(POST_RECHECK_MS)).toBe("missing");
    expect((await conn.select().from(submissions))[0]).toMatchObject({ status: "pending", postRemovedAt: null, withdrawnAt: null });
    await conn.delete(decisionIntents);
    expect(await check(POST_RECHECK_MS + 1)).toBe("removed");
  });
});

describe("dust sent to an escrow while its remainder goes back", () => {
  it("the return that emptied it is still the one recorded", async () => {
    const contractId = await funded();
    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    const op = await prepareRemainderReturn(CAMPAIGN, { pubkey: "G_DR" }, escrow, conn);
    const submit = escrow.submit.bind(escrow);
    vi.spyOn(escrow, "submit").mockImplementation(async (xdr) => {
      const res = await submit(xdr);
      escrow.escrows.get(contractId)!.balance = "0.0000001";
      return res;
    });
    const { txHash } = await confirmRemainderReturn(signed(op), { pubkey: "G_DR" }, escrow, conn);
    expect((await campaign()).remainderTxHash).toBe(txHash);
  });
});

describe("two prepares, submits or closes that cross each other", () => {
  it("an earlier fund that landed keeps the fund step open, and says to press Fund budget", async () => {
    await deployed();
    const first = await newFund();
    await lostInFlight(() => confirmFund(signed(first), actor, escrow, LIMITS, conn));
    const second = await newFund();
    expect(await fundSubmitted(CAMPAIGN, conn)).toBe(true);
    await escrow.submit(first.unsignedXdr);
    await expect(confirmFund(signed(second), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ message: expect.stringContaining("press Fund budget to record it"), details: { reason: "unresolved" } });
    await expect(newFund()).rejects.toThrow(/already confirmed/);
    expect((await campaign()).fundedAt).not.toBeNull();
  });

  it("does not send a transaction whose op was prepared afresh between its check and its claim", async () => {
    await deployed();
    const first = await newFund();
    let second: Prepared | undefined;
    otherServer.does = async () => { second = await newFund(); };
    await expect(confirmFund(signed(first), actor, escrow, LIMITS, conn)).rejects.toMatchObject({ details: { reason: "in-progress" } });
    expect(escrow.landed.has(txHashOf(first.unsignedXdr))).toBe(false);
    await confirmFund(signed(second!), actor, escrow, LIMITS, conn);
    expect((await campaign()).fundedAt).not.toBeNull();
  });

  it("keeps an attempt that was sent while a new one was being built", async () => {
    await deployed();
    const first = await newFund();
    const build = escrow.buildFund.bind(escrow);
    vi.spyOn(escrow, "buildFund").mockImplementationOnce(async (...args: Parameters<typeof build>) => {
      await lostInFlight(() => confirmFund(signed(first), actor, escrow, LIMITS, conn));
      return build(...args);
    });
    await expect(newFund()).rejects.toThrow("another press or tab changed this step meanwhile");
    await escrow.submit(first.unsignedXdr);
    await expect(newFund()).rejects.toThrow(/already confirmed/);
    expect((await campaign()).fundedAt).not.toBeNull();
  });

  it("takes no appeal while a close that failed can still land", async () => {
    await funded();
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", postId: "1", status: "rejected" });
    await decision(1, "FAIL", "t");
    const closing = await prepareClose(CAMPAIGN, funder, escrow, conn);
    await lostInFlight(() => confirmClose(signed(closing), funder, escrow, conn));
    await expect(requestAppeal("sub_1", { pubkey: "G_C1" }, conn)).rejects.toThrow(CLOSING);
  });
});
