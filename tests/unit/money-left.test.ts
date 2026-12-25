import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, submissions } from "@/db/schema";
import { campaignStage, leftOver, nextStep } from "@/domain/campaign-status";
import { FakeEscrow } from "@/escrow/fake";
import type { Unsigned } from "@/escrow/port";
import { awaitingReturn } from "@/services/access";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund, submissionCountsFor } from "@/services/campaign";
import { approveForPayout, approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { recordOutside } from "@/services/remainder";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * What is left of a campaign's money is not only its budget less what was
 * paid: the dispute resolver may settle a prize with part of it going to
 * somebody else, and anyone can send the escrow money. After the close the
 * campaign waits for a return exactly when there is something to return.
 */

const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });
const FUNDER = "G_FUNDER";
const RESOLVER = "G_DR";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const CAMPAIGN = "cmp_1";

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
let said: string[];

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  said = [];
  await conn.insert(campaigns).values({
    id: CAMPAIGN, slug: "camp-1", title: "Campaign", brief: "A brief long enough to pass validation.",
    rewardAmount: "10", budget: "20", deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

async function pass(n: number): Promise<string> {
  const id = `sub_${n}`;
  await conn.insert(submissions).values({ id, shortId: `s${n}`, campaignId: CAMPAIGN, contributorPubkey: `G_C${n}`, workUrl: `https://x.com/a/status/${n}`, status: "decided" });
  await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:s${n}` });
  return id;
}
const outside = async (built: Unsigned | Unsigned[]) => (await escrow.submit((Array.isArray(built) ? built[0] : built)?.unsignedXdr ?? "")).txHash;
const record = (contractId: string, txHash: string) => recordOutside({ contractId, txHash, say: (l) => void said.push(l) }, escrow, conn);
const campaign = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0]!;

async function closeInApp(): Promise<void> {
  const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
  await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
}

/** Two prizes of 10 out of a budget of 20, both approved; the first is released in the app. */
async function oneReleased(prizes: string[] | null): Promise<string> {
  await conn.update(campaigns).set({ prizes }).where(eq(campaigns.id, CAMPAIGN));
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  const ids = [await pass(1), await pass(2)];
  if (prizes) {
    // Places are given after the deadline.
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    await approveWinners(CAMPAIGN, ids.map((submissionId, i) => ({ submissionId, place: i + 1 })), { pubkey: FUNDER }, escrow, conn, livePost);
  } else {
    await approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost);
  }
  const [op] = await prepareReleaseOp(CAMPAIGN, ["sub_1"], { pubkey: FUNDER }, escrow, conn);
  await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op!.opId, signedXdr: op!.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
  return contractId;
}

const NOTHING = [{ address: FUNDER, amount: "10" }];
const A_PART = [{ address: "G_C2", amount: "6" }, { address: FUNDER, amount: "4" }];

describe.each([
  ["a winner campaign", ["10", "10"], "nothing to the winner", NOTHING],
  ["a winner campaign", ["10", "10"], "part of it to the winner", A_PART],
  ["a per-post campaign", null, "nothing to the winner", NOTHING],
])("%s (prizes %j): a disputed prize settled with %s", (_mode, prizes, _name, distributions) => {
  it("leaves an empty escrow, so the closed campaign is settled and waits for nobody", async () => {
    const contractId = await oneReleased(prizes);
    await outside(await escrow.buildDispute(contractId, "G_C2", [2]));
    const settled = await outside(await escrow.buildResolve(contractId, RESOLVER, 2, distributions));
    await record(contractId, settled);
    await closeInApp();
    expect((await escrow.readOnChain(contractId)).balance).toBe("0");

    const c = await campaign();
    const counts = (await submissionCountsFor([CAMPAIGN], conn)).get(CAMPAIGN)!;
    const stage = campaignStage(c, counts, new Date());
    expect.soft(nextStep(stage, c, counts, new Date())).toEqual({ kind: "done", owner: null });
    expect.soft((await awaitingReturn({ pubkey: RESOLVER }, conn)).map((r) => r.slug)).toEqual([]);
    expect(stage).toBe("settled");
  });
});

/** The state after a close: the stage every page shows, and whose return the resolver's list still holds. */
async function afterClose() {
  const c = await campaign();
  const counts = (await submissionCountsFor([CAMPAIGN], conn)).get(CAMPAIGN)!;
  return { stage: campaignStage(c, counts, new Date()), left: leftOver(c, counts), awaiting: (await awaitingReturn({ pubkey: RESOLVER }, conn)).map((r) => r.id) };
}

describe("money the escrow held before the fund, on a campaign whose prizes use the whole budget", () => {
  it.each(["1", "9"])("%s USDC: the closed campaign waits for its return", async (stray) => {
    await conn.update(campaigns).set({ prizes: ["10"], budget: "10" }).where(eq(campaigns.id, CAMPAIGN));
    const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
    const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
    // The funder's own test transfer to the new contract.
    escrow.escrows.get(contractId)!.balance = stray;
    const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
    await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
    await approveWinners(CAMPAIGN, [{ submissionId: await pass(1), place: 1 }], { pubkey: FUNDER }, escrow, conn, livePost);
    const [r] = await prepareReleaseOp(CAMPAIGN, ["sub_1"], { pubkey: FUNDER }, escrow, conn);
    await confirmReleaseOp({ campaignId: CAMPAIGN, opId: r!.opId, signedXdr: r!.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    await closeInApp();

    expect((await escrow.readOnChain(contractId)).balance).toBe(stray);
    expect(await afterClose()).toEqual({ stage: "closed_awaiting_return", left: stray, awaiting: [CAMPAIGN] });
  });
});

describe("what the close keeps of the escrow", () => {
  const closeOp = async () => (await conn.select().from(escrowOps).where(and(eq(escrowOps.campaignId, CAMPAIGN), eq(escrowOps.kind, "dispute"))))[0]!;

  it("is its balance then, also when the close was made outside the app", async () => {
    const contractId = await oneReleased(null);
    const [open] = await prepareReleaseOp(CAMPAIGN, ["sub_2"], { pubkey: FUNDER }, escrow, conn);
    await confirmReleaseOp({ campaignId: CAMPAIGN, opId: open!.opId, signedXdr: open!.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    escrow.escrows.get(contractId)!.balance = "3";
    await outside(await escrow.buildDispute(contractId, FUNDER, [0]));
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ details: { reason: "confirmed" } });
    expect((await closeOp()).payload).toMatchObject({ held: "3", outside: true });
    expect(await afterClose()).toEqual({ stage: "closed_awaiting_return", left: "3", awaiting: [CAMPAIGN] });
  });

  it("is nothing when the escrow cannot be read right after it: the close stands and the budget is what counts", async () => {
    await oneReleased(null);
    const [r] = await prepareReleaseOp(CAMPAIGN, ["sub_2"], { pubkey: FUNDER }, escrow, conn);
    await confirmReleaseOp({ campaignId: CAMPAIGN, opId: r!.opId, signedXdr: r!.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
    const read = escrow.readOnChain.bind(escrow);
    let closed = false;
    vi.spyOn(escrow, "readOnChain").mockImplementation(async (id) => {
      const state = await read(id);
      // The step's own check sees the close; the read after it fails.
      if (closed) throw new Error("rpc down");
      closed = state.milestones[0]?.disputed === true;
      return state;
    });
    await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    expect((await closeOp()).payload).not.toHaveProperty("held");
    expect(await afterClose()).toEqual({ stage: "settled", left: "0", awaiting: [] });
  });

  it("is not read again when the same close is confirmed a second time, after the money went back", async () => {
    const contractId = await oneReleased(null);
    const [r] = await prepareReleaseOp(CAMPAIGN, ["sub_2"], { pubkey: FUNDER }, escrow, conn);
    await confirmReleaseOp({ campaignId: CAMPAIGN, opId: r!.opId, signedXdr: r!.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
    escrow.escrows.get(contractId)!.balance = "3";
    await closeInApp();
    escrow.escrows.get(contractId)!.balance = "0";
    await conn.update(campaigns).set({ closedAt: null }).where(eq(campaigns.id, CAMPAIGN));
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await closeOp()).payload).toMatchObject({ held: "3" });
    expect((await campaign()).closedAt).not.toBeNull();
  });
});
