import { Address, FeeBumpTransaction, nativeToScVal, scValToNative, type Transaction, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { fromStroops } from "./amount";
import { ESCROW_CODES, type EscrowCodeShape } from "./codes";

export { ESCROW_CODES, type EscrowCodeShape } from "./codes";

/**
 * Reads every transaction Trustless Work builds before a server key signs it
 * or a wallet is asked to. TW builds the XDR; nothing here trusts that it
 * built what was asked for. Each check that fails throws the same ESCROW
 * error and logs which check it was, never the XDR.
 *
 * Argument shapes depend on the escrow code, keyed by its wasm hash
 * (`ESCROW_CODES` in `codes.ts`, read from each code's own contract spec on
 * chain). The caller passes the code the escrow actually runs, read from its
 * contract instance (`chain-read.ts`); a deploy must install the pinned code.
 * Real envelopes TW built for this app pass under their own code: see the
 * fixtures `tests/unit/tw-testnet-envelopes.json` and `tw-mainnet-envelopes.json`.
 * `resolve_milestone_dispute` comes from the spec only, because the app has
 * never sent one.
 *
 * Amounts must be exact, or within TW's own float conversion of the decimal
 * the app sent (`twStroops`: one stroop either side, and only when
 * `n * 10^7` is not exact in floating point).
 *
 * A v1 envelope carries no network id. It is parsed, hashed and signed under
 * the configured passphrase, so a signature over it is valid only there.
 */

export const REFUSED_MESSAGE = "transaction built by the escrow service did not match the request. Nothing was signed or sent.";

/**
 * Ceiling on the fee of one provider-built transaction, server- or
 * wallet-signed, on an escrow with `lines` milestones: 2 XLM and 0.2 XLM for
 * each. It only stops an envelope built to drain the paying account through
 * its fee, so it stays well above what the network asks. The fee is mostly
 * rent for the escrow's ledger entry and grows with its milestones: a mainnet
 * deploy bid 0.35 XLM (bd_deploy 1481eec1…), an append of ten winners about
 * 1.5, and restoring an archived escrow of eight about 2.
 */
export function maxFeeStroops(lines: number): bigint {
  return 20_000_000n + 2_000_000n * BigInt(lines);
}

/**
 * Latest `maxTime` an envelope may carry, from now. Every envelope TW has
 * built for this app, on both networks, expires 78 to 98 seconds after it
 * landed (fixtures); an envelope without an expiry, or one that stays valid
 * for longer, could be held back and submitted after the request is stale.
 */
export const MAX_VALIDITY_SECONDS = 15 * 60;

/** The escrow contract function each kind of operation may call. */
export const ESCROW_FUNCTIONS = {
  deploy: "tw_new_multi_release_escrow",
  fund: "fund_escrow",
  append_milestones: "update_escrow",
  mark_delivered: "change_milestone_status",
  approve: "approve_milestone",
  release: "release_milestone_funds",
  dispute: "dispute_milestone",
  resolve: "resolve_milestone_dispute",
  withdraw_remaining: "withdraw_remaining_funds",
} as const;

/** What the deployer's `init_fn` must be: the escrow's own initialiser. */
const INIT_FN = "initialize_escrow";

/** Role names as the contract stores them. */
export interface ChainRoles {
  approver: string;
  service_provider: string;
  platform: string;
  release_signer: string;
  dispute_resolver: string;
}

type FlagName = "approved" | "disputed" | "released" | "resolved";

/**
 * An amount in stroops: exactly this value, or any one of these. A decimal
 * the app sends may come back as one of a few values (`twStroops`).
 */
export type Stroops = bigint | readonly bigint[];

function amountIs(got: bigint, want: Stroops): boolean {
  return typeof want === "bigint" ? got === want : want.includes(got);
}

export interface ExpectedMilestone {
  description: string;
  amount: Stroops;
  receiver: string;
  /** Unchecked when absent. */
  status?: string;
  /** Unchecked when absent. */
  evidence?: string;
  /** A flag left out must be false. */
  flags: { [K in FlagName]?: boolean | undefined };
}

export interface ExpectedEscrow {
  engagementId: string;
  title: string;
  description: string;
  roles: ChainRoles;
  platformFee: number;
  receiverMemo: number;
  /** The token contract (USDC's Stellar Asset Contract). */
  trustline: string;
  milestones: ExpectedMilestone[];
}

export interface Distribution {
  address: string;
  amount: Stroops;
}

/** The pinned factory a deploy must go through, and the escrow code it may install. */
export interface DeployerPin {
  contractId: string;
  wasmHash: string;
}

/** One request to Trustless Work, as the app meant it. `source` signs: the server key or the user's wallet. */
export type EscrowCall =
  | { kind: "deploy"; source: string; deployer: DeployerPin; escrow: ExpectedEscrow }
  | { kind: "fund"; source: string; contractId: string; amount: Stroops; token: string; roles: ChainRoles }
  | { kind: "append_milestones"; source: string; contractId: string; escrow: ExpectedEscrow }
  | { kind: "mark_delivered"; source: string; contractId: string; index: number; status: string; evidence: string }
  | { kind: "approve" | "release" | "dispute"; source: string; contractId: string; index: number }
  | { kind: "resolve"; source: string; contractId: string; index: number; distributions: Distribution[] }
  | { kind: "withdraw_remaining"; source: string; contractId: string; distributions: Distribution[] };

/** A failed check; turned into an ESCROW error at the boundary of `guardEscrowXdr`, with `explain` for the user when there is more to say. */
class Mismatch extends Error {
  constructor(
    what: string,
    readonly explain?: string,
  ) {
    super(what);
  }
}

function check(ok: boolean, what: string): asserts ok {
  if (!ok) throw new Mismatch(what);
}

/**
 * Parses `unsignedXdr` and checks it is exactly `call` for escrow code
 * `escrowCode` (a wasm hash in `ESCROW_CODES`): one contract call from
 * `call.source` on the expected contract, to the function of its kind, with
 * the arguments that carry money or identity equal to the request, under a
 * bounded fee and no condition but an expiry within `MAX_VALIDITY_SECONDS` of
 * `now`. A deploy must install that same code. Returns the parsed transaction
 * for a server key to sign; throws ESCROW otherwise.
 */
export function guardEscrowXdr(unsignedXdr: string, passphrase: string, call: EscrowCall, escrowCode: string, o: GuardOptions = {}): Transaction {
  try {
    return inspect(unsignedXdr, passphrase, call, escrowCode, o);
  } catch (e) {
    if (!(e instanceof Mismatch)) throw e;
    log.warn("escrow transaction refused", { op: call.kind, check: e.message });
    throw new AppError("ESCROW", e.explain ?? REFUSED_MESSAGE, { op: call.kind, check: e.message });
  }
}

export interface GuardOptions {
  /** How many milestones the escrow holds, for the fee cap. A deploy and an append carry the number themselves. Default 1. */
  lines?: number;
  now?: Date;
}

function inspect(unsignedXdr: string, passphrase: string, call: EscrowCall, escrowCode: string, { lines = 1, now = new Date() }: GuardOptions): Transaction {
  const shape = ESCROW_CODES[escrowCode];
  check(shape !== undefined, "unknown escrow code");
  check(call.kind !== "deploy" || call.deployer.wasmHash === escrowCode, "deploy of other escrow code");
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(unsignedXdr, passphrase);
  } catch {
    throw new Mismatch("unreadable envelope");
  }
  check(!(parsed instanceof FeeBumpTransaction), "fee-bump envelope");
  const tx = parsed;
  check(tx.source === call.source, "transaction source");
  const maxFee = maxFeeStroops(call.kind === "deploy" || call.kind === "append_milestones" ? call.escrow.milestones.length : lines);
  if (BigInt(tx.fee) > maxFee) {
    throw new Mismatch(
      "fee over the cap",
      `the network fee of this transaction would be up to ${fromStroops(BigInt(tx.fee))} XLM, more than the ${fromStroops(maxFee)} XLM this app accepts. Nothing was signed or sent.`,
    );
  }
  checkConditions(tx, now);
  check(tx.operations.length === 1, "operation count");
  const [op] = tx.operations;
  check(op !== undefined && op.type === "invokeHostFunction", "operation type");
  check(op.source === undefined || op.source === call.source, "operation source");
  check(op.func.switch().name === "hostFunctionTypeInvokeContract", "host function");
  const invoke = op.func.invokeContract();
  const target = call.kind === "deploy" ? call.deployer.contractId : call.contractId;
  check(scAddress(invoke.contractAddress()) === target, "contract");
  check(invoke.functionName().toString() === ESCROW_FUNCTIONS[call.kind], "function");
  const args = invoke.args();
  checkArgs(call, args, shape);
  checkAuth(call, op.auth ?? [], target, invoke);
  return tx;
}

