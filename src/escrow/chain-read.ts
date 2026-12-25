import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { AppError } from "@/lib/errors";
import { fromStroops } from "./amount";
import type { EscrowMilestone, OnChainEscrow } from "./port";

/**
 * Reads an escrow from the ledger through Soroban RPC, not from Trustless
 * Work: the checks that decide what a key signs or what the app records as
 * paid must not rest on the provider whose transactions they check.
 *
 * Where the state lives, read from the real escrows with `getLedgerEntries`
 * on 2026-12-10 (fixture `tests/unit/chain-escrow-entries.json`):
 *   - the escrow struct is the persistent contract-data entry keyed
 *     `DataKey::Escrow`, i.e. `vec[sym "Escrow"]`, in both the testnet code
 *     (5618…) and the mainnet code (2ddb…); its fields are those of the
 *     contract spec (`codes.ts`);
 *   - the code an escrow runs is its contract instance's executable wasm hash;
 *   - its USDC is the Stellar Asset Contract's persistent balance entry keyed
 *     `vec[sym "Balance", address]`, a map {amount, authorized, clawback}.
 *     No entry means the escrow never held the token: balance zero.
 */

export type EscrowChainReader = (contractId: string) => Promise<OnChainEscrow>;

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 10_000;

/** The three ledger keys one escrow read asks for, in this order: instance, escrow, token balance. */
export function escrowLedgerKeys(contractId: string, token: string): [xdr.LedgerKey, xdr.LedgerKey, xdr.LedgerKey] {
  const data = (contract: string, key: xdr.ScVal) =>
    xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract: new Address(contract).toScAddress(), key, durability: xdr.ContractDataDurability.persistent() }));
  return [
    data(contractId, xdr.ScVal.scvLedgerKeyContractInstance()),
    data(contractId, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Escrow")])),
    data(token, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(contractId).toScVal()])),
  ];
}

/** One entry of a `getLedgerEntries` result: its key and its LedgerEntryData, both base64 XDR. */
export interface RpcEntry {
  key: string;
  xdr: string;
}

/**
 * The escrow `contractId` as the ledger holds it, from the entries an RPC
 * returned for `escrowLedgerKeys(contractId, token)`. `balance` is its
 * balance of `token` (the configured USDC). Throws ESCROW on anything it
 * cannot read as the escrow struct.
 */
export function decodeEscrowEntries(contractId: string, token: string, entries: readonly RpcEntry[]): OnChainEscrow {
  const [instanceKey, escrowKey, balanceKey] = escrowLedgerKeys(contractId, token).map((k) => k.toXDR("base64"));
  const byKey = new Map(entries.map((e) => [e.key, e.xdr]));
  const value = (key: string | undefined, what: string): xdr.ScVal | undefined => {
    const raw = key === undefined ? undefined : byKey.get(key);
    if (raw === undefined) return undefined;
    try {
      return xdr.LedgerEntryData.fromXDR(raw, "base64").contractData().val();
    } catch {
      throw unreadable(contractId, what);
    }
  };

  const instance = value(instanceKey, "instance");
  if (!instance) throw new AppError("ESCROW", "escrow contract not found on chain", { contractId });
  const executable = read(contractId, "instance", () => instance.instance().executable());
  if (executable.switch().name !== "contractExecutableWasm") throw unreadable(contractId, "executable");
  const wasmHash = executable.wasmHash().toString("hex");

  const stored = value(escrowKey, "escrow");
  if (!stored) throw new AppError("ESCROW", "escrow state not found on chain", { contractId });
  const r = new Reader(contractId);
  const e = r.struct(stored, ["description", "engagement_id", "milestones", "platform_fee", "receiver_memo", "roles", "title", "trustline"], "escrow");
  const roles = r.struct(e["roles"], ["approver", "dispute_resolver", "platform", "release_signer", "service_provider"], "roles");
  const milestones: EscrowMilestone[] = r.vec(e["milestones"], "milestones").map((v, index) => {
    const m = r.struct(v, ["amount", "description", "evidence", "flags", "receiver", "status"], "milestone");
    const flags = r.struct(m["flags"], ["approved", "disputed", "released", "resolved"], "flags");
    return {
      index,
      description: r.string(m["description"], "milestone description"),
      amount: fromStroops(r.i128(m["amount"], "milestone amount")),
      receiver: r.address(m["receiver"], "milestone receiver"),
      status: r.string(m["status"], "milestone status"),
      evidence: r.string(m["evidence"], "milestone evidence"),
      approved: r.bool(flags["approved"], "approved"),
      released: r.bool(flags["released"], "released"),
      disputed: r.bool(flags["disputed"], "disputed"),
      resolved: r.bool(flags["resolved"], "resolved"),
    };
  });
  const releaseSigner = r.address(roles["release_signer"], "release signer");

  const held = value(balanceKey, "balance");
  const balance = held === undefined ? 0n : r.i128(r.map(held, "balance")["amount"], "balance amount");

  return {
    contractId,
    wasmHash,
    engagementId: r.string(e["engagement_id"], "engagement id"),
    title: r.string(e["title"], "title"),
    description: r.string(e["description"], "description"),
    platformFee: r.u32(e["platform_fee"], "platform fee"),
    receiverMemo: r.u32(e["receiver_memo"], "receiver memo"),
    token: r.address(r.struct(e["trustline"], ["address"], "trustline")["address"], "trustline"),
    balance: fromStroops(balance),
    roles: {
      // The funder is the close milestone's receiver (AD-2), as `toState` reads it from TW.
      funder: milestones[0]?.receiver ?? releaseSigner,
      releaseSigner,
      approver: r.address(roles["approver"], "approver"),
      platformAdmin: r.address(roles["platform"], "platform"),
      platformOps: r.address(roles["service_provider"], "service provider"),
      disputeResolver: r.address(roles["dispute_resolver"], "dispute resolver"),
    },
    milestones,
  };
}

