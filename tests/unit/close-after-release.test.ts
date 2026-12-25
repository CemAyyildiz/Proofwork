import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import type { AppError } from "@/lib/errors";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveForPayout, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";

/**
 * The escrow is read from a pool of RPC nodes. The release was confirmed (its
 * transaction by Horizon, its effect by one node), and the next press is
 * answered by another node that is a ledger behind. The payout is recorded as
 * paid with its transaction, so the close may wait, but it must not tell the
 * funder that the winner was not paid and that the operator is needed.
 */
const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const funder = { pubkey: FUNDER };
const CAMPAIGN = "cmp_1";
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });
const signed = (op: { opId: string; unsignedXdr: string }) => ({ campaignId: CAMPAIGN, opId: op.opId, signedXdr: op.unsignedXdr });

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  escrow = new FakeEscrow();
  await conn.insert(campaigns).values({ id: CAMPAIGN, slug: "camp-1", title: "Campaign", brief: "A brief long enough to pass validation.", rewardAmount: "10", budget: "100", deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: "G_DR" });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: CAMPAIGN, contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", status: "decided" });
  await conn.insert(decisions).values({ id: "dec_1", submissionId: "sub_1", reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: "pw:s1" });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

/** The campaign with its budget in the escrow and s1's prize approved. */
async function approved(): Promise<string> {
  const { contractId } = await confirmDeploy(signed(await prepareDeploy(CAMPAIGN, actor, escrow, openGate(), conn)), actor, escrow, LIMITS, conn);
  await confirmFund(signed(await prepareFund(CAMPAIGN, actor, escrow, openGate(), conn)), actor, escrow, LIMITS, conn);
  await approveForPayout(CAMPAIGN, ["sub_1"], funder, escrow, conn, livePost);
  return contractId;
}
async function release(): Promise<void> {
  await confirmReleaseOp(signed((await prepareReleaseOp(CAMPAIGN, ["sub_1"], funder, escrow, conn))[0]!), funder, escrow, conn);
  expect((await conn.select().from(payouts).where(eq(payouts.submissionId, "sub_1")))[0]).toMatchObject({ status: "released", milestoneIndex: 1, releaseTxHash: expect.any(String) });
}

describe("a second line on the escrow for a post that is paid already", () => {
  it("is named with the operator to write to, however often Close is pressed: no wait settles it", async () => {
    const contractId = await approved();
    // An append whose reply was lost and that landed after its retry had looked: the same line once more, open.
    const lines = escrow.escrows.get(contractId)!.milestones;
    lines.push({ ...lines[1]!, index: 2, status: "pending", evidence: "", approved: false });
    await release();
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "milestone(s) 2 still open in the escrow and not paid; contact the operator",
    });
  });
});

describe("closing right after a release, answered by a node that is behind", () => {
  it("does not say that the prize is not paid and needs the operator", async () => {
    const contractId = await approved();
    const behind = await escrow.readOnChain(contractId);
    await release();

    const node = vi.spyOn(escrow, "readOnChain").mockResolvedValue(behind);
    const said = await prepareClose(CAMPAIGN, funder, escrow, conn).then(() => "prepared", (e: AppError) => e.message);
    expect(said).not.toMatch(/not paid|contact the operator/);
    expect(said).toMatch(/again|retry|minute|prepared/);

    // The node has caught up: the same press goes through.
    node.mockRestore();
    await expect(prepareClose(CAMPAIGN, funder, escrow, conn)).resolves.toMatchObject({ kind: "dispute" });
  });
});
