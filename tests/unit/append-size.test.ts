import { Address, hash, Keypair, Networks, type Operation, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { MAX_PRIZES } from "@/domain/prizes";
import { FakeEscrow } from "@/escrow/fake";
import type { ExpectedEscrow, ExpectedMilestone } from "@/escrow/xdr-guard";
import { AppError } from "@/lib/errors";
import { confirmDeploy, confirmFund, prepareDeploy, prepareFund } from "@/services/campaign";
import { approveWinners, MAX_PICKS_PER_APPROVE } from "@/services/payout";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";
import { LIMITS, openGate } from "./funder-wallet";
import { escrowVal } from "./tw-envelopes";
import recorded from "./tw-testnet-envelopes.json";

/**
 * The escrow contract's `update_escrow` publishes the whole escrow in an event
 * (tw_update) and returns it as well. The network limits what one transaction
 * may publish and return together (`tx_max_contract_events_size_bytes`):
 * 16,384 bytes on mainnet and testnet, read from both on 2026-12-24. So the
 * size of the prize lines ends a campaign long before the contract's 50
 * milestones do.
 */
const NETWORK_LIMIT_BYTES = 16_384;

const key = () => Keypair.random().publicKey();
const CONTRACT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SLUG = `${"a".repeat(40)}-abcdef`;
const LINK = (n: number) => `https://x.com/i/status/${2_125_492_216_470_593_000n + BigInt(n)}`;
const SHORT = (n: number) => `si68js${String(n).padStart(2, "0")}`;
const ENGLISH = "Post about the launch in your own words. ".repeat(20).trim();

function updateEvent(contract: string, platform: xdr.ScVal, escrow: xdr.ScVal): xdr.ContractEvent {
  const engagement = escrow.map()!.find((e) => e.key().sym().toString() === "engagement_id")!.val();
  const Body = xdr.ContractEventBody as never as { new (v: number, b: xdr.ContractEventV0): xdr.ContractEventBody };
  return new xdr.ContractEvent({
    ext: new xdr.ExtensionPoint(0),
    contractId: Address.fromString(contract).toBuffer() as never,
    type: xdr.ContractEventType.contract(),
    body: new Body(0, new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("tw_update")], data: xdr.ScVal.scvVec([platform, engagement, escrow]) })),
  });
}

/** What an append publishes and returns, in bytes, for the escrow as it is after it. */
function appendBytes(e: ExpectedEscrow): number {
  const v = escrowVal(e);
  return updateEvent(CONTRACT, new Address(e.roles.platform).toScVal(), v).toXDR().length + v.toXDR().length;
}

function escrowWith(title: string, brief: string, milestones: ExpectedMilestone[]): ExpectedEscrow {
  const ops = key();
  return {
    engagementId: SLUG,
    title,
    description: Array.from(brief).slice(0, 500).join(""),
    roles: { approver: ops, dispute_resolver: key(), platform: key(), release_signer: key(), service_provider: ops },
    platformFee: 0,
    receiverMemo: 0,
    trustline: CONTRACT,
    milestones,
  };
}

/** A campaign's escrow right after the append of its `n`th place, given one by one: the earlier ones are delivered and approved. */
function campaignAt(n: number, title: string, brief: string): ExpectedEscrow {
  const earlier = n - 1;
  return escrowWith(title, brief, [
    { description: `campaign close · ${SLUG}`, amount: 1n, receiver: key(), evidence: "", flags: {} },
    ...Array.from({ length: n }, (_, i): ExpectedMilestone => ({
      description: `${SHORT(i + 1)} #${i + 1} ${LINK(i + 1)}`,
      amount: 20_000_000n,
      receiver: key(),
      ...(i < earlier ? { status: "completed", evidence: LINK(i + 1), flags: { approved: true } } : { evidence: "", flags: {} }),
    })),
  ]);
}

/** FakeEscrow on a network that keeps its limit: an append that publishes and returns too much fails as a whole. */
class LimitedEscrow extends FakeEscrow {
  override async appendMilestones(...[id, wanted, roles, beforeSend, check]: Parameters<FakeEscrow["appendMilestones"]>) {
    const held = (await this.getEscrow(id)).milestones;
    const lines = [...held.map((m) => ({ description: m.description, status: m.status, evidence: m.evidence })), ...wanted.map((m) => ({ description: m.description, evidence: "" }))];
    const after = escrowWith("Launch week", ENGLISH, lines.map((l) => ({ ...l, amount: 20_000_000n, receiver: key(), flags: {} })));
    if (appendBytes(after) > NETWORK_LIMIT_BYTES) {
      throw new AppError("ESCROW", "the network rejected the transaction; nothing was changed", { path: "/helper/send-transaction", status: 400, body: "resource limit exceeded" });
    }
    return super.appendMilestones(id, wanted, roles, beforeSend, check);
  }
}

