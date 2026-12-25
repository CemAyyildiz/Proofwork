import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { AppError } from "@/lib/errors";
import { txMaxTime } from "@/lib/tx";
import { addAmounts, subAmounts, toStroops } from "./amount";
import { assertNotAppended } from "./append";
import type { UsedNumber } from "./horizon";
import type { SignatureGap } from "./signatures";
import type { EscrowCallRead } from "./xdr-guard";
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
} from "./port";

const FAKE_ESCROW_CODE = "fa".repeat(32);
const FAKE_TOKEN = "CFAKEUSDC";
/** As the adapter: the contract refuses an update to more milestones. */
const MAX_MILESTONES = 50;
/** An envelope's life, about what Trustless Work gives one. */
const LIFETIME_S = 120;
/** How often `waitUntil` asks before it gives up, without waiting in between. */
const WAIT_TRIES = 10;

/**
 * What a test can make the next transaction do.
 *   landed-then-throw      applied, then the reply is lost (a timeout after landing)
 *   throw                  never applied, and the reply is lost
 *   refused                never applied, and the provider says so
 *   accept-without-effect  never applied, although the provider accepted it
 *   lands-late             the reply is lost; it lands when the test calls `landLate`
 */
export type SendFailure = "landed-then-throw" | "throw" | "refused" | "accept-without-effect" | "lands-late";

/** The provider's answer for a transaction the network or the contract refuses. */
const refused = (why: string) => new AppError("ESCROW", why, { path: "/helper/send-transaction", status: 400, body: why });
const lostReply = () => new Error("send-transaction timed out");

/** One transaction as the network would hold it: who sends it, under which sequence number, and what it does. */
interface Pending {
  account: string;
  sequence: bigint;
  apply: () => string | undefined;
  call?: ReadableCall | undefined;
}

/** A transaction as `readCall` answers for it once it landed, and the escrow it was made on. */
interface ReadableCall {
  contractId: string;
  call: EscrowCallRead;
}

/**
 * In-memory EscrowPort for unit tests. Models the v1 multi-release rules the
 * services rely on, as the contract's public source has them: deploy carries
 * the close milestone, at most 50 milestones, append allowed after funding,
 * approve before release, per-milestone release by the release signer, a
 * dispute by any party of the milestone except the resolver (its receiver
 * included), resolution and sweep by the resolver alone, and a sweep only when
 * every milestone is released, resolved or disputed.
 *
 * It also models the network under it: envelopes expire and carry their
 * account's next sequence number, so of two built together only one lands, and
 * `lag` makes ledger reads answer from before the last change.
 */
export class FakeEscrow implements EscrowPort {
  readonly escrows = new Map<string, EscrowState>();
  private counter = 0;
  /** keyed by tx hash, so a signed copy of an envelope finds its action */
  private pending = new Map<string, Pending>();
  /** One real key per account name: tests name accounts "G_FUNDER", envelopes need a key. */
  private keys = new Map<string, string>();
  /** Each account's last used sequence number. */
  private sequences = new Map<string, bigint>();
  private nextSubmit: SendFailure | null = null;
  private nextServer: SendFailure | null = null;
  private late: string[] = [];
  /** number of `submit` calls that reached the "network" */
  submits = 0;
  /** hashes of the transactions whose effect was applied, as a chain explorer would list them */
  readonly landed = new Set<string>();
  /** hashes of the ones the contract refused in their ledger */
  private failed = new Set<string>();
  /** account key and sequence number → the transaction that used it */
  private used = new Map<string, UsedNumber>();
  private calls = new Map<string, { contractId: string; call: LandedCall }>();

  /**
   * How many ledger reads of an escrow, after each change to it, still answer
   * from before that change: a node of the RPC pool that is behind.
   * `Infinity` is a node that stopped at the first change made after it was set.
   */
  lag = 0;
  /** The node is level with the network again, and stays so. */
  catchUp(): void {
    this.lag = 0;
    this.behind.clear();
  }
  private behind = new Map<string, { state: EscrowState | undefined; reads: number }>();

  private next(prefix: string): string {
    this.counter += 1;
    return `${prefix}_${this.counter.toString().padStart(4, "0")}`;
  }

  private keyOf(account: string): string {
    let key = this.keys.get(account);
    if (!key) this.keys.set(account, (key = Keypair.random().publicKey()));
    return key;
  }

