import { Account, Address, type Memo, nativeToScVal, Networks, Operation, SorobanDataBuilder, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { ESCROW_CODES, ESCROW_FUNCTIONS, type Distribution, type EscrowCall, type ExpectedEscrow, type ExpectedMilestone, type Stroops } from "@/escrow/xdr-guard";

/**
 * Envelopes shaped like the ones Trustless Work builds for the multi-release
 * escrow (decoded from its testnet transactions, see `src/escrow/xdr-guard.ts`):
 * one invokeHostFunction from the signer, one source-account authorization
 * for that same call, and for a fund the token transfer under it.
 */

/** The escrow code TW deploys on testnet, and the one it deploys on mainnet (`ESCROW_CODES`). */
export const TESTNET_CODE = "5618791548edfc44074e4b79e5d1b29f5712ff98eead12d22fb4d7f04d4edbf2";
export const MAINNET_CODE = "2ddb5ef1f8f029ea93313ed7a6886f763eda7287d8a08bacc0a427ab0aa1dc1f";

/** Trustless Work's fee account, as its testnet release and withdraw transactions name it. */
export const TW_FEE_ACCOUNT = ESCROW_CODES[TESTNET_CODE]?.feeAccount ?? "";

const addr = (a: string) => new Address(a).toScVal();
const str = (s: string) => xdr.ScVal.scvString(s);
const u32 = (n: number) => xdr.ScVal.scvU32(n);
/** The value TW writes: the one given, or the first (exact) one of a set. */
const i128 = (n: Stroops) => nativeToScVal(typeof n === "bigint" ? n : n[0], { type: "i128" });

export function struct(o: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(Object.keys(o).sort().map((k) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val: o[k] as xdr.ScVal })));
}

export function milestoneVal(m: ExpectedMilestone): xdr.ScVal {
  const flag = (name: "approved" | "disputed" | "released" | "resolved") => xdr.ScVal.scvBool(m.flags[name] ?? false);
  return struct({
    amount: i128(m.amount),
    description: str(m.description),
    evidence: str(m.evidence ?? ""),
    flags: struct({ approved: flag("approved"), disputed: flag("disputed"), released: flag("released"), resolved: flag("resolved") }),
    receiver: addr(m.receiver),
    status: str(m.status ?? "pending"),
  });
}

export function escrowVal(e: ExpectedEscrow): xdr.ScVal {
  return struct({
    description: str(e.description),
    engagement_id: str(e.engagementId),
    milestones: xdr.ScVal.scvVec(e.milestones.map(milestoneVal)),
    platform_fee: u32(e.platformFee),
    receiver_memo: u32(e.receiverMemo),
    roles: struct({
      approver: addr(e.roles.approver),
      dispute_resolver: addr(e.roles.dispute_resolver),
      platform: addr(e.roles.platform),
      release_signer: addr(e.roles.release_signer),
      service_provider: addr(e.roles.service_provider),
    }),
    title: str(e.title),
    trustline: struct({ address: addr(e.trustline) }),
  });
}

function distributions(ds: Distribution[]): xdr.ScVal {
  return xdr.ScVal.scvMap(ds.map((d) => new xdr.ScMapEntry({ key: addr(d.address), val: i128(d.amount) })));
}

/** The arguments TW passes for `call` to escrow code `code`, in the contract's order. */
export function argsFor(call: EscrowCall, code: string = TESTNET_CODE): xdr.ScVal[] {
  const feeAccount = ESCROW_CODES[code]?.feeAccount;
  const fee = feeAccount ? [addr(feeAccount)] : [];
  switch (call.kind) {
    case "deploy":
      return [
        addr(call.source),
        xdr.ScVal.scvBytes(Buffer.from(call.deployer.wasmHash, "hex")),
        xdr.ScVal.scvBytes(Buffer.alloc(32, 7)),
        xdr.ScVal.scvSymbol("initialize_escrow"),
        xdr.ScVal.scvVec([escrowVal(call.escrow)]),
        xdr.ScVal.scvVec([]),
      ];
    case "fund":
      return [
        addr(call.source),
        escrowVal({ engagementId: "echo of the stored escrow", title: "t", description: "d", roles: call.roles, platformFee: 0, receiverMemo: 0, trustline: call.token, milestones: [] }),
        i128(call.amount),
      ];
    case "append_milestones":
      return [addr(call.source), escrowVal(call.escrow)];
    case "mark_delivered":
      return [xdr.ScVal.scvVec([struct({ evidence: str(call.evidence), index: u32(call.index), status: str(call.status) })]), addr(call.source)];
    case "approve":
    case "dispute":
      return [u32(call.index), addr(call.source)];
    case "release":
      return [addr(call.source), ...fee, u32(call.index)];
    case "resolve":
      return [addr(call.source), u32(call.index), ...fee, distributions(call.distributions)];
    case "withdraw_remaining":
      return [addr(call.source), ...fee, distributions(call.distributions)];
  }
}

function invocation(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

export function sourceAuth(root: xdr.SorobanAuthorizedInvocation): xdr.SorobanAuthorizationEntry {
  return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: root });
}

export interface Tamper {
  source?: string;
  contract?: string;
  fn?: string;
  args?: (args: xdr.ScVal[]) => xdr.ScVal[];
  extraOp?: boolean;
  opSource?: string;
  fee?: string;
  /** Replaces the authorizations TW would attach. */
  auth?: (call: EscrowCall, args: xdr.ScVal[]) => xdr.SorobanAuthorizationEntry[];
  /** Contract instances in the write footprint (a deploy's new escrow). */
  readWrite?: string[];
  /** Unix seconds the envelope expires at; 0 for none. TW sets about two minutes from building. */
  maxTime?: number;
  minTime?: number;
  memo?: Memo;
  /** The source account's last used sequence number when TW builds; the envelope carries the next one. */
  usedSequence?: string;
}

export function contractOf(call: EscrowCall): string {
  return call.kind === "deploy" ? call.deployer.contractId : call.contractId;
}

/** The envelope TW builds for `call` on escrow code `code`, optionally tampered with. */
export function envelopeFor(call: EscrowCall, t: Tamper = {}, token?: string, code: string = TESTNET_CODE): string {
  const contract = t.contract ?? contractOf(call);
  const fn = t.fn ?? ESCROW_FUNCTIONS[call.kind];
  const args = t.args ? t.args(argsFor(call, code)) : argsFor(call, code);
  const subs = call.kind === "fund" && token ? [invocation(token, "transfer", [addr(call.source), addr(call.contractId), i128(call.amount)])] : [];
  const auth = t.auth ? t.auth(call, args) : [sourceAuth(invocation(contract, fn, args, subs))];
  const instance = (id: string) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({ contract: new Address(id).toScAddress(), key: xdr.ScVal.scvLedgerKeyContractInstance(), durability: xdr.ContractDataDurability.persistent() }),
    );
  const b = new TransactionBuilder(new Account(t.source ?? call.source, t.usedSequence ?? "0"), { fee: t.fee ?? "100000", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args, auth, ...(t.opSource ? { source: t.opSource } : {}) }))
    .setSorobanData(new SorobanDataBuilder().setFootprint([instance(contract)], (t.readWrite ?? []).map(instance)).build())
    .setTimebounds(t.minTime ?? 0, t.maxTime ?? Math.floor(Date.now() / 1000) + 120);
  if (t.memo) b.addMemo(t.memo);
  if (t.extraOp) b.addOperation(Operation.manageData({ name: "t", value: "v" }));
  return b.build().toXDR();
}

export { invocation };
