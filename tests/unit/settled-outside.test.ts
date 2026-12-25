import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import type { Unsigned } from "@/escrow/port";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund, submissionCountsFor } from "@/services/campaign";
import { approveForPayout, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import { checkRemainder, recordOutside } from "@/services/remainder";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * The escrow is a public contract: a winner may dispute their own milestone,
 * the funder may release from another client, and the resolver settles
 * disputes with its own key. The app has to go on from what the escrow says,
 * and record such a step only from its own transaction.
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
    id: CAMPAIGN,
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "10",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: FUNDER,
    disputeResolverPubkey: RESOLVER,
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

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

const approve = (ids: string[]) => approveForPayout(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn, livePost);

/** A funded campaign whose `count` passes are approved on chain: milestones 1 to `count`. */
async function approved(count: number): Promise<{ contractId: string; ids: string[] }> {
  const d = await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn);
  const { contractId } = await confirmDeploy({ campaignId: CAMPAIGN, opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
  const f = await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn);
  await confirmFund({ campaignId: CAMPAIGN, opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
  const ids: string[] = [];
  for (let n = 1; n <= count; n++) ids.push(await pass(n));
  if (count > 0) await approve(ids);
  return { contractId, ids };
}

/** Signed and sent by some other client than the app. */
async function outside(built: Unsigned | Unsigned[]): Promise<string> {
  const u = Array.isArray(built) ? built[0] : built;
  return (await escrow.submit(u?.unsignedXdr ?? "")).txHash;
}
const disputeOutside = async (contractId: string, by: string, index: number) => outside(await escrow.buildDispute(contractId, by, [index]));
const releaseOutside = async (contractId: string, index: number) => outside(await escrow.buildRelease(contractId, FUNDER, [index]));
const resolveOutside = async (contractId: string, index: number, distributions: Array<{ address: string; amount: string }>) =>
  outside(await escrow.buildResolve(contractId, RESOLVER, index, distributions));

const prepareRelease = (ids: string[]) => prepareReleaseOp(CAMPAIGN, ids, { pubkey: FUNDER }, escrow, conn);
const record = (contractId: string, txHash: string) => recordOutside({ contractId, txHash, say: (l) => void said.push(l) }, escrow, conn);

async function closeCampaign(): Promise<void> {
  const op = await prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn);
  await confirmClose({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr }, { pubkey: FUNDER }, escrow, conn);
}

const payoutOf = async (id: string) => (await conn.select().from(payouts).where(eq(payouts.submissionId, id)))[0];
const submissionOf = async (id: string) => (await conn.select().from(submissions).where(eq(submissions.id, id)))[0];
const campaign = async () => (await conn.select().from(campaigns).where(eq(campaigns.id, CAMPAIGN)))[0];
const opsOf = async (kind: "release" | "resolve") => conn.select().from(escrowOps).where(eq(escrowOps.kind, kind));
const counts = async () => (await submissionCountsFor([CAMPAIGN], conn)).get(CAMPAIGN);

describe("a winner disputes their own approved milestone", () => {
  it("the release says so by name and builds nothing; the others are released without it", async () => {
    const { contractId, ids } = await approved(2);
    await disputeOutside(contractId, "G_C1", 1);
    const build = vi.spyOn(escrow, "buildRelease");
    await expect(prepareRelease(["sub_1"])).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 is in dispute on the escrow contract.*until the dispute is settled$/) });
    await expect(prepareRelease(ids)).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 is in dispute.*; untick it to release the others$/) });
    expect(build).not.toHaveBeenCalled();
    const [op] = await prepareRelease(["sub_2"]);
    expect(op?.milestoneIndex).toBe(2);
  });

  it("a payout stopped before its approval is refused the same way, with nothing sent", async () => {
    const { contractId } = await approved(0);
    const id = await pass(1);
    vi.spyOn(escrow, "approveMilestones").mockRejectedValueOnce(new Error("rpc down"));
    await expect(approve([id])).rejects.toThrow("rpc down");
    expect((await payoutOf(id))?.status).toBe("delivered");
    await disputeOutside(contractId, "G_C1", 1);
    const again = vi.spyOn(escrow, "approveMilestones");
    again.mockClear();
    await expect(approve([id])).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 is in dispute on the escrow contract/) });
    expect(again).not.toHaveBeenCalled();
  });

  it("the close waits for the dispute, naming the post, and goes through once it is settled, whatever the record still says", async () => {
    const { contractId } = await approved(1);
    await disputeOutside(contractId, "G_C1", 1);
    await expect(closeCampaign()).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 is in dispute on the escrow contract.*close/) });
    await resolveOutside(contractId, 1, [{ address: "G_C1", amount: "10" }]);
    await expect(prepareRelease(["sub_1"])).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 was settled on the escrow by the dispute resolver/) });
    expect((await payoutOf("sub_1"))?.status).toBe("approved");
    await closeCampaign();
    expect((await campaign())?.closedAt).not.toBeNull();
  });

  it("the remainder waits too: the sweep would take the disputed prize with it", async () => {
    const { contractId } = await approved(1);
    await disputeOutside(contractId, FUNDER, 0);
    await disputeOutside(contractId, "G_C1", 1);
    const check = () => checkRemainder({ contractId, resolver: RESOLVER }, escrow, null);
    await expect(check()).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(/milestones in dispute: 1/) });
    await resolveOutside(contractId, 1, [{ address: "G_C1", amount: "10" }]);
    await expect(check()).resolves.toMatchObject({ outcome: "sweep", state: { balance: "90" } });
  });
});