describe("every prize a funder may promise fits on the escrow", () => {
  it("the sizes here are the network's own: a recorded append hashes to its recorded result", () => {
    // Testnet transaction 180595bd…, three prize lines (README, "Real runs"), and its result as Horizon returns it.
    const tx = TransactionBuilder.fromXDR(recorded.append, Networks.TESTNET);
    expect(tx.hash().toString("hex")).toBe("180595bd4deed491e44867f06ece08d48a6170c56c9f19e48efe5d95c51416a9");
    const result = xdr.TransactionResult.fromXDR("AAAAAAAET6wAAAAAAAAAAQAAAAAAAAAYAAAAADSF+1akUS6HUsE0aJORI7IIfU3GW4piCuOwHcOtJLuFAAAAAA==", "base64");
    const call = (tx.operations[0] as Operation.InvokeHostFunction).func.invokeContract();
    const [platform, escrow] = call.args() as [xdr.ScVal, xdr.ScVal];
    const event = updateEvent(Address.fromScAddress(call.contractAddress()).toString(), platform, escrow);
    const published = hash(new xdr.InvokeHostFunctionSuccessPreImage({ returnValue: escrow, events: [event] }).toXDR());
    expect(published.toString("hex")).toBe(result.result().results()[0]!.tr().invokeHostFunctionResult().success().toString("hex"));
  });

  it.each([
    ["an English brief", "Launch week", ENGLISH],
    ["the longest text the form takes", "語".repeat(100), "😀".repeat(500)],
  ])("the append that fills the last place of a full campaign fits the network's limit: %s", (_, title, brief) => {
    let fits = 0;
    while (fits < 49 && appendBytes(campaignAt(fits + 1, title, brief)) <= NETWORK_LIMIT_BYTES) fits++;
    const full = appendBytes(campaignAt(MAX_PRIZES, title, brief));
    expect(MAX_PRIZES, `the network takes up to place ${fits}; the append up to place ${MAX_PRIZES} publishes and returns ${full} bytes`).toBeLessThanOrEqual(fits);
  });

  it("a funder who picks a winner for every place gets every one approved, in the page's own chunks", async () => {
    const { db: conn, close } = await makeTestDb();
    try {
      const FUNDER = "G_FUNDER";
      const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
      await conn.insert(campaigns).values({
        id: "cmp_1",
        slug: SLUG,
        title: "Launch week",
        brief: ENGLISH,
        rewardAmount: "2",
        prizes: Array<string>(MAX_PRIZES).fill("2"),
        budget: String(2 * MAX_PRIZES),
        deadlineAt: new Date(Date.now() + 86_400_000),
        funderPubkey: FUNDER,
        disputeResolverPubkey: "G_DR",
      });
      const escrow = new LimitedEscrow();
      const d = await prepareDeploy("cmp_1", actor, escrow, openGate(), conn);
      await confirmDeploy({ campaignId: "cmp_1", opId: d.opId, signedXdr: d.unsignedXdr }, actor, escrow, LIMITS, conn);
      const f = await prepareFund("cmp_1", actor, escrow, openGate(), conn);
      await confirmFund({ campaignId: "cmp_1", opId: f.opId, signedXdr: f.unsignedXdr }, actor, escrow, LIMITS, conn);
      for (let n = 1; n <= MAX_PRIZES; n++) {
        const id = `sub_${n}`;
        await conn.insert(submissions).values({ id, shortId: SHORT(n), campaignId: "cmp_1", contributorPubkey: `G_C${n}`, workUrl: LINK(n), status: "decided" });
        await conn
          .insert(decisions)
          .values({ id: `dec_${n}`, submissionId: id, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${SHORT(n)}` });
      }
      await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, "cmp_1"));

      const live: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });
      const answers: string[] = [];
      for (let from = 1; from <= MAX_PRIZES; from += MAX_PICKS_PER_APPROVE) {
        const to = Math.min(from + MAX_PICKS_PER_APPROVE - 1, MAX_PRIZES);
        const winners = Array.from({ length: to - from + 1 }, (_, i) => ({ submissionId: `sub_${from + i}`, place: from + i }));
        const answer = await approveWinners("cmp_1", winners, { pubkey: FUNDER }, escrow, conn, live).then(() => "approved", (e: Error) => e.message);
        answers.push(`places ${from} to ${to}: ${answer}`);
      }
      const approved = await conn.select().from(payouts).where(eq(payouts.status, "approved"));
      expect(approved.length, answers.join("; ")).toBe(MAX_PRIZES);
    } finally {
      await close();
    }
  }, 60_000);
});