  /**
   * Real, unique testnet envelopes so services can hash them like provider
   * XDRs. The payload is a manage_data op carrying a counter.
   */
  private defer(account: string, apply: () => string | undefined, milestoneIndex?: number, call?: ReadableCall): Unsigned {
    const used = this.sequences.get(account) ?? 0n;
    const tx = new TransactionBuilder(new Account(this.keyOf(account), used.toString()), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.manageData({ name: "fake", value: this.next("xdr") }))
      .setTimeout(LIFETIME_S)
      .build();
    this.pending.set(tx.hash().toString("hex"), { account, sequence: used + 1n, apply, call });
    const xdr = tx.toXDR();
    return milestoneIndex === undefined ? { unsignedXdr: xdr } : { unsignedXdr: xdr, milestoneIndex };
  }

  /** Shape the next `submit`. */
  failNextSubmit(mode: SendFailure): void {
    this.nextSubmit = mode;
  }

  /** Shape the next append, deliver or approve transaction, which the platform signs and sends itself. */
  failNextServerOp(mode: SendFailure): void {
    this.nextServer = mode;
  }

  /** The transactions sent as `lands-late` land now, as far as their sequence numbers still allow. Returns how many did. */
  landLate(): number {
    const before = this.landed.size;
    for (const hash of this.late.splice(0)) {
      try {
        this.land(hash);
      } catch {
        // Its sequence number was used meanwhile, or the contract refuses it now.
      }
    }
    return this.landed.size - before;
  }

  /** The network takes the transaction: its sequence number must be the account's next, and is used from here on whatever the contract makes of it. */
  private land(hash: string): string | undefined {
    const tx = this.pending.get(hash);
    if (!tx) throw refused("unknown xdr");
    if (tx.sequence !== (this.sequences.get(tx.account) ?? 0n) + 1n) throw refused("tx_bad_seq");
    this.sequences.set(tx.account, tx.sequence);
    this.pending.delete(hash);
    const used: UsedNumber = { hashes: [hash], successful: false };
    this.used.set(`${this.keyOf(tx.account)}:${tx.sequence}`, used);
    let contractId: string | undefined;
    try {
      contractId = tx.apply();
    } catch (e) {
      this.failed.add(hash);
      throw refused(e instanceof Error ? e.message : String(e));
    }
    used.successful = true;
    this.landed.add(hash);
    if (tx.call) this.calls.set(hash, { contractId: tx.call.contractId, call: { ...tx.call.call, at: new Date() } });
    return contractId;
  }

  private send(hash: string, mode: SendFailure | null): string | undefined {
    if (!this.pending.has(hash)) throw refused("unknown xdr");
    if (mode === "throw") throw lostReply();
    if (mode === "refused") throw refused("the network refused the transaction");
    if (mode === "accept-without-effect") return undefined;
    if (mode === "lands-late") {
      this.late.push(hash);
      throw lostReply();
    }
    const contractId = this.land(hash);
    if (mode === "landed-then-throw") throw lostReply();
    return contractId;
  }

  /** One platform-signed transaction: built, announced to `beforeSend`, sent. */
  private async serverSend(account: string, apply: () => void, beforeSend: BeforeSend | undefined): Promise<Submitted> {
    const { unsignedXdr } = this.defer(account, () => (apply(), undefined));
    const txHash = TransactionBuilder.fromXDR(unsignedXdr, Networks.TESTNET).hash().toString("hex");
    const mode = this.nextServer;
    this.nextServer = null;
    await beforeSend?.(txHash, txMaxTime(unsignedXdr, Networks.TESTNET));
    this.send(txHash, mode);
    return { txHash };
  }

  private state(contractId: string): EscrowState {
    const s = this.escrows.get(contractId);
    if (!s) throw new Error(`fake escrow ${contractId} not found`);
    return s;
  }

  /** The escrow, about to be changed: a node that is behind keeps answering with what it was. */
  private changing(contractId: string): EscrowState {
    this.keepBehind(contractId);
    return this.state(contractId);
  }

  private keepBehind(contractId: string): void {
    if (this.lag <= 0) return;
    const held = this.behind.get(contractId);
    // A node that stopped stays where it stopped, whatever happens after.
    if (held && held.reads === Infinity) return;
    const now = this.escrows.get(contractId);
    this.behind.set(contractId, { state: now ? structuredClone(now) : undefined, reads: this.lag });
  }

  /** The campaign roles an escrow holds, for a test that writes to it directly. */
  rolesOf(contractId: string): CampaignRoles {
    const r = this.state(contractId).roles;
    return { funder: r.funder, releaseSigner: r.releaseSigner ?? r.funder, disputeResolver: r.disputeResolver };
  }

  /** False makes `buildDeploy` withhold the contract id, as for a deploy transaction it cannot be read from. */
  predictDeploy = true;

  async buildDeploy(input: DeployInput): Promise<Unsigned> {
    const contractId = this.next("C");
    const unsigned = this.defer(input.signer, () => {
      this.keepBehind(contractId);
      this.escrows.set(contractId, {
        contractId,
        engagementId: input.engagementId,
        balance: "0",
        milestones: [
          blank(0, input.closeMilestone.description, input.closeMilestone.amount, input.roles.funder),
        ],
        roles: input.roles,
      });
      return contractId;
    });
    return this.predictDeploy ? { ...unsigned, contractId } : unsigned;
  }