/**
 * An expiry within `MAX_VALIDITY_SECONDS` and no other condition, as TW
 * builds them. A condition on the sequence number is the dangerous one: the
 * network then takes any higher number, and an envelope that carries the
 * highest there is leaves the signing account unable to send anything ever
 * again (CAP-21). Without one, only the account's next number is valid.
 */
function checkConditions(tx: Transaction, now: Date): void {
  const maxTime = BigInt(tx.timeBounds?.maxTime ?? "0");
  check(maxTime !== 0n && maxTime <= BigInt(Math.floor(now.getTime() / 1000) + MAX_VALIDITY_SECONDS), "expiry");
  check(BigInt(tx.timeBounds?.minTime ?? "0") === 0n, "start time");
  const none = (v: { toString(): string } | undefined) => v === undefined || v.toString() === "0";
  // A minimum number of 0 is a condition too, unlike an age or a gap of 0.
  check(tx.minAccountSequence === undefined && none(tx.minAccountSequenceAge) && none(tx.minAccountSequenceLedgerGap), "sequence condition");
  check(tx.ledgerBounds === undefined, "ledger bounds");
  check((tx.extraSigners ?? []).length === 0, "extra signers");
  check(tx.memo.type === "none", "memo");
}

/**
 * What a transaction did to an escrow whose money or close it touched, read
 * from the transaction. Amounts are decimal strings.
 */
