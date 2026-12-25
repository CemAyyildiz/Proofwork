import { Account, Keypair, Networks, SorobanDataBuilder, StrKey, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { buildDirect, directArgs, directCall, directStepOf, type DirectRpc, type DirectStep } from "@/escrow/direct";
import type { EscrowMilestone, OnChainEscrow } from "@/escrow/port";
import { type EscrowCall, readEscrowCall, REFUSED_MESSAGE } from "@/escrow/xdr-guard";
import { argsFor, envelopeFor, MAINNET_CODE, TESTNET_CODE } from "./tw-envelopes";
import mainnet from "./tw-mainnet-envelopes.json";
import testnet from "./tw-testnet-envelopes.json";

/**
 * Calling the escrow without Trustless Work: the arguments must be the ones
 * its own transactions carried, and a step the contract would refuse is
 * refused here with a reason.
 */

const key = () => Keypair.random().publicKey();
const FUNDER = key();
const RESOLVER = key();
const WINNER = key();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));

const milestone = (index: number, amount: string, receiver: string, flags: Partial<EscrowMilestone> = {}): EscrowMilestone => ({
  index, description: `m${index}`, amount, receiver, status: "pending", evidence: "", approved: false, released: false, disputed: false, resolved: false, ...flags,
});
const escrow = (milestones: EscrowMilestone[], change: Partial<OnChainEscrow> = {}): OnChainEscrow => ({
  contractId: CONTRACT, wasmHash: TESTNET_CODE, engagementId: "c", title: "t", description: "d", platformFee: 0, receiverMemo: 0, token: CONTRACT, balance: "20",
  roles: { funder: FUNDER, releaseSigner: FUNDER, approver: key(), platformAdmin: key(), platformOps: key(), disputeResolver: RESOLVER },
  milestones, ...change,
});
const close = milestone(0, "0.0000001", FUNDER);
const approved = milestone(1, "10", WINNER, { approved: true });

const argsIn = (envelope: string, passphrase: string) => {
  const [op] = (TransactionBuilder.fromXDR(envelope, passphrase) as Transaction).operations;
  if (op?.type !== "invokeHostFunction") throw new Error("not a contract call");
  return op.func.invokeContract().args().map((a) => a.toXDR("base64"));
};
const base64 = (args: xdr.ScVal[]) => args.map((a) => a.toXDR("base64"));

describe("directArgs", () => {
  it.each([
    ["mainnet", mainnet.bd_release, Networks.PUBLIC, MAINNET_CODE],
    ["mainnet", mainnet.bd_dispute, Networks.PUBLIC, MAINNET_CODE],
    ["mainnet", mainnet.bd_withdraw, Networks.PUBLIC, MAINNET_CODE],
    ["testnet", testnet.release, Networks.TESTNET, TESTNET_CODE],
    ["testnet", testnet.dispute, Networks.TESTNET, TESTNET_CODE],
    ["testnet", testnet.withdraw, Networks.TESTNET, TESTNET_CODE],
  ])("writes what Trustless Work wrote on %s", (_network, envelope, passphrase, code) => {
    const tx = TransactionBuilder.fromXDR(envelope, passphrase) as Transaction;
    const [op] = tx.operations;
    if (op?.type !== "invokeHostFunction") throw new Error("not a contract call");
    const contractId = StrKey.encodeContract(op.func.invokeContract().contractAddress().contractId() as unknown as Buffer);
    const read = readEscrowCall(envelope, passphrase, contractId, code);
    if (!read) throw new Error("unreadable");
    expect(base64(directArgs(read, tx.source, code))).toEqual(argsIn(envelope, passphrase));
  });

  it("writes a resolution as the contract's own spec has it, with the addresses in the ledger's order", () => {
    // Base32 puts letters before digits and ASCII the other way round, so sorting the strings is not sorting the keys.
    const bytes = (n: number) => StrKey.encodeEd25519PublicKey(Buffer.concat([Buffer.from([n]), Buffer.alloc(31)]));
    const low = bytes(0x00);
    const high = bytes(0xff);
    for (const code of [TESTNET_CODE, MAINNET_CODE]) {
      const read = { kind: "resolve" as const, index: 3, distributions: [{ address: high, amount: "1.5" }, { address: low, amount: "2" }] };
      const args = directArgs(read, RESOLVER, code);
      const sorted: EscrowCall = { kind: "resolve", source: RESOLVER, contractId: CONTRACT, index: 3, distributions: [{ address: low, amount: 20_000_000n }, { address: high, amount: 15_000_000n }] };
      expect(base64(args)).toEqual(base64(argsFor(sorted, code)));
    }
    expect(() => directArgs({ kind: "dispute", index: 0 }, FUNDER, "00".repeat(32))).toThrow(/unknown escrow code/);
  });
});

