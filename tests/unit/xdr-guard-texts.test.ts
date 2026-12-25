import { Address, Asset, Keypair, nativeToScVal, Networks, StrKey, TransactionBuilder, type Transaction, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { type EscrowCall, type ExpectedEscrow, guardEscrowXdr, readEscrowCall } from "@/escrow/xdr-guard";
import { envelopeFor, invocation, sourceAuth, TESTNET_CODE } from "./tw-envelopes";

/**
 * What the guard holds an escrow transaction to besides its amounts and
 * addresses: the texts of an escrow, its receiver memo, one update for a
 * delivery and one transfer for a fund. And a fee-bump transaction read back.
 *
 * The text of a payout line is what ties a prize to its submission: a line
 * whose text the provider changed is money no submission can be found for.
 */
const key = () => Keypair.random().publicKey();
const funder = key();
const admin = key();
const ops = key();
const ESCROW = StrKey.encodeContract(Buffer.alloc(32, 1));
const USDC = new Asset("USDC", key()).contractId(Networks.TESTNET);

const close = { description: "campaign close · camp-1", amount: 1n, receiver: funder, evidence: "", flags: {} };
const deployed: ExpectedEscrow = {
  engagementId: "camp-1",
  title: "Launch week",
  description: "Post about the launch.",
  roles: { approver: ops, service_provider: ops, platform: admin, release_signer: funder, dispute_resolver: key() },
  platformFee: 0,
  receiverMemo: 0,
  trustline: USDC,
  milestones: [close],
};
const appended: ExpectedEscrow = {
  ...deployed,
  milestones: [{ ...close, status: "pending" }, { description: "short001 #1 https://x.com/i/status/1", amount: 20_000_000n, receiver: key(), evidence: "", flags: {} }],
};
const calls = {
  deploy: { kind: "deploy", source: funder, deployer: { contractId: StrKey.encodeContract(Buffer.alloc(32, 3)), wasmHash: TESTNET_CODE }, escrow: deployed },
  append: { kind: "append_milestones", source: admin, contractId: ESCROW, escrow: appended },
} satisfies Record<string, EscrowCall>;

/** The check that stopped the envelope, or "passed". */
function verdict(envelope: string, call: EscrowCall): string {
  try {
    guardEscrowXdr(envelope, Networks.TESTNET, call, TESTNET_CODE);
    return "passed";
  } catch (e) {
    return String((e as { details?: { check?: string } }).details?.check);
  }
}

describe("the texts and counts of an escrow transaction", () => {
  it.each(["deploy", "append"] as const)("%s: a changed text or memo of the escrow is refused by its own check", (name) => {
    const call = calls[name];
    const built = (change: Partial<ExpectedEscrow>) => envelopeFor({ ...call, escrow: { ...call.escrow, ...change } } as EscrowCall);
    expect(verdict(built({}), call)).toBe("passed");
    expect(verdict(built({ engagementId: "camp-2" }), call)).toBe("engagement id");
    expect(verdict(built({ title: "Launch weak" }), call)).toBe("title");
    expect(verdict(built({ description: "Post about something else." }), call)).toBe("description");
    expect(verdict(built({ receiverMemo: 7 }), call)).toBe("receiver memo");
  });

  it("append: a payout line that names another submission is refused, and so is a held line with another status", () => {
    const [held, line] = appended.milestones as [ExpectedEscrow["milestones"][number], ExpectedEscrow["milestones"][number]];
    const built = (milestones: ExpectedEscrow["milestones"]) => envelopeFor({ ...calls.append, escrow: { ...appended, milestones } });
    expect(verdict(built([held, { ...line, description: line.description.replace("short001", "short002") }]), calls.append)).toBe("milestone 1 description");
    expect(verdict(built([{ ...held, status: "completed" }, line]), calls.append)).toBe("milestone 0 status");
  });

  it("mark delivered: a second update in the same call is refused", () => {
    const call: EscrowCall = { kind: "mark_delivered", source: ops, contractId: ESCROW, index: 1, status: "completed", evidence: "https://x.com/i/status/1" };
    const twice = envelopeFor(call, { args: ([updates, signer]) => [xdr.ScVal.scvVec([...updates!.vec()!, ...updates!.vec()!]), signer!] });
    expect(verdict(twice, call)).toBe("milestone update count");
  });

  it("fund: a second token transfer beside the fund's own is not authorized", () => {
    const call: EscrowCall = { kind: "fund", source: funder, contractId: ESCROW, amount: 70_000_000n, token: USDC, roles: deployed.roles };
    const pay = (to: string, amount: bigint) => invocation(USDC, "transfer", [new Address(funder).toScVal(), new Address(to).toScVal(), nativeToScVal(amount, { type: "i128" })]);
    const built = (subs: ReturnType<typeof invocation>[]) => envelopeFor(call, { auth: (_c, args) => [sourceAuth(invocation(ESCROW, "fund_escrow", args, subs))] }, USDC);
    expect(verdict(built([pay(ESCROW, 70_000_000n)]), call)).toBe("passed");
    expect(verdict(built([pay(ESCROW, 70_000_000n), pay(key(), 500_000_000n)]), call)).toBe("authorized token transfer");
  });

  it("a release sent inside a fee-bump transaction is read like any other", () => {
    const signer = Keypair.random();
    const inner = TransactionBuilder.fromXDR(envelopeFor({ kind: "release", source: signer.publicKey(), contractId: ESCROW, index: 3 }), Networks.TESTNET) as Transaction;
    inner.sign(signer);
    const bump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), String(Number(inner.fee) * 2), inner, Networks.TESTNET).toXDR();
    expect(readEscrowCall(bump, Networks.TESTNET, ESCROW, TESTNET_CODE)).toEqual({ kind: "release", index: 3 });
  });
});