export type EscrowCallRead =
  | { kind: "release"; index: number }
  | { kind: "dispute"; index: number }
  | { kind: "resolve"; index: number; distributions: Array<{ address: string; amount: string }> }
  | { kind: "withdraw_remaining"; distributions: Array<{ address: string; amount: string }> };

/**
 * The other direction: what the envelope of a transaction that is already on
 * chain asked of the escrow `contractId`, so that a step taken outside the app
 * can be recorded from the transaction and not from somebody's word. Null for
 * anything but one release, dispute, resolution or withdrawal on that escrow,
 * read by the argument shapes of the code it runs. Whether the transaction
 * succeeded is Horizon's to say, not the envelope's.
 */
export function readEscrowCall(envelopeXdr: string, passphrase: string, contractId: string, escrowCode: string): EscrowCallRead | null {
  const shape = ESCROW_CODES[escrowCode];
  if (!shape) return null;
  let parsed: Transaction | FeeBumpTransaction;
  try {
    parsed = TransactionBuilder.fromXDR(envelopeXdr, passphrase);
  } catch {
    return null;
  }
  try {
    const { operations } = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
    const [op] = operations;
    check(operations.length === 1 && op?.type === "invokeHostFunction", "operation");
    check(op.func.switch().name === "hostFunctionTypeInvokeContract", "host function");
    const invoke = op.func.invokeContract();
    check(scAddress(invoke.contractAddress()) === contractId, "contract");
    const args = invoke.args();
    const fee = shape.feeAccount === null ? 0 : 1;
    switch (invoke.functionName().toString()) {
      case ESCROW_FUNCTIONS.release:
        check(args.length === 2 + fee, "argument count");
        return { kind: "release", index: u32(args[1 + fee]) };
      case ESCROW_FUNCTIONS.dispute:
        check(args.length === 2, "argument count");
        return { kind: "dispute", index: u32(args[0]) };
      case ESCROW_FUNCTIONS.resolve:
        check(args.length === 3 + fee, "argument count");
        return { kind: "resolve", index: u32(args[1]), distributions: distributionsOf(args[2 + fee]) };
      case ESCROW_FUNCTIONS.withdraw_remaining:
        check(args.length === 2 + fee, "argument count");
        return { kind: "withdraw_remaining", distributions: distributionsOf(args[1 + fee]) };
      default:
        return null;
    }
  } catch (e) {
    if (e instanceof Mismatch) return null;
    throw e;
  }
}

