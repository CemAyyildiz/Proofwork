import { Address, Asset, FeeBumpTransaction, type Keypair, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { oneAtATime, type Serialize } from "@/db/advisory-lock";
import { AppError, isAppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { txMaxTime } from "@/lib/tx";
import { assertNotAppended } from "../append";
import { type ChainRoles, type DeployerPin, type Distribution, type EscrowCall, type ExpectedMilestone, guardEscrowXdr, readEscrowCall } from "../xdr-guard";
import type {
  AppendCheck,
  BeforeSend,
  CampaignRoles,
  DeployInput,
  EscrowMilestone,
  EscrowPort,
  EscrowState,
  LandedCall,
  MilestoneInput,
  OnChainEscrow,
  Submitted,
  Unsigned,
} from "../port";
import { fromApiAmount, toApiAmount, twStroops } from "../amount";
import type { EscrowChainReader } from "../chain-read";
import type { AccountReader, LandedOptions, NumberReader, TxLandedReader, TxReader, UsedNumber } from "../horizon";
import { type SignatureGap, signatureGap } from "../signatures";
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
  /** Horizon's record of a transaction (`horizonTxRead`). Without it `readCall` and `txFailed` refuse to answer. */
  txRead?: TxReader;
  /** Which transaction used a sequence number (`horizonNumberRead`). Without it `usedNumber` refuses to answer. */
  numberRead?: NumberReader;
  /** Whether an account can take an amount of the escrow's asset (`canBePaid`). Without it `canReceive` refuses to answer. */
  receiverReady?: (address: string, amount: string) => Promise<boolean>;
  /** Horizon's body of an account (`horizonAccount`). Without it `signatureGap` cannot tell. */
  accountBody?: AccountReader;
  /** The factory a deploy must call and the escrow code it may install. Without it deploys are refused. */
  deployer?: DeployerPin | null;
  /** Reads an escrow from the ledger, not from TW (`sorobanEscrowReader`): the source of every check that guards money. */
  chain: EscrowChainReader;
  /**
   * One lock per server account, held while one of its transactions is built,
   * signed and sent. The app passes Postgres advisory locks, which hold across
   * its server instances; without it only this adapter's own calls take turns.
   */
  turns?: Record<ServerKey, Serialize>;
  /** Wait before a transaction refused over its sequence number is built again: about one ledger. */
  retryMs?: number;
  /** How often, and with what pause, `waitUntil` asks; `noneAfterMs` into the wait it asks no more. */
  wait?: { tries: number; ms: number; noneAfterMs?: number };
  /** Told of every provider transaction the guard refused, with the check that failed. */
  onRefused?: (refusal: { op: string; check: string }) => Promise<void>;
}

/** The two accounts the platform signs escrow transactions from. */
type ServerKey = "admin" | "ops";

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
  private readonly txRead: TxReader | undefined;
  private readonly numberRead: NumberReader | undefined;
  private readonly receiverReady: TrustlessWorkAdapterOptions["receiverReady"];
  private readonly accountBody: AccountReader | undefined;
  private readonly deployer: DeployerPin | null;
  /** USDC's Stellar Asset Contract on this network: the escrow's trustline and the token a fund moves. */
  private readonly usdcToken: string;
  private readonly chain: EscrowChainReader;
  private readonly turns: Record<ServerKey, Serialize>;
  private readonly retryMs: number;
  private readonly wait: { tries: number; ms: number; noneAfterMs: number };
  private readonly onRefused: TrustlessWorkAdapterOptions["onRefused"];
  /**
   * What the last ledger read of each escrow said of it. The code it runs
   * cannot change after deploy (`codes.ts`); the number of its milestones only
   * grows, and every money step reads the escrow before it builds.
   */
  private readonly known = new Map<string, { wasmHash: string; milestones: number }>();

  constructor(o: TrustlessWorkAdapterOptions) {
    this.client = o.client;
    this.usdcIssuer = o.usdcIssuer;
    this.admin = o.platformAdmin;
    this.ops = o.platformOps;
    this.passphrase = o.networkPassphrase;
    this.txLanded = o.txLanded;
    this.txRead = o.txRead;
    this.numberRead = o.numberRead;
    this.receiverReady = o.receiverReady;
    this.accountBody = o.accountBody;
    this.deployer = o.deployer ?? null;
    this.usdcToken = new Asset("USDC", o.usdcIssuer).contractId(o.networkPassphrase);
    this.chain = o.chain;
    this.turns = o.turns ?? { admin: oneAtATime(), ops: oneAtATime() };
    this.retryMs = o.retryMs ?? 6_000;
    this.wait = { tries: 10, ms: 1_500, noneAfterMs: 20_000, ...o.wait };
    this.onRefused = o.onRefused;
  }

  /**
   * The provider's XDR as a transaction, once it is exactly `call`. Its
   * arguments are read by the shapes of the code it runs against: for a deploy
   * the pinned code it must install, otherwise the code the escrow's own
   * contract instance runs on chain.
   */
  private async inspected(unsignedXdr: string, call: EscrowCall): Promise<Transaction> {
    try {
      if (call.kind === "deploy") return guardEscrowXdr(unsignedXdr, this.passphrase, call, call.deployer.wasmHash);
      const { wasmHash, milestones } = this.known.get(call.contractId) ?? seenOf(await this.readOnChain(call.contractId));
      return guardEscrowXdr(unsignedXdr, this.passphrase, call, wasmHash, { lines: milestones });
    } catch (e) {
      const refusal = isAppError(e) ? e.details : undefined;
      if (typeof refusal?.["op"] === "string" && typeof refusal["check"] === "string") {
        await this.onRefused?.({ op: refusal["op"], check: refusal["check"] }).catch((err: unknown) => {
          log.error("a refused escrow transaction could not be recorded", { err: err instanceof Error ? err.message : String(err) });
        });
      }
      throw e;
    }
  }

  /** The provider's XDR, handed on only once it is exactly `call`. */
  private async guarded(unsignedXdr: string, call: EscrowCall): Promise<string> {
    await this.inspected(unsignedXdr, call);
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
  async appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles, beforeSend?: BeforeSend, check?: AppendCheck): Promise<Submitted> {
    if (milestones.length === 0) throw new AppError("VALIDATION", "no milestones to append");
    return this.serverOp("admin", () => this.buildAppend(contractId, milestones, roles, check), beforeSend);
  }

  private async buildAppend(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles, check?: AppendCheck): Promise<{ unsignedXdr: string; call: EscrowCall }> {
    const current = await this.readOnChain(contractId);
    if (current.roles.platformAdmin !== this.admin.publicKey()) {
      throw new AppError("ESCROW", "escrow platformAddress is not the configured platform admin key");
    }
    for (const m of milestones) {
      if (m.receiver === current.roles.disputeResolver) {
        throw new AppError("VALIDATION", "receiver cannot be the dispute resolver");
      }
    }
    assertNotAppended(current.milestones, milestones);
    check?.(current);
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
    const call: EscrowCall = {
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
    };
    return { unsignedXdr: res.unsignedTransaction, call };
  }

  async markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>, beforeSend?: BeforeSend): Promise<Submitted[]> {
    if (updates.length === 0) throw new AppError("VALIDATION", "no milestones to mark");
    const out: Submitted[] = [];
    for (const u of updates) {
      const change = { status: "completed", evidence: cutText(u.evidence, 500) };
      const build = async () => {
        const res = await this.client.changeMilestoneStatus({
          contractId,
          serviceProvider: this.ops.publicKey(),
          milestoneIndex: String(u.index),
          newStatus: change.status,
          newEvidence: change.evidence,
        });
        const call: EscrowCall = { kind: "mark_delivered", source: this.ops.publicKey(), contractId, index: u.index, ...change };
        return { unsignedXdr: res.unsignedTransaction, call };
      };
      out.push(await this.serverOp("ops", build, beforeSend));
    }
    return out;
  }

  async approveMilestones(contractId: string, milestoneIndexes: number[], beforeSend?: BeforeSend): Promise<Submitted[]> {
    if (milestoneIndexes.length === 0) throw new AppError("VALIDATION", "no milestones to approve");
    const out: Submitted[] = [];
    for (const i of milestoneIndexes) {
      const build = async () => {
        const res = await this.client.approveMilestone({ contractId, approver: this.ops.publicKey(), milestoneIndex: String(i) });
        const call: EscrowCall = { kind: "approve", source: this.ops.publicKey(), contractId, index: i };
        return { unsignedXdr: res.unsignedTransaction, call };
      };
      out.push(await this.serverOp("ops", build, beforeSend));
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
    this.known.set(contractId, seenOf(e));
    return e;
  }

  async txSucceeded(txHash: string, o?: LandedOptions): Promise<boolean> {
    if (!this.txLanded) throw new AppError("ESCROW", "no transaction reader configured; cannot confirm a transaction landed");
    return this.txLanded(txHash, o);
  }

  async txFailed(txHash: string): Promise<boolean> {
    if (!this.txRead) throw new AppError("ESCROW", "no transaction reader configured; cannot read what became of a transaction");
    return (await this.txRead(txHash))?.successful === false;
  }

  async usedNumber(account: string, sequence: string): Promise<UsedNumber | null> {
    if (!this.numberRead) throw new AppError("ESCROW", "no transaction reader configured; cannot tell which transaction used a sequence number");
    return this.numberRead(account, sequence);
  }

  async readCall(contractId: string, txHash: string): Promise<LandedCall | null> {
    if (!this.txRead) throw new AppError("ESCROW", "no transaction reader configured; cannot read what a transaction did");
    const tx = await this.txRead(txHash);
    if (!tx?.successful) return null;
    const { wasmHash } = this.known.get(contractId) ?? (await this.readOnChain(contractId));
    const call = readEscrowCall(tx.envelopeXdr, this.passphrase, contractId, wasmHash);
    return call && { ...call, at: tx.at };
  }

  async waitUntil(seen: () => Promise<boolean>): Promise<boolean> {
    const { tries, ms, noneAfterMs } = this.wait;
    const startedAt = Date.now();
    for (let asked = 1; ; asked++) {
      if (await seen()) return true;
      if (asked >= tries || Date.now() - startedAt + ms >= noneAfterMs) return false;
      await pause(ms);
    }
  }

  async canReceive(address: string, amount: string): Promise<boolean> {
    if (!this.receiverReady) throw new AppError("ESCROW", "no account reader configured; cannot check a receiver");
    return this.receiverReady(address, amount);
  }

  async signatureGap(signedXdr: string): Promise<SignatureGap | null> {
    if (!this.accountBody) return null;
    const tx = TransactionBuilder.fromXDR(signedXdr, this.passphrase);
    return signatureGap(tx, await this.accountBody(tx instanceof FeeBumpTransaction ? tx.feeSource : tx.source));
  }

  /**
   * One transaction from a server account. The key signs only what it was
   * asked for: the one call `build` describes, from its own account, at a
   * bounded fee. The provider builds the XDR, so it is read before it is
   * signed, never signed blindly.
   *
   * It is built, signed and sent while no other one is from that account, in
   * any campaign: two built together carry the same sequence number, and the
   * network takes only one. A refusal over that number is still possible when
   * the provider's node is behind; it is built once more.
   */
  private async serverOp(key: ServerKey, build: () => Promise<{ unsignedXdr: string; call: EscrowCall }>, beforeSend?: BeforeSend): Promise<Submitted> {
    const signer = this[key];
    return this.turns[key](async () => {
      for (let again = false; ; again = true) {
        const { unsignedXdr, call } = await build();
        if (call.source !== signer.publicKey()) throw new AppError("INTERNAL", "server call described for another key");
        const tx = await this.inspected(unsignedXdr, call);
        tx.sign(signer);
        await beforeSend?.(tx.hash().toString("hex"), txMaxTime(unsignedXdr, this.passphrase));
        try {
          return await this.submit(tx.toXDR());
        } catch (e) {
          if (again || !refusedOverSequence(e)) throw e;
          log.warn("server transaction refused over its sequence number; building it again", { op: call.kind });
          await pause(this.retryMs);
        }
      }
    });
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

/** What `known` keeps of a ledger read. */
const seenOf = (e: OnChainEscrow) => ({ wasmHash: e.wasmHash, milestones: e.milestones.length });

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The network's bad-sequence refusal, wherever the provider puts it. Such a transaction is not on chain and never will be. */
function refusedOverSequence(e: unknown): boolean {
  return isAppError(e) && /bad_?seq/i.test(`${String(e.details?.["body"])} ${String(e.details?.["reason"])}`);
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
 * additionally refuse a releaseSigner that is a platform key, so that no
 * release leaves without the funder's signature. That does not cover a
 * dispute: a platform key may open one, and the resolver then decides where
 * the disputed money goes. The two are therefore kept apart, the platform keys
 * on the server and the resolver key off it (/custody and the README say so).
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