/**
 * Reads escrows over Soroban RPC at `rpcUrl`, with their balance of `token`.
 * A request that got no answer, a 429 or a 5xx is sent one more time.
 */
export function sorobanEscrowReader(rpcUrl: string, token: string, fetchImpl: FetchLike = fetch, retryMs = 500): EscrowChainReader {
  const ask = async (contractId: string, body: string): Promise<Response> => {
    try {
      return await fetchImpl(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (cause) {
      throw new AppError("ESCROW", "could not reach Soroban RPC to read the escrow", { contractId, cause: String(cause) });
    }
  };
  return async (contractId) => {
    const keys = escrowLedgerKeys(contractId, token).map((k) => k.toXDR("base64"));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getLedgerEntries", params: { keys } });
    let res = await ask(contractId, body).catch(() => null);
    if (!res || res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, retryMs));
      res = await ask(contractId, body);
    }
    if (!res.ok) throw new AppError("ESCROW", `Soroban RPC answered ${res.status} reading the escrow`, { contractId });
    const reply = (await res.json().catch(() => null)) as { result?: { entries?: unknown } } | null;
    const entries = reply?.result?.entries;
    if (!Array.isArray(entries) || !entries.every(isRpcEntry)) throw new AppError("ESCROW", "Soroban RPC returned no readable ledger entries", { contractId });
    return decodeEscrowEntries(contractId, token, entries);
  };
}

function isRpcEntry(v: unknown): v is RpcEntry {
  return typeof v === "object" && v !== null && typeof (v as RpcEntry).key === "string" && typeof (v as RpcEntry).xdr === "string";
}

function unreadable(contractId: string, what: string): AppError {
  return new AppError("ESCROW", `escrow on chain is not readable as the escrow contract stores it (${what})`, { contractId, field: what });
}

function read<T>(contractId: string, what: string, f: () => T): T {
  try {
    return f();
  } catch {
    throw unreadable(contractId, what);
  }
}

/** ScVal readers that refuse any other type, naming the field. */
class Reader {
  constructor(private readonly contractId: string) {}

  private is(v: xdr.ScVal | undefined, type: string, what: string): asserts v is xdr.ScVal {
    if (v?.switch().name !== type) throw unreadable(this.contractId, what);
  }

  map(v: xdr.ScVal | undefined, what: string): Record<string, xdr.ScVal> {
    this.is(v, "scvMap", what);
    const out: Record<string, xdr.ScVal> = {};
    for (const e of v.map() ?? []) {
      this.is(e.key(), "scvSymbol", what);
      out[e.key().sym().toString()] = e.val();
    }
    return out;
  }

  /** A contract struct: exactly these fields. */
  struct(v: xdr.ScVal | undefined, keys: readonly string[], what: string): Record<string, xdr.ScVal> {
    const out = this.map(v, what);
    const got = Object.keys(out).sort();
    if (got.length !== keys.length || [...keys].sort().some((k, i) => got[i] !== k)) throw unreadable(this.contractId, `${what} fields`);
    return out;
  }

  vec(v: xdr.ScVal | undefined, what: string): xdr.ScVal[] {
    this.is(v, "scvVec", what);
    return v.vec() ?? [];
  }

  string(v: xdr.ScVal | undefined, what: string): string {
    this.is(v, "scvString", what);
    return v.str().toString();
  }

  address(v: xdr.ScVal | undefined, what: string): string {
    this.is(v, "scvAddress", what);
    return read(this.contractId, what, () => Address.fromScAddress(v.address()).toString());
  }

  u32(v: xdr.ScVal | undefined, what: string): number {
    this.is(v, "scvU32", what);
    return v.u32();
  }

  bool(v: xdr.ScVal | undefined, what: string): boolean {
    this.is(v, "scvBool", what);
    return v.b();
  }

  i128(v: xdr.ScVal | undefined, what: string): bigint {
    this.is(v, "scvI128", what);
    const n = scValToNative(v) as bigint;
    if (n < 0n) throw unreadable(this.contractId, what);
    return n;
  }
}