function distributionsOf(v: xdr.ScVal | undefined): Array<{ address: string; amount: string }> {
  return map(v).map((e) => ({ address: address(e.key()), amount: fromStroops(i128(e.val())) }));
}

function checkArgs(call: EscrowCall, args: xdr.ScVal[], shape: EscrowCodeShape): void {
  const fee = shape.feeAccount === null ? 0 : 1;
  const feeAccount = (v: xdr.ScVal | undefined) => check(address(v) === shape.feeAccount, "fee account");
  switch (call.kind) {
    case "deploy": {
      check(args.length === 6, "argument count");
      check(address(args[0]) === call.source, "deployer signer");
      check(bytesHex(args[1]) === call.deployer.wasmHash, "escrow code");
      check(bytesHex(args[2]).length === 64, "salt");
      check(symbol(args[3]) === INIT_FN, "init function");
      const init = vec(args[4]);
      check(init.length === 1, "init arguments");
      checkEscrow(init[0], call.escrow);
      check(vec(args[5]).length === 0, "constructor arguments");
      return;
    }
    case "fund":
      check(args.length === 3, "argument count");
      check(address(args[0]) === call.source, "signer");
      checkFundedEscrow(args[1], call);
      check(amountIs(i128(args[2]), call.amount), "amount");
      return;
    case "append_milestones":
      check(args.length === 2, "argument count");
      check(address(args[0]) === call.source, "platform signer");
      checkEscrow(args[1], call.escrow);
      return;
    case "mark_delivered": {
      check(args.length === 2, "argument count");
      const updates = vec(args[0]);
      check(updates.length === 1, "milestone update count");
      const u = struct(updates[0], ["evidence", "index", "status"], "milestone update");
      check(u32(u["index"]) === call.index, "milestone index");
      check(string(u["status"]) === call.status, "milestone status");
      check(string(u["evidence"]) === call.evidence, "milestone evidence");
      check(address(args[1]) === call.source, "service provider");
      return;
    }
    case "approve":
    case "dispute":
      check(args.length === 2, "argument count");
      check(u32(args[0]) === call.index, "milestone index");
      check(address(args[1]) === call.source, "signer");
      return;
    case "release":
      // (release_signer, [trustless_work_address,] milestone_index)
      check(args.length === 2 + fee, "argument count");
      check(address(args[0]) === call.source, "release signer");
      if (fee) feeAccount(args[1]);
      check(u32(args[1 + fee]) === call.index, "milestone index");
      return;
    case "resolve":
      // (dispute_resolver, milestone_index, [trustless_work_address,] distributions)
      check(args.length === 3 + fee, "argument count");
      check(address(args[0]) === call.source, "dispute resolver");
      check(u32(args[1]) === call.index, "milestone index");
      if (fee) feeAccount(args[2]);
      checkDistributions(args[2 + fee], call.distributions);
      return;
    case "withdraw_remaining":
      // (dispute_resolver, [trustless_work_address,] distributions)
      check(args.length === 2 + fee, "argument count");
      check(address(args[0]) === call.source, "dispute resolver");
      if (fee) feeAccount(args[1]);
      checkDistributions(args[1 + fee], call.distributions);
      return;
  }
}

