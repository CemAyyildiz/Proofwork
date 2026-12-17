import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { addAmounts, subAmounts, toStroops } from "./amount";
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
} from "./port";

const FAKE_ESCROW_CODE = "fa".repeat(32);
const FAKE_TOKEN = "CFAKEUSDC";

/**
 * In-memory EscrowPort for unit tests. Models the v1 multi-release rules the
 * services rely on: deploy carries the close milestone, append allowed after
 * funding, approve before release, per-milestone release, withdraw-remaining
 * only when every milestone is released, resolved or disputed.
 */
export class FakeEscrow implements EscrowPort {
  readonly escrows = new Map<string, EscrowState>();
  private seq = 0;
  /** keyed by tx hash, so a signed copy of an envelope finds its action */
  private pending = new Map<string, () => string | undefined>();
  private readonly source = Keypair.random().publicKey();
  private nextSubmit: "normal" | "landed-then-throw" | "throw" | "accept-without-effect" = "normal";
  /** number of `submit` calls that reached the "network" */
  submits = 0;
  /** hashes of the transactions whose effect was applied, as a chain explorer would list them */
  readonly landed = new Set<string>();

  private next(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq.toString().padStart(4, "0")}`;
  }

  /**
   * Real, unique testnet envelopes so services can hash them like provider
   * XDRs. The payload is a manage_data op carrying a sequence number.
   */
  private defer(action: () => string | undefined, milestoneIndex?: number): Unsigned {
    const tx = new TransactionBuilder(new Account(this.source, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.manageData({ name: "fake", value: this.next("xdr") }))
      .setTimeout(0)
      .build();
    this.pending.set(tx.hash().toString("hex"), action);
    const xdr = tx.toXDR();
    return milestoneIndex === undefined ? { unsignedXdr: xdr } : { unsignedXdr: xdr, milestoneIndex };
  }

  /**
   * Shape the next `submit`: `landed-then-throw` applies the tx then rejects
   * (a timeout after landing), `throw` rejects without applying,
   * `accept-without-effect` resolves without applying (PENDING / indexer lag).
   */
  failNextSubmit(mode: "landed-then-throw" | "throw" | "accept-without-effect"): void {
    this.nextSubmit = mode;
  }

  private state(contractId: string): EscrowState {
    const s = this.escrows.get(contractId);
    if (!s) throw new Error(`fake escrow ${contractId} not found`);
    return s;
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
    const unsigned = this.defer(() => {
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

  async buildFund(contractId: string, _signer: string, amount: string, roles: CampaignRoles): Promise<Unsigned> {
    assertCampaignRoles(this.state(contractId).roles, roles);
    return this.defer(() => {
      const s = this.state(contractId);
      s.balance = addAmounts(s.balance, amount);
      return undefined;
    });
  }


  async buildRelease(contractId: string, releaseSigner: string, idx: number[]): Promise<Unsigned[]> {
    return idx.map((i) =>
      this.defer(() => {
        const s = this.state(contractId);
        if (releaseSigner !== (s.roles.releaseSigner ?? s.roles.funder)) throw new Error("not a release signer");
        const m = this.milestone(s, i);
        if (!m.approved || m.released || m.disputed) throw new Error(`milestone ${i} not releasable`);
        s.balance = subAmounts(s.balance, m.amount);
        m.released = true;
        return undefined;
      }, i),
    );
  }

  async buildDispute(contractId: string, signer: string, idx: number[]): Promise<Unsigned[]> {
    return idx.map((i) =>
      this.defer(() => {
        const s = this.state(contractId);
        if (signer === s.roles.disputeResolver) throw new Error("disputeResolver cannot raise a dispute");
        const m = this.milestone(s, i);
        if (m.released || m.resolved) throw new Error(`milestone ${i} is terminal`);
        m.disputed = true;
        return undefined;
      }, i),
    );
  }

  async buildResolve(
    contractId: string,
    _dr: string,
    i: number,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned> {
    return this.defer(() => {
      const s = this.state(contractId);
      const m = this.milestone(s, i);
      if (!m.disputed || m.resolved) throw new Error(`milestone ${i} not disputed`);
      let total = "0";
      for (const d of distributions) total = addAmounts(total, d.amount);
      if (toStroops(total) > toStroops(m.amount)) throw new Error("distributions exceed milestone amount");
      s.balance = subAmounts(s.balance, total);
      m.resolved = true;
      return undefined;
    }, i);
  }

  async buildWithdrawRemaining(
    contractId: string,
    _dr: string,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned> {
    return this.defer(() => {
      const s = this.state(contractId);
      if (!s.milestones.every((m) => m.released || m.resolved || m.disputed)) {
        throw new Error("not every milestone is fully processed");
      }
      let total = "0";
      for (const d of distributions) total = addAmounts(total, d.amount);
      if (toStroops(total) === 0n || toStroops(total) > toStroops(s.balance)) throw new Error("invalid withdraw total");
      s.balance = subAmounts(s.balance, total);
      return undefined;
    });
  }

  async appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles): Promise<Submitted> {
    const s = this.state(contractId);
    assertCampaignRoles(s.roles, roles);
    for (const m of milestones) {
      if (m.receiver === s.roles.disputeResolver) throw new Error("receiver cannot be the dispute resolver");
      s.milestones.push(blank(s.milestones.length, m.description, m.amount, m.receiver));
    }
    return { txHash: this.next("tx") };
  }

  async approveMilestones(contractId: string, idx: number[]): Promise<Submitted[]> {
    const s = this.state(contractId);
    return idx.map((i) => {
      const m = this.milestone(s, i);
      if (m.approved) throw new Error(`milestone ${i} already approved`);
      m.approved = true;
      return { txHash: this.next("tx") };
    });
  }

  async markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>): Promise<Submitted[]> {
    const s = this.state(contractId);
    return updates.map((u) => {
      const m = this.milestone(s, u.index);
      m.status = "completed";
      m.evidence = u.evidence;
      return { txHash: this.next("tx") };
    });
  }

  async submit(signedXdr: string): Promise<Submitted> {
    this.submits += 1;
    const txHash = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET).hash().toString("hex");
    const action = this.pending.get(txHash);
    if (!action) throw new Error("unknown xdr");
    const mode = this.nextSubmit;
    this.nextSubmit = "normal";
    if (mode === "throw") throw new Error("send-transaction timed out");
    if (mode === "accept-without-effect") return { txHash };
    this.pending.delete(txHash);
    const contractId = action();
    this.landed.add(txHash);
    if (mode === "landed-then-throw") throw new Error("send-transaction timed out");
    return contractId ? { txHash, contractId } : { txHash };
  }

  async getEscrow(contractId: string): Promise<EscrowState> {
    return structuredClone(this.state(contractId));
  }

  /** The same state: the fake has one ledger. Tests that need the two reads to differ spy on one of them. */
  async readOnChain(contractId: string): Promise<OnChainEscrow> {
    const s = structuredClone(this.state(contractId));
    return { ...s, wasmHash: FAKE_ESCROW_CODE, token: FAKE_TOKEN, title: "", description: "", platformFee: 0, receiverMemo: 0 };
  }

  async txSucceeded(txHash: string): Promise<boolean> {
    return this.landed.has(txHash);
  }

  /** Wallets that cannot be paid, as one that dropped its trustline; `"down"` makes the read fail. */
  readonly cannotReceive = new Set<string>();
  receiverRead: "normal" | "down" = "normal";
  async canReceive(address: string): Promise<boolean> {
    if (this.receiverRead === "down") throw new Error("account read failed");
    return !this.cannotReceive.has(address);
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
