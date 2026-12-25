import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { AppError } from "@/lib/errors";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveForPayout } from "@/services/payout";
import { said } from "./contest-on-net";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";
import { escrowVal } from "./tw-envelopes";

/**
 * Stellar takes 16,384 bytes of events and return value in one transaction,
 * and giving a payout publishes and returns the whole escrow
 * (`append-size.test.ts`). So a saved contest with more than ten prizes no
 * longer goes live. A draft from the time when every approved post was paid
 * meets the same limit with each payout: here 100 USDC for 20 posts of 5.
 */
const FUNDER = "G_FUNDER";
const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
const key = () => Keypair.random().publicKey();
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SLUG = `${"a".repeat(40)}-abcdef`;
const BRIEF = "Post about the launch in your own words. ".repeat(12).trim();
const LINK = (n: number) => `https://x.com/i/status/${2_125_492_216_470_593_000n + BigInt(n)}`;

/** What an append publishes and returns, in bytes, for an escrow with these lines after it. */
function appendBytes(lines: Array<{ description: string; status?: string; evidence: string }>): number {
  const [platform, ops] = [key(), key()];
  const escrow = escrowVal({
    engagementId: SLUG, title: "Launch week", description: BRIEF, platformFee: 0, receiverMemo: 0, trustline: CONTRACT,
    roles: { approver: ops, dispute_resolver: key(), platform, release_signer: key(), service_provider: ops },
    milestones: lines.map((l) => ({ ...l, amount: 50_000_000n, receiver: key(), flags: {} })),
  });
  const Body = xdr.ContractEventBody as never as { new (v: number, b: xdr.ContractEventV0): xdr.ContractEventBody };
  const event = new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0), contractId: Address.fromString(CONTRACT).toBuffer() as never, type: xdr.ContractEventType.contract(),
    body: new Body(0, new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("tw_update")], data: xdr.ScVal.scvVec([new Address(platform).toScVal(), xdr.ScVal.scvString(SLUG), escrow]) })),
  });
  return event.toXDR().length + escrow.toXDR().length;
}
/** FakeEscrow on a network that keeps its limit. */
class LimitedEscrow extends FakeEscrow {
  override async appendMilestones(...[id, wanted, ...rest]: Parameters<FakeEscrow["appendMilestones"]>) {
    const held = (await this.getEscrow(id)).milestones;
    if (appendBytes([...held.map((m) => ({ description: m.description, status: m.status, evidence: m.evidence })), ...wanted.map((m) => ({ description: m.description, evidence: "" }))]) > 16_384) {
      throw new AppError("ESCROW", "the network rejected the transaction; nothing was changed", { reason: "resource limit exceeded" });
    }
    return super.appendMilestones(id, wanted, ...rest);
  }
}

let conn: Db;
let close: () => Promise<void>;
const escrow = new LimitedEscrow();
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: SLUG, title: "Launch week", brief: BRIEF, rewardAmount: "5", prizes: null, budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: "G_DR",
  });
});
afterEach(() => close());

const deploy = async () => {
  const op = await prepareDeploy("cmp_1", actor, escrow, openGate(), conn);
  return confirmDeploy({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, LIMITS, conn);
};
const fund = async () => {
  const op = await prepareFund("cmp_1", actor, escrow, openGate(), conn);
  return confirmFund({ campaignId: "cmp_1", opId: op.opId, signedXdr: op.unsignedXdr }, actor, escrow, LIMITS, conn);
};

describe("a draft that pays per post, with more payouts than one escrow can hold", () => {
  it("does not go live, or every post it promises to pay can be paid", async () => {
    const refused = await said(deploy());
    if (refused !== "done") return expect(refused).toMatch(/can no longer be deployed or funded/);
    await fund();
    const answers = new Set<string>();
    for (let n = 1; n <= 20; n++) {
      await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `si68js${String(n).padStart(2, "0")}`, campaignId: "cmp_1", contributorPubkey: `G_C${n}`, workUrl: LINK(n), status: "decided" });
      await conn.insert(decisions).values({ id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:s${n}` });
      answers.add(await said(approveForPayout("cmp_1", [`sub_${n}`], { pubkey: FUNDER }, escrow, conn, async () => ({ found: true, authorId: "x", latestId: null }))));
    }
    const approved = await conn.select().from(payouts).where(eq(payouts.status, "approved"));
    expect(approved.length, `of 20 posts that passed; the funder reads: ${[...answers].filter((a) => a !== "done").join(" | ")}`).toBe(20);
  }, 60_000);
});