describe("the funder releases from another client", () => {
  it("the next release says it is already paid and builds nothing, and the close is not held up by it", async () => {
    const { contractId } = await approved(1);
    await releaseOutside(contractId, 1);
    const build = vi.spyOn(escrow, "buildRelease");
    const refused = await prepareRelease(["sub_1"]).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 was already released on the escrow, outside Proofwork/) });
    // Not `confirmed`: the release loop would take the row as done and be handed it again for ever.
    expect(refused).not.toMatchObject({ details: { reason: "confirmed" } });
    expect(build).not.toHaveBeenCalled();
    await closeCampaign();
    expect((await campaign())?.closedAt).not.toBeNull();
  });

  it("an envelope of the app that the wallet sent by itself is found and recorded at the next press", async () => {
    await approved(1);
    const [op] = await prepareRelease(["sub_1"]);
    const { txHash } = await escrow.submit(op?.unsignedXdr ?? "");
    await expect(prepareRelease(["sub_1"])).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "confirmed" } });
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", releaseTxHash: txHash });
  });
});

describe("recordOutside: a payout settled outside the app", () => {
  it("a release: the payout is paid with the transaction and its ledger's time, once", async () => {
    const { contractId } = await approved(2);
    const txHash = await releaseOutside(contractId, 1);
    const at = (await escrow.readCall(contractId, txHash))?.at;
    await record(contractId, txHash);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", amount: "10.0000000", releaseTxHash: txHash, releasedAt: at });
    expect((await submissionOf("sub_1"))?.status).toBe("paid");
    expect(await opsOf("release")).toMatchObject([{ status: "confirmed", txHash, payload: { milestoneIndex: 1, outside: true } }]);
    expect(await counts()).toMatchObject({ paid: 1, paidAmount: "10", awaitingSignature: 1 });
    expect(said.join("\n")).toMatch(/s1.*paid 10/);

    await record(contractId, txHash);
    expect(await opsOf("release")).toHaveLength(1);
    expect(said.at(-1)).toMatch(/already recorded/);
  });

  it("a resolution: the contributor's share is what was paid", async () => {
    const { contractId } = await approved(2);
    for (const n of [1, 2]) await disputeOutside(contractId, `G_C${n}`, n);
    const whole = await resolveOutside(contractId, 1, [{ address: "G_C1", amount: "10" }]);
    const part = await resolveOutside(contractId, 2, [
      { address: "G_C2", amount: "6.5" },
      { address: FUNDER, amount: "3.5" },
    ]);
    await record(contractId, whole);
    await record(contractId, part);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "released", amount: "10.0000000", releaseTxHash: whole });
    expect(await payoutOf("sub_2")).toMatchObject({ status: "released", amount: "6.5000000", releaseTxHash: part });
    expect((await submissionOf("sub_2"))?.status).toBe("paid");
    expect((await opsOf("resolve")).map((o) => o.txHash).sort()).toEqual([whole, part].sort());
    expect(await counts()).toMatchObject({ paid: 2, paidAmount: "16.5" });
  });

  it("a resolution that gave the contributor nothing: not paid, for good", async () => {
    const { contractId } = await approved(1);
    await disputeOutside(contractId, "G_C1", 1);
    const txHash = await resolveOutside(contractId, 1, [{ address: FUNDER, amount: "10" }]);
    await record(contractId, txHash);
    expect(await payoutOf("sub_1")).toMatchObject({ status: "failed", releaseTxHash: null, releasedAt: null });
    expect((await submissionOf("sub_1"))?.status).toBe("decided");
    expect(await opsOf("resolve")).toMatchObject([{ status: "confirmed", txHash }]);
    expect(await counts()).toMatchObject({ paid: 0, paidAmount: "0", readyToPay: 0, awaitingSignature: 0, unpaid: 1 });

    const append = vi.spyOn(escrow, "appendMilestones");
    await expect(approve(["sub_1"])).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringMatching(/^s1 was settled on the escrow by the dispute resolver/) });
    expect(append).not.toHaveBeenCalled();
    expect((await payoutOf("sub_1"))?.status).toBe("failed");

    await record(contractId, txHash);
    expect(await opsOf("resolve")).toHaveLength(1);
    await closeCampaign();
  });

  it("a milestone whose payout was never written gets its row from the escrow", async () => {
    const { contractId } = await approved(0);
    const id = await pass(1);
    // The run dies between its append and the payout row.
    const read = escrow.readOnChain.bind(escrow);
    let reads = 0;
    vi.spyOn(escrow, "readOnChain").mockImplementation(async (c) => {
      reads += 1;
      if (reads === 3) throw new Error("rpc down");
      return read(c);
    });
    await expect(approve([id])).rejects.toThrow("rpc down");
    expect(await payoutOf(id)).toBeUndefined();
    await disputeOutside(contractId, "G_C1", 1);
    const txHash = await resolveOutside(contractId, 1, [{ address: "G_C1", amount: "10" }]);
    await record(contractId, txHash);
    expect(await payoutOf(id)).toMatchObject({ milestoneIndex: 1, status: "released", amount: "10.0000000", releaseTxHash: txHash });
  });

  it("the app's own release, when it is named here: its row is confirmed and not listed twice", async () => {
    const { contractId } = await approved(1);
    const [op] = await prepareRelease(["sub_1"]);
    const { txHash } = await escrow.submit(op?.unsignedXdr ?? "");
    await record(contractId, txHash);
    expect(await opsOf("release")).toMatchObject([{ id: op?.opId, status: "confirmed", txHash }]);
    expect((await payoutOf("sub_1"))?.status).toBe("released");
  });

  it("a payout the app released itself is already recorded", async () => {
    const { contractId } = await approved(1);
    const [op] = await prepareRelease(["sub_1"]);
    const { txHash } = await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op?.opId ?? "", signedXdr: op?.unsignedXdr ?? "" }, { pubkey: FUNDER }, escrow, conn);
    const before = await payoutOf("sub_1");
    await record(contractId, txHash);
    expect(said.at(-1)).toMatch(/already recorded/);
    expect(await payoutOf("sub_1")).toEqual(before);
    expect(await opsOf("release")).toHaveLength(1);
  });

  it("refuses what is no settlement of a payout, and changes nothing", async () => {
    const { contractId } = await approved(1);
    const refused = async (txHash: string, message: RegExp) => expect(record(contractId, txHash)).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(message) });
    await refused("a".repeat(64), /does not report a{64} as a successful release, resolution or withdrawal of this escrow/);
    await refused("nope", /64 lowercase hex/);
    await refused(await disputeOutside(contractId, "G_C1", 1), /a dispute moves no money/);
    await disputeOutside(contractId, FUNDER, 0);
    await refused(await resolveOutside(contractId, 0, [{ address: FUNDER, amount: "0.0000001" }]), /milestone 0 is the campaign's close/);
    expect((await payoutOf("sub_1"))?.status).toBe("approved");
    expect(await opsOf("resolve")).toEqual([]);
  });

  it("a close made outside is recorded by the funder's Close, and the refusal says so", async () => {
    const { contractId } = await approved(0);
    const txHash = await disputeOutside(contractId, FUNDER, 0);
    await expect(record(contractId, txHash)).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(/closed the campaign.*when the funder presses Close in the app/) });
    expect((await campaign())?.closedAt).toBeNull();
    await expect(prepareClose(CAMPAIGN, { pubkey: FUNDER }, escrow, conn)).rejects.toThrow(/closed on the escrow contract, outside Proofwork; it is recorded here now/);
    expect((await campaign())?.closedAt).toBeInstanceOf(Date);
  });

  it("waits for a ledger read that shows it", async () => {
    const { contractId } = await approved(1);
    escrow.lag = Infinity;
    const txHash = await releaseOutside(contractId, 1);
    await expect(record(contractId, txHash)).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(/does not show it yet/) });
    expect((await payoutOf("sub_1"))?.status).toBe("approved");
    escrow.catchUp();
    await record(contractId, txHash);
    expect((await payoutOf("sub_1"))?.status).toBe("released");
  });

  it("a payout recorded with another transaction keeps it", async () => {
    const { contractId } = await approved(1);
    const txHash = await releaseOutside(contractId, 1);
    await conn.update(payouts).set({ status: "released", releaseTxHash: "b".repeat(64), releasedAt: new Date(0) }).where(eq(payouts.submissionId, "sub_1"));
    await expect(record(contractId, txHash)).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(/s1 is already recorded as paid with another transaction/) });
    expect((await payoutOf("sub_1"))?.releaseTxHash).toBe("b".repeat(64));
    expect(await opsOf("release")).toEqual([]);
  });

  it("an escrow the database does not know, or knows under another funder, records nothing", async () => {
    const { contractId } = await approved(1);
    const txHash = await releaseOutside(contractId, 1);
    await conn.update(campaigns).set({ funderPubkey: "G_OTHER" }).where(eq(campaigns.id, CAMPAIGN));
    await expect(record(contractId, txHash)).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(/another funder/) });
    await conn.update(campaigns).set({ funderPubkey: FUNDER, escrowContractId: "C_other" }).where(eq(campaigns.id, CAMPAIGN));
    await expect(record(contractId, txHash)).rejects.toMatchObject({ kind: "refused", message: expect.stringMatching(/no campaign with this escrow/) });
  });
});