  async buildFund(contractId: string, signer: string, amount: string, roles: CampaignRoles): Promise<Unsigned> {
    assertCampaignRoles(this.state(contractId).roles, roles);
    return this.defer(signer, () => {
      const s = this.changing(contractId);
      s.balance = addAmounts(s.balance, amount);
      return undefined;
    });
  }


  async buildRelease(contractId: string, releaseSigner: string, idx: number[]): Promise<Unsigned[]> {
    return idx.map((i) =>
      this.defer(releaseSigner, () => {
        const s = this.changing(contractId);
        if (releaseSigner !== (s.roles.releaseSigner ?? s.roles.funder)) throw new Error("not a release signer");
        const m = this.milestone(s, i);
        if (!m.approved || m.released || m.disputed || m.resolved) throw new Error(`milestone ${i} not releasable`);
        s.balance = subAmounts(s.balance, m.amount);
        m.released = true;
        return undefined;
      }, i, { contractId, call: { kind: "release", index: i } }),
    );
  }

  async buildDispute(contractId: string, signer: string, idx: number[]): Promise<Unsigned[]> {
    return idx.map((i) =>
      this.defer(signer, () => {
        const s = this.changing(contractId);
        const r = s.roles;
        if (signer === r.disputeResolver) throw new Error("the dispute resolver cannot raise a dispute");
        const m = this.milestone(s, i);
        // The milestone's own receiver may dispute it too: a winner can.
        if (![r.approver ?? r.platformOps, r.platformOps, r.platformAdmin, r.releaseSigner ?? r.funder, m.receiver].includes(signer)) {
          throw new Error("signer may not dispute this milestone");
        }
        if (m.released || m.resolved) throw new Error(`milestone ${i} is terminal`);
        if (m.disputed) throw new Error(`milestone ${i} is already in dispute`);
        m.disputed = true;
        return undefined;
      }, i, { contractId, call: { kind: "dispute", index: i } }),
    );
  }

  async buildResolve(
    contractId: string,
    disputeResolver: string,
    i: number,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned> {
    return this.defer(disputeResolver, () => {
      const s = this.changing(contractId);
      if (disputeResolver !== s.roles.disputeResolver) throw new Error("not the dispute resolver");
      const m = this.milestone(s, i);
      if (!m.disputed || m.resolved) throw new Error(`milestone ${i} not disputed`);
      let total = "0";
      for (const d of distributions) total = addAmounts(total, d.amount);
      if (toStroops(total) === 0n || toStroops(total) > toStroops(m.amount)) throw new Error("invalid distribution total");
      s.balance = subAmounts(s.balance, total);
      // As the contract writes it: a resolved milestone is no longer disputed.
      m.resolved = true;
      m.disputed = false;
      m.status = "resolved";
      return undefined;
    }, i, { contractId, call: { kind: "resolve", index: i, distributions } });
  }

  async buildWithdrawRemaining(
    contractId: string,
    disputeResolver: string,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned> {
    return this.defer(disputeResolver, () => {
      const s = this.changing(contractId);
      if (disputeResolver !== s.roles.disputeResolver) throw new Error("not the dispute resolver");
      if (!s.milestones.every((m) => m.released || m.resolved || m.disputed)) {
        throw new Error("not every milestone is fully processed");
      }
      let total = "0";
      for (const d of distributions) total = addAmounts(total, d.amount);
      if (toStroops(total) === 0n || toStroops(total) > toStroops(s.balance)) throw new Error("invalid withdraw total");
      s.balance = subAmounts(s.balance, total);
      return undefined;
    }, undefined, { contractId, call: { kind: "withdraw_remaining", distributions } });
  }

  async appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles, beforeSend?: BeforeSend, check?: AppendCheck): Promise<Submitted> {
    const read = this.ledgerRead(contractId);
    assertCampaignRoles(read.roles, roles);
    if (milestones.some((m) => m.receiver === read.roles.disputeResolver)) throw new Error("receiver cannot be the dispute resolver");
    assertNotAppended(read.milestones, milestones);
    check?.(read);
    // The update carries every milestone read now and the new ones; the contract refuses it once the escrow holds others.
    const known = read.milestones.length;
    return this.serverSend(
      read.roles.platformAdmin,
      () => {
        const s = this.changing(contractId);
        if (s.milestones.length !== known) throw new Error("escrow properties mismatch");
        if (known + milestones.length > MAX_MILESTONES) throw new Error("too many milestones");
        for (const m of milestones) s.milestones.push(blank(s.milestones.length, m.description, m.amount, m.receiver));
      },
      beforeSend,
    );
  }

  async approveMilestones(contractId: string, idx: number[], beforeSend?: BeforeSend): Promise<Submitted[]> {
    const out: Submitted[] = [];
    for (const i of idx) {
      out.push(
        await this.serverSend(
          this.state(contractId).roles.platformOps,
          () => {
            const m = this.milestone(this.changing(contractId), i);
            if (m.approved) throw new Error(`milestone ${i} already approved`);
            m.approved = true;
          },
          beforeSend,
        ),
      );
    }
    return out;
  }

  async markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>, beforeSend?: BeforeSend): Promise<Submitted[]> {
    const out: Submitted[] = [];
    for (const u of updates) {
      out.push(
        await this.serverSend(
          this.state(contractId).roles.platformOps,
          () => {
            const m = this.milestone(this.changing(contractId), u.index);
            m.status = "completed";
            m.evidence = u.evidence;
          },
          beforeSend,
        ),
      );
    }
    return out;
  }