describe("directStepOf", () => {
  it("reads the four steps, and nothing that is not exactly one of them", () => {
    expect(directStepOf(["release", "3"])).toEqual({ kind: "release", index: 3 });
    expect(directStepOf(["dispute", "0"])).toEqual({ kind: "dispute", index: 0 });
    expect(directStepOf(["withdraw"])).toEqual({ kind: "withdraw_remaining" });
    expect(directStepOf(["resolve", "1", `${WINNER}=7.5`, `${FUNDER}=2.5`])).toEqual({
      kind: "resolve",
      index: 1,
      distributions: [{ address: WINNER, amount: "7.5" }, { address: FUNDER, amount: "2.5" }],
    });
    const wrong = [[], ["release"], ["release", "-1"], ["release", "1", "2"], ["withdraw", FUNDER], ["resolve", "1"], ["resolve", "1", WINNER], ["resolve", "1", `${WINNER}=1e3`], ["resolve", "1", "G=1"], ["resolve", "1", `${WINNER}=1=2`], ["approve", "1"]];
    for (const words of wrong) expect(directStepOf(words), words.join(" ")).toBeNull();
  });
});

describe("directCall", () => {
  const plan = (state: OnChainEscrow, step: DirectStep) => directCall(state, step);

  it("names who signs each step from the escrow itself", () => {
    expect(plan(escrow([close, approved]), { kind: "release", index: 1 })).toEqual({ source: FUNDER, call: { kind: "release", index: 1 } });
    expect(plan(escrow([close, approved]), { kind: "dispute", index: 0 })).toEqual({ source: FUNDER, call: { kind: "dispute", index: 0 } });
    const disputed = { ...approved, disputed: true };
    const split = [{ address: WINNER, amount: "7" }, { address: FUNDER, amount: "3" }];
    expect(plan(escrow([close, disputed]), { kind: "resolve", index: 1, distributions: split })).toEqual({ source: RESOLVER, call: { kind: "resolve", index: 1, distributions: split } });
  });

  it("returns the whole balance to the funder and to nobody else", () => {
    const state = escrow([{ ...close, disputed: true }, { ...approved, released: true }], { balance: "12.5" });
    expect(plan(state, { kind: "withdraw_remaining" })).toEqual({ source: RESOLVER, call: { kind: "withdraw_remaining", distributions: [{ address: FUNDER, amount: "12.5" }] } });
  });

  it.each<[string, OnChainEscrow, DirectStep, RegExp]>([
    ["a milestone that is not there", escrow([close]), { kind: "release", index: 4 }, /no milestone 4/],
    ["the close milestone's release", escrow([close]), { kind: "release", index: 0 }, /milestone 0 is the campaign's close/],
    ["a release before its approval", escrow([close, milestone(1, "10", WINNER)]), { kind: "release", index: 1 }, /not approved/],
    ["a second release", escrow([close, { ...approved, released: true }]), { kind: "release", index: 1 }, /already released/],
    ["a release in dispute", escrow([close, { ...approved, disputed: true }]), { kind: "release", index: 1 }, /in dispute/],
    ["a dispute of a settled milestone", escrow([close, { ...approved, resolved: true }]), { kind: "dispute", index: 1 }, /already settled/],
    ["a second dispute", escrow([{ ...close, disputed: true }]), { kind: "dispute", index: 0 }, /already in dispute/],
    ["a resolution without a dispute", escrow([close, approved]), { kind: "resolve", index: 1, distributions: [{ address: WINNER, amount: "10" }] }, /not in dispute/],
    ["a resolution over the milestone", escrow([close, { ...approved, disputed: true }]), { kind: "resolve", index: 1, distributions: [{ address: WINNER, amount: "10.0000001" }] }, /more than the 10 USDC/],
    ["a resolution of nothing", escrow([close, { ...approved, disputed: true }]), { kind: "resolve", index: 1, distributions: [{ address: WINNER, amount: "0" }] }, /more than zero/],
    ["one address twice", escrow([close, { ...approved, disputed: true }]), { kind: "resolve", index: 1, distributions: [{ address: WINNER, amount: "1" }, { address: WINNER, amount: "2" }] }, /named twice/],
    ["a return while a prize is open", escrow([{ ...close, disputed: true }, approved]), { kind: "withdraw_remaining" }, /milestones still open: 1/],
    ["a return while a prize is in dispute", escrow([{ ...close, disputed: true }, { ...approved, disputed: true }]), { kind: "withdraw_remaining" }, /milestones in dispute: 1/],
    ["a return before the close", escrow([close, { ...approved, released: true }]), { kind: "withdraw_remaining" }, /close milestone is not in dispute/],
    ["a return of an empty escrow", escrow([{ ...close, disputed: true }], { balance: "0" }), { kind: "withdraw_remaining" }, /holds nothing/],
  ])("refuses %s", (_name, state, step, message) => {
    expect(() => plan(state, step)).toThrow(expect.objectContaining({ code: "CONFLICT", message: expect.stringMatching(message) }));
  });
});

describe("buildDirect", () => {
  const state = escrow([close, approved]);
  const planned = directCall(state, { kind: "release", index: 1 });

  /** An RPC that prepares the call as a simulation does: the authorization, the footprint and the resource fee. */
  const rpc = (change: { fee?: string; contract?: string } = {}): DirectRpc => ({
    getAccount: async (address) => new Account(address, "41"),
    prepareTransaction: async (tx) => {
      const auth = (TransactionBuilder.fromXDR(envelopeFor({ kind: "release", source: FUNDER, contractId: CONTRACT, index: 1 }, change.contract ? { contract: change.contract } : {}), Networks.TESTNET) as Transaction).operations[0];
      if (auth?.type !== "invokeHostFunction") throw new Error("not a contract call");
      const b = new TransactionBuilder(new Account(tx.source, (BigInt(tx.sequence) - 1n).toString()), { fee: change.fee ?? "90000", networkPassphrase: Networks.TESTNET })
        .addOperation(xdrOperation(auth))
        .setSorobanData(new SorobanDataBuilder().build())
        .setTimebounds(0, Number(tx.timeBounds?.maxTime ?? 0));
      return b.build();
    },
  });

  it("gives an unsigned transaction for the signer's next sequence number, valid for ten minutes", async () => {
    const now = new Date("2026-12-24T12:00:00Z");
    const built = await buildDirect(state, planned, { rpc: rpc(), passphrase: Networks.TESTNET, now });
    const tx = TransactionBuilder.fromXDR(built.unsignedXdr, Networks.TESTNET) as Transaction;
    expect(tx.signatures).toEqual([]);
    expect(tx).toMatchObject({ source: FUNDER, sequence: "42" });
    expect(tx.timeBounds).toEqual({ minTime: "0", maxTime: String(now.getTime() / 1000 + 600) });
    expect(built.txHash).toBe(tx.hash().toString("hex"));
    expect(readEscrowCall(built.unsignedXdr, Networks.TESTNET, CONTRACT, TESTNET_CODE)).toEqual({ kind: "release", index: 1 });
  });

  it("refuses what an RPC hands back for another contract, or at a fee over the cap", async () => {
    const refused = expect.objectContaining({ code: "ESCROW", message: REFUSED_MESSAGE });
    await expect(buildDirect(state, planned, { rpc: rpc({ contract: StrKey.encodeContract(Buffer.alloc(32, 9)) }), passphrase: Networks.TESTNET })).rejects.toEqual(refused);
    await expect(buildDirect(state, planned, { rpc: rpc({ fee: "900000000" }), passphrase: Networks.TESTNET })).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/network fee/) });
  });
});

/** The parsed operation as an XDR one, to put it into another transaction. */
function xdrOperation(op: Extract<Transaction["operations"][number], { type: "invokeHostFunction" }>): xdr.Operation {
  return new xdr.Operation({
    sourceAccount: null,
    body: xdr.OperationBody.invokeHostFunction(new xdr.InvokeHostFunctionOp({ hostFunction: op.func, auth: op.auth ?? [] })),
  });
}
