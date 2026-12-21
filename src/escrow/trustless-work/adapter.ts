import { Address, Asset, FeeBumpTransaction, type Keypair, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { AppError } from "@/lib/errors";
import { type ChainRoles, type DeployerPin, type Distribution, type EscrowCall, type ExpectedMilestone, guardEscrowXdr } from "../xdr-guard";
import type {
  CampaignRoles,
  DeployInput,
  EscrowMilestone,
  EscrowPort,
  EscrowState,
  MilestoneInput,
  OnChainEscrow,
  Submitted,
  Unsigned,
} from "../port";
import { fromApiAmount, toApiAmount, twStroops } from "../amount";
import type { EscrowChainReader } from "../chain-read";
import type { TxLandedReader } from "../horizon";
import { cutText } from "../text";
import { TrustlessWorkClient, type TwEscrowRead, type TwMilestoneWrite, type TwRoles } from "./client";

export interface TrustlessWorkAdapterOptions {
  client: TrustlessWorkClient;
  usdcIssuer: string;
  /** escrow role `platformAddress` — appends milestones via update-escrow */
  platformAdmin: Keypair;
  /** escrow role `serviceProvider` — marks milestones delivered */
  platformOps: Keypair;
  networkPassphrase: string;
  /** Horizon's word on a transaction (`horizonTxLanded`). Without it `txSucceeded` refuses to answer. */
  txLanded?: TxLandedReader;
  /** Whether an account can be paid the escrow's asset (`hasUsdcTrustline`). Without it `canReceive` refuses to answer. */
  receiverReady?: (address: string) => Promise<boolean>;
  /** The factory a deploy must call and the escrow code it may install. Without it deploys are refused. */
  deployer?: DeployerPin | null;
  /** Reads an escrow from the ledger, not from TW (`sorobanEscrowReader`): the source of every check that guards money. */
  chain: EscrowChainReader;
}

/**
 * Trustless Work v1 multi-release implementation of EscrowPort (AD-1, AD-2).
 * Server keys sign only the operations that move no money. Every transaction
 * TW builds is read by `guardEscrowXdr` before a server key signs it or it is
 * handed to a wallet. Transaction hashes are derived from the signed XDR,
 * never trusted from the API body.
 */
export class TrustlessWorkAdapter implements EscrowPort {
  private readonly client: TrustlessWorkClient;
  private readonly usdcIssuer: string;
  private readonly admin: Keypair;
  private readonly ops: Keypair;
  private readonly passphrase: string;
  private readonly txLanded: TxLandedReader | undefined;
  private readonly receiverReady: ((address: string) => Promise<boolean>) | undefined;
  private readonly deployer: DeployerPin | null;
  /** USDC's Stellar Asset Contract on this network: the escrow's trustline and the token a fund moves. */
  private readonly usdcToken: string;
  private readonly chain: EscrowChainReader;
  /** The code each escrow runs, by contract id. It cannot change after deploy (`codes.ts`), so it is read once. */
  private readonly codes = new Map<string, string>();

  constructor(o: TrustlessWorkAdapterOptions) {
    this.client = o.client;
    this.usdcIssuer = o.usdcIssuer;
    this.admin = o.platformAdmin;
    this.ops = o.platformOps;
    this.passphrase = o.networkPassphrase;
    this.txLanded = o.txLanded;
    this.receiverReady = o.receiverReady;
    this.deployer = o.deployer ?? null;
    this.usdcToken = new Asset("USDC", o.usdcIssuer).contractId(o.networkPassphrase);
    this.chain = o.chain;
  }

  /**
   * The code `call` runs against, whose argument shapes the guard reads it
   * by: for a deploy the pinned code it must install, otherwise the code the
   * escrow's own contract instance runs on chain.
   */
  private async escrowCodeFor(call: EscrowCall): Promise<string> {
    if (call.kind === "deploy") return call.deployer.wasmHash;
    return this.codes.get(call.contractId) ?? (await this.readOnChain(call.contractId)).wasmHash;
  }

  /** The provider's XDR, handed on only once it is exactly `call`. */
  private async guarded(unsignedXdr: string, call: EscrowCall): Promise<string> {
    guardEscrowXdr(unsignedXdr, this.passphrase, call, await this.escrowCodeFor(call));
    return unsignedXdr;
  }

  /** Every role of a campaign's escrow, as the contract stores them: the campaign's from its row, the platform's from config. */
  private chainRolesFor(r: CampaignRoles): ChainRoles {
    return chainRoles(toTwRoles({ ...r, platformAdmin: this.admin.publicKey(), platformOps: this.ops.publicKey() }));
  }

  async buildDeploy(input: DeployInput): Promise<Unsigned> {
    const r = input.roles;
    if (r.platformAdmin !== this.admin.publicKey() || r.platformOps !== this.ops.publicKey()) {
      throw new AppError("ESCROW", "deploy roles do not match the configured platform keys");
    }
    const roles = toTwRoles(r);
    assertRoleSeparation(roles);
    const deployer = this.deployer;
    if (!deployer) throw new AppError("ESCROW", "no Trustless Work deployer is pinned for this network; deploys are refused");
    const close = {
      description: cutText(input.closeMilestone.description, 500),
      amount: toApiAmount(input.closeMilestone.amount),
      receiver: r.funder,
    };
    const body = {
      signer: input.signer,
      engagementId: cutText(input.engagementId, 100),
      title: cutText(input.title, 100),
      description: cutText(input.description, 500),
      roles,
      platformFee: 0,
      milestones: [close],
      trustline: { address: this.usdcIssuer, symbol: "USDC" },
    };
    const res = await this.client.deploy(body);
    const unsignedXdr = await this.guarded(res.unsignedTransaction, {
      kind: "deploy",
      source: input.signer,
      deployer,
      escrow: {
        engagementId: body.engagementId,
        title: body.title,
        description: body.description,
        roles: chainRoles(roles),
        platformFee: 0,
        receiverMemo: 0,
        trustline: this.usdcToken,
        milestones: [{ description: close.description, amount: twStroops(input.closeMilestone.amount), receiver: close.receiver, evidence: "", flags: {} }],
      },
    });
    const contractId = deployedContractId(unsignedXdr, this.passphrase);
    return contractId ? { unsignedXdr, contractId } : { unsignedXdr };
  }

  /**
   * The funder's budget goes only into an escrow configured the way this
   * deployment deploys them: the platform keys in their roles, USDC as the
   * asset and no platform fee, as read from the ledger. The fund must name
   * the campaign's roles (`roles`).
   */
  async buildFund(contractId: string, signer: string, amount: string, roles: CampaignRoles): Promise<Unsigned> {
    this.assertPlatformConfig(await this.readOnChain(contractId));
    const res = await this.client.fund({ contractId, signer, amount: toApiAmount(amount) });
    const call: EscrowCall = { kind: "fund", source: signer, contractId, amount: twStroops(amount), token: this.usdcToken, roles: this.chainRolesFor(roles) };
    return { unsignedXdr: await this.guarded(res.unsignedTransaction, call) };
  }


  async buildRelease(contractId: string, releaseSigner: string, milestoneIndexes: number[]): Promise<Unsigned[]> {
    const out: Unsigned[] = [];
    for (const i of milestoneIndexes) {
      const res = await this.client.releaseMilestoneFunds({ contractId, releaseSigner, milestoneIndex: String(i) });
      out.push({ unsignedXdr: await this.guarded(res.unsignedTransaction, { kind: "release", source: releaseSigner, contractId, index: i }), milestoneIndex: i });
    }
    return out;
  }

  async buildDispute(contractId: string, signer: string, milestoneIndexes: number[]): Promise<Unsigned[]> {
    const out: Unsigned[] = [];
    for (const i of milestoneIndexes) {
      const res = await this.client.disputeMilestone({ contractId, signer, milestoneIndex: String(i) });
      out.push({ unsignedXdr: await this.guarded(res.unsignedTransaction, { kind: "dispute", source: signer, contractId, index: i }), milestoneIndex: i });
    }
    return out;
  }

  async buildResolve(
    contractId: string,
    disputeResolver: string,
    milestoneIndex: number,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned> {
    const res = await this.client.resolveMilestoneDispute({
      contractId,
      disputeResolver,
      milestoneIndex: String(milestoneIndex),
      distributions: distributions.map((d) => ({ address: d.address, amount: toApiAmount(d.amount) })),
    });
    const call: EscrowCall = { kind: "resolve", source: disputeResolver, contractId, index: milestoneIndex, distributions: inStroops(distributions) };
    return { unsignedXdr: await this.guarded(res.unsignedTransaction, call), milestoneIndex };
  }

  async buildWithdrawRemaining(
    contractId: string,
    disputeResolver: string,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned> {
    const res = await this.client.withdrawRemainingFunds({
      contractId,
      disputeResolver,
      distributions: distributions.map((d) => ({ address: d.address, amount: toApiAmount(d.amount) })),
    });
    const call: EscrowCall = { kind: "withdraw_remaining", source: disputeResolver, contractId, distributions: inStroops(distributions) };
    return { unsignedXdr: await this.guarded(res.unsignedTransaction, call) };
  }

  /**
   * v1 has no append endpoint: update-escrow takes the full desired state.
   * After funding the contract accepts only appended milestones, so we read
   * the current escrow from the ledger, echo it back unchanged and add the
   * new entries.
   */
  async appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles): Promise<Submitted> {
    if (milestones.length === 0) throw new AppError("VALIDATION", "no milestones to append");
    const current = await this.readOnChain(contractId);
    if (current.roles.platformAdmin !== this.admin.publicKey()) {
      throw new AppError("ESCROW", "escrow platformAddress is not the configured platform admin key");
    }
    for (const m of milestones) {
      if (m.receiver === current.roles.disputeResolver) {
        throw new AppError("VALIDATION", "receiver cannot be the dispute resolver");
      }
    }
    const existing: TwMilestoneWrite[] = current.milestones.map(echoMilestone);
    const appended: TwMilestoneWrite[] = milestones.map((m) => ({
      description: cutText(m.description, 500),
      amount: toApiAmount(m.amount),
      receiver: m.receiver,
    }));
    if (existing.length + appended.length > 50) throw new AppError("VALIDATION", "escrow cannot exceed 50 milestones");

    const escrow = {
      engagementId: current.engagementId,
      title: current.title,
      description: current.description,
      roles: toTwRoles(current.roles),
      platformFee: current.platformFee,
      milestones: [...existing, ...appended],
      trustline: { address: this.usdcIssuer, symbol: "USDC" },
      receiverMemo: current.receiverMemo,
    };
    const res = await this.client.updateEscrow({ signer: this.admin.publicKey(), contractId, escrow });
    // The milestones already on the ledger, then exactly the ones asked for, unflagged.
    const expected: ExpectedMilestone[] = [
      ...current.milestones.map(expectedExisting),
      ...milestones.map((m, i) => ({ description: appended[i]?.description ?? "", amount: twStroops(m.amount), receiver: m.receiver, evidence: "", flags: {} })),
    ];
    return this.signAndSubmit(res.unsignedTransaction, this.admin, {
      kind: "append_milestones",
      source: this.admin.publicKey(),
      contractId,
      escrow: {
        engagementId: escrow.engagementId,
        title: escrow.title,
        description: escrow.description,
        // The campaign's roles, not the ones TW read back: an update may not move any.
        roles: this.chainRolesFor(roles),
        // `buildFund` funds only a fee-free escrow, so a funded one never has another fee.
        platformFee: 0,
        receiverMemo: current.receiverMemo,
        trustline: this.usdcToken,
        milestones: expected,
      },
    });
  }

  async markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>): Promise<Submitted[]> {
    if (updates.length === 0) throw new AppError("VALIDATION", "no milestones to mark");
    const out: Submitted[] = [];
    for (const u of updates) {
      const change = { status: "completed", evidence: cutText(u.evidence, 500) };
      const res = await this.client.changeMilestoneStatus({
        contractId,
        serviceProvider: this.ops.publicKey(),
        milestoneIndex: String(u.index),
        newStatus: change.status,
        newEvidence: change.evidence,
      });
      out.push(await this.signAndSubmit(res.unsignedTransaction, this.ops, { kind: "mark_delivered", source: this.ops.publicKey(), contractId, index: u.index, ...change }));
    }
    return out;
  }

  async approveMilestones(contractId: string, milestoneIndexes: number[]): Promise<Submitted[]> {
    if (milestoneIndexes.length === 0) throw new AppError("VALIDATION", "no milestones to approve");
    const out: Submitted[] = [];
    for (const i of milestoneIndexes) {
      const res = await this.client.approveMilestone({ contractId, approver: this.ops.publicKey(), milestoneIndex: String(i) });
      out.push(await this.signAndSubmit(res.unsignedTransaction, this.ops, { kind: "approve", source: this.ops.publicKey(), contractId, index: i }));
    }
    return out;
  }

  async submit(signedXdr: string): Promise<Submitted> {
    const tx = TransactionBuilder.fromXDR(signedXdr, this.passphrase);
    const txHash = tx.hash().toString("hex");
    const r = await this.client.sendTransaction(signedXdr);
    // The body's status is never proof of success (callers verify on chain),
    // but an explicit FAILED is the provider rejecting the tx: surface it.
    if (r.status === "FAILED") {
      // The provider's own words stay in the details, which are logged and never sent to the browser.
      throw new AppError("ESCROW", "the network rejected the transaction; nothing was changed", { txHash, reason: r.message ?? "no reason given" });
    }
    return r.contractId ? { txHash, contractId: r.contractId } : { txHash };
  }

  async getEscrow(contractId: string): Promise<EscrowState> {
    return toState(await this.client.getEscrow(contractId));
  }

  async readOnChain(contractId: string): Promise<OnChainEscrow> {
    const e = await this.chain(contractId);
    if (e.contractId !== contractId) throw new AppError("ESCROW", "the ledger read answered for another escrow", { contractId });
    this.codes.set(contractId, e.wasmHash);
    return e;
  }

  async txSucceeded(txHash: string): Promise<boolean> {
    if (!this.txLanded) throw new AppError("ESCROW", "no transaction reader configured; cannot confirm a transaction landed");
    return this.txLanded(txHash);
  }

  async canReceive(address: string): Promise<boolean> {
    if (!this.receiverReady) throw new AppError("ESCROW", "no account reader configured; cannot check a receiver");
    return this.receiverReady(address);
  }

  /**
   * A server key signs only what it was asked for: the one call `call`
   * describes, from its own account, at a bounded fee. The provider builds
   * the XDR, so it is read before it is signed, never signed blindly.
   */
  private async signAndSubmit(unsignedXdr: string, signer: Keypair, call: EscrowCall): Promise<Submitted> {
    if (call.source !== signer.publicKey()) throw new AppError("INTERNAL", "server call described for another key");
    const tx = signableCall(unsignedXdr, this.passphrase, call, await this.escrowCodeFor(call));
    tx.sign(signer);
    return this.submit(tx.toXDR());
  }

  private assertPlatformConfig(e: OnChainEscrow): void {
    const wrong: string[] = [];
    if (e.roles.platformAdmin !== this.admin.publicKey()) wrong.push("platformAddress");
    if (e.roles.platformOps !== this.ops.publicKey()) wrong.push("serviceProvider");
    if (e.roles.approver !== this.ops.publicKey()) wrong.push("approver");
    if (e.token !== this.usdcToken) wrong.push("trustline");
    if (e.platformFee !== 0) wrong.push("platformFee");
    if (wrong.length > 0) {
      throw new AppError("ESCROW", `escrow is not configured as this deployment deploys it (${wrong.join(", ")}); nothing was built`, {
        contractId: e.contractId,
        fields: wrong,
      });
    }
  }
}

/** The provider's envelope, parsed and checked by `guardEscrowXdr` as exactly `call` on `escrowCode`, ready for `call.source` to sign. */
export function signableCall(unsignedXdr: string, passphrase: string, call: EscrowCall, escrowCode: string): Transaction {
  return guardEscrowXdr(unsignedXdr, passphrase, call, escrowCode);
}

/** USDC amounts in stroops, as the contract receives them. */
function inStroops(distributions: Array<{ address: string; amount: string }>): Distribution[] {
  return distributions.map((d) => ({ address: d.address, amount: twStroops(d.amount) }));
}

/** Role names as the contract stores them (`platform`, not `platformAddress`). */
function chainRoles(r: TwRoles): ChainRoles {
  return {
    approver: r.approver,
    service_provider: r.serviceProvider,
    platform: r.platformAddress,
    release_signer: r.releaseSigner,
    dispute_resolver: r.disputeResolver,
  };
}

/**
 * A milestone already on the escrow, as the ledger holds it and as it must
 * appear unchanged in an update. TW converts the echoed amount from a float
 * again, so a milestone that landed as 4099999 may come back as 4099998
 * (`twStroops`).
 */
function expectedExisting(m: EscrowMilestone): ExpectedMilestone {
  return {
    description: m.description,
    amount: twStroops(m.amount),
    receiver: m.receiver,
    status: m.status,
    evidence: m.evidence,
    flags: { approved: m.approved, disputed: m.disputed, released: m.released, resolved: m.resolved },
  };
}

/**
 * The escrow contract a deploy transaction creates. The deployer call writes
 * the new contract's instance, so it is the one contract-instance entry in
 * the write footprint other than the deployer itself (checked against a
 * testnet deploy: tx 95ac0232…, escrow CAKY7IVE…). Null when the envelope does
 * not single one out; an unreadable envelope throws.
 */
export function deployedContractId(unsignedXdr: string, passphrase: string): string | null {
  let tx: Transaction | FeeBumpTransaction;
  try {
    tx = TransactionBuilder.fromXDR(unsignedXdr, passphrase);
  } catch (cause) {
    throw new AppError("ESCROW", "deploy transaction from the provider is unreadable", undefined, { cause });
  }
  if (tx instanceof FeeBumpTransaction) return null;
  const [op] = tx.operations;
  if (tx.operations.length !== 1 || op?.type !== "invokeHostFunction" || op.func.switch().name !== "hostFunctionTypeInvokeContract") return null;
  const deployer = Address.fromScAddress(op.func.invokeContract().contractAddress()).toString();
  const ext = tx.toEnvelope().v1().tx().ext();
  if (ext.switch() !== 1) return null;
  const created = new Set<string>();
  for (const key of ext.sorobanData().resources().footprint().readWrite()) {
    if (key.switch().name !== "contractData") continue;
    const data = key.contractData();
    if (data.key().switch().name !== "scvLedgerKeyContractInstance") continue;
    const id = Address.fromScAddress(data.contract()).toString();
    if (id !== deployer) created.add(id);
  }
  return created.size === 1 ? ([...created][0] ?? null) : null;
}

function toTwRoles(r: EscrowState["roles"]): TwRoles {
  return {
    approver: r.approver ?? r.platformOps,
    releaseSigner: r.releaseSigner ?? r.funder,
    serviceProvider: r.platformOps,
    platformAddress: r.platformAdmin,
    disputeResolver: r.disputeResolver,
  };
}

/**
 * The contract rejects a disputeResolver that also holds another role. We
 * additionally refuse a releaseSigner that is a platform key: money must
 * only move on the funder's signature.
 */
function assertRoleSeparation(r: TwRoles): void {
  const others = [r.approver, r.releaseSigner, r.serviceProvider, r.platformAddress];
  if (others.includes(r.disputeResolver)) {
    throw new AppError("VALIDATION", "disputeResolver must not hold any other role");
  }
  if (r.releaseSigner === r.serviceProvider || r.releaseSigner === r.platformAddress) {
    throw new AppError("VALIDATION", "releaseSigner must not be a platform key");
  }
}

/** A milestone on the ledger, as TW's update-escrow takes it back. */
function echoMilestone(m: EscrowMilestone): TwMilestoneWrite {
  return {
    description: m.description,
    amount: toApiAmount(m.amount),
    receiver: m.receiver,
    status: m.status,
    evidence: m.evidence,
    flags: { approved: m.approved, released: m.released, disputed: m.disputed, resolved: m.resolved },
  };
}

function toState(e: TwEscrowRead): EscrowState {
  const closeReceiver = e.milestones[0]?.receiver;
  // A missing balance is not an empty escrow: abandon and the remainder checks read "0" as "nothing to return".
  if (e.balance === undefined) throw new AppError("ESCROW", "escrow read has no balance", { contractId: e.contractId });
  return {
    contractId: e.contractId,
    engagementId: e.engagementId,
    balance: fromApiAmount(Number(e.balance)),
    roles: {
      funder: closeReceiver ?? e.roles.releaseSigner,
      releaseSigner: e.roles.releaseSigner,
      approver: e.roles.approver,
      platformAdmin: e.roles.platformAddress,
      platformOps: e.roles.serviceProvider,
      disputeResolver: e.roles.disputeResolver,
    },
    milestones: e.milestones.map((m, index) => ({
      index,
      description: m.description,
      amount: fromApiAmount(Number(m.amount)),
      receiver: m.receiver,
      status: m.status ?? "",
      evidence: m.evidence ?? "",
      approved: m.flags?.approved ?? false,
      released: m.flags?.released ?? false,
      disputed: m.flags?.disputed ?? false,
      resolved: m.flags?.resolved ?? false,
    })),
  };
}
