import { type Account, Address, nativeToScVal, Operation, StrKey, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { AppError } from "@/lib/errors";
import { txHashOf } from "@/lib/tx";
import { addAmounts, toStroops } from "./amount";
import { ESCROW_CODES } from "./codes";
import type { EscrowMilestone, OnChainEscrow } from "./port";
import { returnBlocker } from "./settled";
import { type EscrowCall, type EscrowCallRead, ESCROW_FUNCTIONS, guardEscrowXdr } from "./xdr-guard";

/**
 * Calling an escrow contract without Trustless Work, for the day its service
 * is down or gone: the steps that pay, settle and return money, built from
 * the contract's own argument order (`codes.ts`) and simulated by any Soroban
 * RPC. Used by `pnpm escrow:direct`. Nothing here holds a key: the result is
 * an unsigned transaction for the wallet the escrow names for that step.
 */

export type DirectStep =
  | { kind: "release"; index: number }
  | { kind: "dispute"; index: number }
  /** What the resolver gives to whom out of one disputed milestone. What is left of it stays in the escrow. */
  | { kind: "resolve"; index: number; distributions: Array<{ address: string; amount: string }> }
  /** Always the whole balance, always to the escrow's funder. */
  | { kind: "withdraw_remaining" };

const AMOUNT = /^\d{1,12}(\.\d{1,7})?$/;

/**
 * The step named on the command line: `release <n>`, `dispute <n>`,
 * `resolve <n> <G...>=<amount> [...]` or `withdraw`. Null for anything else.
 */
export function directStepOf(words: readonly string[]): DirectStep | null {
  const [kind, index, ...rest] = words;
  if (kind === "withdraw") return index === undefined ? { kind: "withdraw_remaining" } : null;
  if (index === undefined || !/^\d{1,2}$/.test(index)) return null;
  if ((kind === "release" || kind === "dispute") && rest.length === 0) return { kind, index: Number(index) };
  if (kind !== "resolve" || rest.length === 0) return null;
  const distributions = rest.map((part) => {
    const [to = "", amount = "", more] = part.split("=");
    return more === undefined && StrKey.isValidEd25519PublicKey(to) && AMOUNT.test(amount) ? { address: to, amount } : null;
  });
  return distributions.every((d) => d !== null) ? { kind, index: Number(index), distributions } : null;
}

export interface DirectCall {
  /** The wallet that has to sign, as the escrow names it. */
  source: string;
  call: EscrowCallRead;
}

const refuse = (message: string): never => {
  throw AppError.conflict(message);
};

/**
 * The contract call for `step`, and who signs it, from the escrow as the
 * ledger holds it. Refuses, in words, what the contract would refuse with a
 * number, and the one thing it would allow and must not happen: a return
 * that takes a disputed prize along.
 */
export function directCall(state: OnChainEscrow, step: DirectStep): DirectCall {
  if (step.kind === "withdraw_remaining") {
    const blocker = returnBlocker(state);
    if (blocker) refuse(blocker);
    const close = state.milestones[0];
    if (close && !close.disputed && !close.resolved && !close.released) refuse("the close milestone is not in dispute yet: the funder closes the campaign first (dispute 0)");
    if (toStroops(state.balance) === 0n) refuse("the escrow holds nothing");
    return { source: state.roles.disputeResolver, call: { kind: "withdraw_remaining", distributions: [{ address: state.roles.funder, amount: state.balance }] } };
  }

  const m: EscrowMilestone = state.milestones[step.index] ?? refuse(`the escrow has no milestone ${step.index}`);
  if (m.released) refuse(`milestone ${m.index} is already released`);
  if (m.resolved) refuse(`milestone ${m.index} is already settled by the dispute resolver`);
  switch (step.kind) {
    case "release":
      if (m.index === 0) refuse("milestone 0 is the campaign's close: it is disputed, never released");
      if (m.disputed) refuse(`milestone ${m.index} is in dispute: the dispute resolver settles it`);
      if (!m.approved) refuse(`milestone ${m.index} is not approved yet`);
      return { source: state.roles.releaseSigner ?? state.roles.funder, call: { kind: "release", index: m.index } };
    case "dispute":
      if (m.disputed) refuse(`milestone ${m.index} is already in dispute`);
      // The close milestone pays the funder, and a milestone's receiver may dispute it whoever signs the releases.
      return { source: m.index === 0 ? state.roles.funder : (state.roles.releaseSigner ?? state.roles.funder), call: { kind: "dispute", index: m.index } };
    case "resolve": {
      if (!m.disputed) refuse(`milestone ${m.index} is not in dispute`);
      if (new Set(step.distributions.map((d) => d.address)).size !== step.distributions.length) refuse("an address is named twice");
      if (step.distributions.length === 0 || step.distributions.some((d) => toStroops(d.amount) <= 0n)) refuse("every amount must be more than zero");
      const total = step.distributions.reduce((sum, d) => addAmounts(sum, d.amount), "0");
      if (toStroops(total) > toStroops(m.amount)) refuse(`${total} USDC is more than the ${m.amount} USDC of milestone ${m.index}`);
      return { source: state.roles.disputeResolver, call: { kind: "resolve", index: m.index, distributions: step.distributions } };
    }
  }
}

/** Who `to` is to the milestone a payment comes out of, null for neither: the contract pays whoever is named. */
export function payeeOf(state: OnChainEscrow, index: number, to: string): "funder" | "winner of this prize" | null {
  if (to === state.roles.funder) return "funder";
  return to === state.milestones[index]?.receiver ? "winner of this prize" : null;
}

const address = (a: string) => new Address(a).toScVal();

/** A map the ledger accepts: its keys in the order of their bytes, which is not the order of the addresses as text. */
function distributionMap(ds: ReadonlyArray<{ address: string; amount: string }>): xdr.ScVal {
  const entries = ds.map((d) => new xdr.ScMapEntry({ key: address(d.address), val: nativeToScVal(toStroops(d.amount), { type: "i128" }) }));
  return xdr.ScVal.scvMap(entries.sort((a, b) => Buffer.compare(a.key().toXDR(), b.key().toXDR())));
}

/** The arguments of `call` in the order escrow code `escrowCode` takes them. */
export function directArgs(call: EscrowCallRead, source: string, escrowCode: string): xdr.ScVal[] {
  const shape = ESCROW_CODES[escrowCode];
  if (!shape) throw new AppError("ESCROW", `unknown escrow code ${escrowCode}`);
  const fee = shape.feeAccount === null ? [] : [address(shape.feeAccount)];
  switch (call.kind) {
    case "release":
      return [address(source), ...fee, xdr.ScVal.scvU32(call.index)];
    case "dispute":
      return [xdr.ScVal.scvU32(call.index), address(source)];
    case "resolve":
      return [address(source), xdr.ScVal.scvU32(call.index), ...fee, distributionMap(call.distributions)];
    case "withdraw_remaining":
      return [address(source), ...fee, distributionMap(call.distributions)];
  }
}

/** The two calls used of a Soroban RPC (`rpc.Server`). */
export interface DirectRpc {
  getAccount(address: string): Promise<Account>;
  /** Simulates the transaction and returns it with the footprint, the authorization and the fee it needs; throws with the contract's error when it would fail. */
  prepareTransaction(tx: Transaction): Promise<Transaction>;
}

/** How long the signer has. Under the guard's `MAX_VALIDITY_SECONDS`. */
const VALID_FOR_S = 10 * 60;

/**
 * The unsigned transaction for `planned`. What the RPC hands back is checked
 * like a transaction Trustless Work built: this call and no other, from this
 * wallet, under the fee cap.
 */
export async function buildDirect(
  state: OnChainEscrow,
  { source, call }: DirectCall,
  o: { rpc: DirectRpc; passphrase: string; now?: Date },
): Promise<{ unsignedXdr: string; txHash: string }> {
  const now = o.now ?? new Date();
  const { contractId, wasmHash } = state;
  const draft = new TransactionBuilder(await o.rpc.getAccount(source), { fee: "100", networkPassphrase: o.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: contractId, function: ESCROW_FUNCTIONS[call.kind], args: directArgs(call, source, wasmHash) }))
    .setTimebounds(0, Math.floor(now.getTime() / 1000) + VALID_FOR_S)
    .build();
  const unsignedXdr = (await o.rpc.prepareTransaction(draft)).toXDR();
  guardEscrowXdr(unsignedXdr, o.passphrase, expected(call, source, contractId), wasmHash, { lines: state.milestones.length, now });
  return { unsignedXdr, txHash: txHashOf(unsignedXdr, o.passphrase) };
}

function expected(call: EscrowCallRead, source: string, contractId: string): EscrowCall {
  if (call.kind === "release" || call.kind === "dispute") return { ...call, source, contractId };
  return { ...call, source, contractId, distributions: call.distributions.map((d) => ({ address: d.address, amount: toStroops(d.amount) })) };
}