  async submit(signedXdr: string): Promise<Submitted> {
    this.submits += 1;
    const txHash = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET).hash().toString("hex");
    const mode = this.nextSubmit;
    if (this.pending.has(txHash)) this.nextSubmit = null;
    const contractId = this.send(txHash, mode);
    return contractId ? { txHash, contractId } : { txHash };
  }

  async getEscrow(contractId: string): Promise<EscrowState> {
    return structuredClone(this.state(contractId));
  }

  /** The same state, but for a node that is behind (`lag`). Tests that need the two reads to differ otherwise spy on one of them. */
  async readOnChain(contractId: string): Promise<OnChainEscrow> {
    return this.ledgerRead(contractId);
  }

  /** Not `readOnChain`, so that a spy on that one sees the services' reads only. */
  private ledgerRead(contractId: string): OnChainEscrow {
    const held = this.behind.get(contractId);
    let s = this.escrows.get(contractId);
    if (held && held.reads > 0) {
      held.reads -= 1;
      s = held.state;
    }
    if (!s) throw new Error(`fake escrow ${contractId} not found`);
    return { ...structuredClone(s), wasmHash: FAKE_ESCROW_CODE, token: FAKE_TOKEN, title: "", description: "", platformFee: 0, receiverMemo: 0 };
  }

  async waitUntil(seen: () => Promise<boolean>): Promise<boolean> {
    for (let asked = 0; asked < WAIT_TRIES; asked++) {
      if (await seen()) return true;
    }
    return false;
  }

  async txSucceeded(txHash: string): Promise<boolean> {
    return this.landed.has(txHash);
  }

  async txFailed(txHash: string): Promise<boolean> {
    return this.failed.has(txHash);
  }

  async usedNumber(account: string, sequence: string): Promise<UsedNumber | null> {
    return this.used.get(`${account}:${sequence}`) ?? null;
  }

  async readCall(contractId: string, txHash: string): Promise<LandedCall | null> {
    const found = this.calls.get(txHash);
    return found?.contractId === contractId ? structuredClone(found.call) : null;
  }

  /** Wallets that cannot be paid, as one that dropped its trustline; `room`: how much a wallet's trustline can still take. `"down"` makes the read fail. */
  readonly cannotReceive = new Set<string>();
  readonly room = new Map<string, string>();
  receiverRead: "normal" | "down" = "normal";
  async canReceive(address: string, amount: string): Promise<boolean> {
    if (this.receiverRead === "down") throw new Error("account read failed");
    const room = this.room.get(address);
    return !this.cannotReceive.has(address) && (room === undefined || toStroops(amount) <= toStroops(room));
  }

  /** What the signatures on the envelopes lack: tests submit them unsigned. */
  signatures: SignatureGap | null = null;
  async signatureGap(): Promise<SignatureGap | null> {
    return this.signatures;
  }

  private milestone(s: EscrowState, i: number): EscrowMilestone {
    const m = s.milestones[i];
    if (!m) throw new Error(`milestone ${i} not found`);
    return m;
  }
}

/** The real adapter refuses a fund or update naming roles the escrow does not hold; so does the fake. */
function assertCampaignRoles(held: EscrowState["roles"], want: CampaignRoles): void {
  if (held.funder !== want.funder || (held.releaseSigner ?? held.funder) !== want.releaseSigner || held.disputeResolver !== want.disputeResolver) {
    throw new Error("escrow roles are not the campaign's");
  }
}

function blank(index: number, description: string, amount: string, receiver: string): EscrowMilestone {
  return { index, description, amount, receiver, status: "pending", evidence: "", approved: false, released: false, disputed: false, resolved: false };
}