/**
 * The escrow a fund names as the one it expects. The contract refuses the
 * fund unless this equals what it holds, so it is not a second copy to trust;
 * its roles and token must still be the campaign's, so a wallet never signs a
 * fund that names someone else as release signer or resolver.
 */
function checkFundedEscrow(v: xdr.ScVal | undefined, call: Extract<EscrowCall, { kind: "fund" }>): void {
  const e = struct(v, ESCROW_KEYS, "expected escrow");
  checkRoles(e["roles"], call.roles);
  const trustline = struct(e["trustline"], ["address"], "trustline");
  check(address(trustline["address"]) === call.token, "trustline");
}

function checkRoles(v: xdr.ScVal | undefined, want: ChainRoles): void {
  const roles = struct(v, ["approver", "dispute_resolver", "platform", "release_signer", "service_provider"], "roles");
  for (const name of Object.keys(want) as Array<keyof ChainRoles>) {
    check(address(roles[name]) === want[name], `role ${name}`);
  }
}

const ESCROW_KEYS = ["description", "engagement_id", "milestones", "platform_fee", "receiver_memo", "roles", "title", "trustline"] as const;

function checkEscrow(v: xdr.ScVal | undefined, want: ExpectedEscrow): void {
  const e = struct(v, ESCROW_KEYS, "escrow");
  check(string(e["engagement_id"]) === want.engagementId, "engagement id");
  check(string(e["title"]) === want.title, "title");
  check(string(e["description"]) === want.description, "description");
  check(u32(e["platform_fee"]) === want.platformFee, "platform fee");
  check(u32(e["receiver_memo"]) === want.receiverMemo, "receiver memo");
  const trustline = struct(e["trustline"], ["address"], "trustline");
  check(address(trustline["address"]) === want.trustline, "trustline");
  checkRoles(e["roles"], want.roles);
  const milestones = vec(e["milestones"]);
  check(milestones.length === want.milestones.length, "milestone count");
  want.milestones.forEach((m, i) => checkMilestone(milestones[i], m, i));
}

function checkMilestone(v: xdr.ScVal | undefined, want: ExpectedMilestone, i: number): void {
  const m = struct(v, ["amount", "description", "evidence", "flags", "receiver", "status"], `milestone ${i}`);
  check(string(m["description"]) === want.description, `milestone ${i} description`);
  check(amountIs(i128(m["amount"]), want.amount), `milestone ${i} amount`);
  check(address(m["receiver"]) === want.receiver, `milestone ${i} receiver`);
  if (want.status !== undefined) check(string(m["status"]) === want.status, `milestone ${i} status`);
  if (want.evidence !== undefined) check(string(m["evidence"]) === want.evidence, `milestone ${i} evidence`);
  const flags = struct(m["flags"], ["approved", "disputed", "released", "resolved"], `milestone ${i} flags`);
  for (const name of ["approved", "disputed", "released", "resolved"] as const) {
    check(bool(flags[name]) === (want.flags[name] ?? false), `milestone ${i} flag ${name}`);
  }
}

function checkDistributions(v: xdr.ScVal | undefined, want: Distribution[]): void {
  check(v?.switch().name === "scvMap", "distributions");
  const entries = v.map() ?? [];
  check(entries.length === want.length, "distribution count");
  const got = new Map(entries.map((e) => [address(e.key()), i128(e.val())]));
  check(got.size === want.length, "distribution count");
  for (const d of want) {
    const amount = got.get(d.address);
    check(amount !== undefined && amountIs(amount, d.amount), "distribution");
  }
}

