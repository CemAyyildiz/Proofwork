import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisionIntents, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { FakeEscrow } from "@/escrow/fake";
import { txHashOf } from "@/lib/tx";
import { abandonCampaign, confirmDeploy, confirmFund, fundMayLand, fundSubmitted, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveForPayout, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { checkSubmissionPost } from "@/services/post-check";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import { requestAppeal } from "@/services/review";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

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
const newFund = () => prepareFund(CAMPAIGN, actor, escrow, openGate().account, conn);
async function funded(): Promise<string> {
  const contractId = await deployed();
  await confirmFund(signed(await newFund()), actor, escrow, conn);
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
  await expect(send()).rejects.toThrow(/timed out/);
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
    await lostInFlight(() => confirmFund(signed(first), actor, escrow, conn));
    const second = await newFund();
    await escrow.submit(first.unsignedXdr);
    const sent = escrow.submits;
    await expect(confirmFund(signed(second), actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("press Fund again") });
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

    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("1 payout(s) still unreleased") });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "milestone_added", milestoneIndex: 1, amount: "10.0000000", place: null });
    expect((await campaign()).closedAt).toBeNull();

    await approve(["sub_1"], gonePost);
    await confirmReleaseOp(signed(await newRelease("sub_1")), funder, escrow, conn);
    await confirmClose(signed(await prepareClose(CAMPAIGN, funder, escrow, conn)), funder, escrow, conn);
    expect((await campaign()).closedAt).toBeInstanceOf(Date);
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
    await expect(confirmFund(signed(fund), actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign is closed" });
    expect(escrow.submits).toBe(sent);
  });

  const expireAt = async (opId: string, seconds: number) => {
    const op = await opOf(opId);
    await conn.update(escrowOps).set({ payload: { ...op.payload, maxTime: Math.floor(Date.now() / 1000) + seconds } }).where(eq(escrowOps.id, opId));
  };

  it("a failed fund blocks it only while its transaction can still land", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, conn));
    await expireAt(fund.opId, 0);
    expect(await fundMayLand(CAMPAIGN, conn)).toBe(true);
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("a fund transaction was sent") });
    await expireAt(fund.opId, -120);
    expect(await fundMayLand(CAMPAIGN, conn)).toBe(false);
    expect((await abandonCampaign(CAMPAIGN, actor, escrow, conn)).closedAt).toBeInstanceOf(Date);
  });

  it("a fund that landed keeps it from being given up even after its transaction expired", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, conn));
    await escrow.submit(fund.unsignedXdr);
    await expireAt(fund.opId, -120);
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("the escrow holds 100 USDC") });
  });

  it("an earlier fund still on its way counts although a newer one was prepared", async () => {
    await deployed();
    const fund = await newFund();
    await lostInFlight(() => confirmFund(signed(fund), actor, escrow, conn));
    await newFund();
    await expect(abandonCampaign(CAMPAIGN, actor, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("a fund transaction was sent") });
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
    await expect(requestAppeal("sub_2", { pubkey: "G_C2" }, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "campaign is closing" });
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
    const landed = async (h: string) => escrow.landed.has(h);
    const op = await prepareRemainderReturn(CAMPAIGN, { pubkey: "G_DR" }, escrow, conn, landed);
    const submit = escrow.submit.bind(escrow);
    vi.spyOn(escrow, "submit").mockImplementation(async (xdr) => {
      const res = await submit(xdr);
      escrow.escrows.get(contractId)!.balance = "0.0000001";
      return res;
    });
    const { txHash } = await confirmRemainderReturn(signed(op), { pubkey: "G_DR" }, escrow, conn, landed);
    expect((await campaign()).remainderTxHash).toBe(txHash);
  });
});

describe("two prepares, submits or closes that cross each other", () => {
  it("an earlier fund that landed keeps the fund step open, and says to press Fund again", async () => {
    await deployed();
    const first = await newFund();
    await lostInFlight(() => confirmFund(signed(first), actor, escrow, conn));
    const second = await newFund();
    expect(await fundSubmitted(CAMPAIGN, conn)).toBe(true);
    await escrow.submit(first.unsignedXdr);
    await expect(confirmFund(signed(second), actor, escrow, conn)).rejects.toThrow(/fund again/i);
    await expect(newFund()).rejects.toThrow(/already confirmed/);
    expect((await campaign()).fundedAt).not.toBeNull();
  });

  it("does not send a transaction whose op was prepared afresh between its check and its claim", async () => {
    await deployed();
    const first = await newFund();
    const real = conn.transaction.bind(conn);
    let second: Prepared | undefined;
    vi.spyOn(conn, "transaction").mockImplementationOnce((async (fn: Parameters<typeof real>[0]) => {
      second = await newFund();
      return real(fn);
    }) as typeof conn.transaction);
    await expect(confirmFund(signed(first), actor, escrow, conn)).rejects.toThrow(/in progress|changed/);
    expect(escrow.landed.has(txHashOf(first.unsignedXdr))).toBe(false);
    await confirmFund(signed(second!), actor, escrow, conn);
    expect((await campaign()).fundedAt).not.toBeNull();
  });

  it("keeps an attempt that was sent while a new one was being built", async () => {
    await deployed();
    const first = await newFund();
    const build = escrow.buildFund.bind(escrow);
    vi.spyOn(escrow, "buildFund").mockImplementationOnce(async (...args: Parameters<typeof build>) => {
      await lostInFlight(() => confirmFund(signed(first), actor, escrow, conn));
      return build(...args);
    });
    await expect(newFund()).rejects.toThrow(/changed concurrently/);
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
    await expect(requestAppeal("sub_1", { pubkey: "G_C1" }, conn)).rejects.toThrow(/campaign is closing/);
  });
});