/**
 * Every authorization the envelope asks its source to give covers this call
 * and nothing else. A fund also authorizes the one token transfer it makes:
 * the fund's own amount (checked by `checkArgs`) from the funder into this
 * escrow.
 */
function checkAuth(call: EscrowCall, auth: xdr.SorobanAuthorizationEntry[], target: string, invoke: xdr.InvokeContractArgs): void {
  const wantArgs = invoke.args().map((a) => a.toXDR("base64"));
  for (const entry of auth) {
    check(entry.credentials().switch().name === "sorobanCredentialsSourceAccount", "authorization credentials");
    const root = entry.rootInvocation();
    check(sameCall(root, target, ESCROW_FUNCTIONS[call.kind], wantArgs), "authorized call");
    const subs = root.subInvocations();
    if (call.kind === "fund") {
      check(subs.length === 1, "authorized token transfer");
      const [transfer] = subs;
      check(transfer !== undefined && transfer.subInvocations().length === 0, "authorized token transfer");
      const args = [new Address(call.source).toScVal(), new Address(call.contractId).toScVal(), nativeToScVal(i128(invoke.args()[2]), { type: "i128" })];
      check(sameCall(transfer, call.token, "transfer", args.map((a) => a.toXDR("base64"))), "authorized token transfer");
    } else {
      check(subs.length === 0, "authorized sub-invocations");
    }
  }
}

function sameCall(inv: xdr.SorobanAuthorizedInvocation, contract: string, fn: string, args: string[]): boolean {
  const f = inv.function();
  if (f.switch().name !== "sorobanAuthorizedFunctionTypeContractFn") return false;
  const c = f.contractFn();
  const got = c.args().map((a) => a.toXDR("base64"));
  return scAddress(c.contractAddress()) === contract && c.functionName().toString() === fn && got.length === args.length && got.every((a, i) => a === args[i]);
}

// ---- ScVal readers: each one refuses any other type -------------------------

function scAddress(a: xdr.ScAddress): string {
  try {
    return Address.fromScAddress(a).toString();
  } catch {
    throw new Mismatch("address");
  }
}

function address(v: xdr.ScVal | undefined): string {
  check(v?.switch().name === "scvAddress", "address");
  return scAddress(v.address());
}

function u32(v: xdr.ScVal | undefined): number {
  check(v?.switch().name === "scvU32", "u32");
  return v.u32();
}

function i128(v: xdr.ScVal | undefined): bigint {
  check(v?.switch().name === "scvI128", "i128");
  return scValToNative(v) as bigint;
}

function bool(v: xdr.ScVal | undefined): boolean {
  check(v?.switch().name === "scvBool", "bool");
  return v.b();
}

function symbol(v: xdr.ScVal | undefined): string {
  check(v?.switch().name === "scvSymbol", "symbol");
  return v.sym().toString();
}

function string(v: xdr.ScVal | undefined): string {
  check(v?.switch().name === "scvString", "string");
  return v.str().toString();
}

function bytesHex(v: xdr.ScVal | undefined): string {
  check(v?.switch().name === "scvBytes", "bytes");
  return v.bytes().toString("hex");
}

function vec(v: xdr.ScVal | undefined): xdr.ScVal[] {
  check(v?.switch().name === "scvVec", "vector");
  return v.vec() ?? [];
}

function map(v: xdr.ScVal | undefined): xdr.ScMapEntry[] {
  check(v?.switch().name === "scvMap", "map");
  return v.map() ?? [];
}

/** A contract struct: a map with exactly these symbol keys, no more and no fewer. */
function struct(v: xdr.ScVal | undefined, keys: readonly string[], what: string): Record<string, xdr.ScVal> {
  const entries = map(v);
  const out: Record<string, xdr.ScVal> = {};
  for (const e of entries) out[symbol(e.key())] = e.val();
  const got = Object.keys(out).sort();
  check(got.length === entries.length && got.length === keys.length && [...keys].sort().every((k, i) => got[i] === k), `${what} fields`);
  return out;
}
