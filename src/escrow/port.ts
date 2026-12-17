/**
 * Vendor-neutral escrow boundary (AD-8). Services depend on this interface;
 * only `trustless-work/` knows the provider's API. Two kinds of operation:
 *
 *   build*  — return unsigned XDRs for a *user* wallet to sign (funder,
 *             dispute resolver). The caller signs client-side and passes each
 *             result to `submit`. One XDR per milestone: v1 is per-milestone.
 *   server  — operations the platform signs itself with a server key
 *             (append milestones, mark delivered). They submit internally.
 *
 * Amounts are decimal strings ("10.5"), never floats, at this boundary.
 */

export interface EscrowRoles {
  funder: string; // campaign creator and remainder recipient
  /** On-chain releaseSigner. Legacy campaigns omit it and use `funder`. */
  releaseSigner?: string;
  /** On-chain approver. Legacy campaigns omit it and use `platformOps`. */
  approver?: string;
  platformAdmin: string; // platformAddress: appends milestones, receives (zero) fee
  platformOps: string; // serviceProvider + approver: marks delivered and records rubric approval
  disputeResolver: string;
}

/**
 * The roles one campaign's escrow must hold, from the campaign row. The
 * platform roles (platform, service provider, approver) are the adapter's own
 * configured keys, so the caller does not name them.
 */
export interface CampaignRoles {
  funder: string;
  releaseSigner: string;
  disputeResolver: string;
}

export interface DeployInput {
  engagementId: string; // campaign slug
  title: string;
  description: string;
  roles: EscrowRoles;
  signer: string; // funder public key
  /**
   * v1 requires at least one milestone at deploy. This one is the campaign's
   * "close" milestone: receiver = funder, minimal amount, disputed at the
   * deadline so the remainder sweep precondition holds.
   */
  closeMilestone: { description: string; amount: string };
}

export interface MilestoneInput {
  description: string; // submission short id + url
  amount: string;
  receiver: string; // contributor public key
}

export interface EscrowMilestone {
  index: number;
  description: string;
  amount: string;
  receiver: string;
  status: string;
  evidence: string;
  approved: boolean;
  released: boolean;
  disputed: boolean;
  resolved: boolean;
}

export interface EscrowState {
  contractId: string;
  engagementId: string;
  balance: string;
  milestones: EscrowMilestone[];
  roles: EscrowRoles;
}

/**
 * The escrow as its own contract stores it, read from the ledger and not from
 * the provider (`chain-read.ts`). `balance` is its balance of the
 * configured USDC.
 */
export interface OnChainEscrow extends EscrowState {
  /** The wasm hash of the code the escrow runs. */
  wasmHash: string;
  /** The token contract of its trustline. */
  token: string;
  title: string;
  description: string;
  platformFee: number;
  receiverMemo: number;
}

export interface Unsigned {
  unsignedXdr: string;
  /** which milestone this XDR acts on, when applicable */
  milestoneIndex?: number;
  /**
   * Deploy only: the escrow contract this transaction creates, read from the
   * transaction itself, so a deploy whose reply is lost can still be found.
   */
  contractId?: string;
}

export interface Submitted {
  txHash: string;
  contractId?: string;
}

export interface EscrowPort {
  buildDeploy(input: DeployInput): Promise<Unsigned>;
  /** `roles` must be the ones the escrow holds; a fund naming others is refused. */
  buildFund(contractId: string, signer: string, amount: string, roles: CampaignRoles): Promise<Unsigned>;
  buildRelease(contractId: string, releaseSigner: string, milestoneIndexes: number[]): Promise<Unsigned[]>;
  buildDispute(contractId: string, signer: string, milestoneIndexes: number[]): Promise<Unsigned[]>;
  buildResolve(
    contractId: string,
    disputeResolver: string,
    milestoneIndex: number,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned>;
  buildWithdrawRemaining(
    contractId: string,
    disputeResolver: string,
    distributions: Array<{ address: string; amount: string }>,
  ): Promise<Unsigned>;

  /** platform-signed: append per-submission milestones after funding; the update must keep `roles` */
  appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles): Promise<Submitted>;
  /** platform-signed: mark milestones delivered with the submission URL as evidence */
  markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>): Promise<Submitted[]>;
  /** platform-signed: approve milestones (rubric PASS + funder selection); moves no money */
  approveMilestones(contractId: string, milestoneIndexes: number[]): Promise<Submitted[]>;

  submit(signedXdr: string): Promise<Submitted>;
  /** The provider's view of the escrow: for display only, never for a check that guards money. */
  getEscrow(contractId: string): Promise<EscrowState>;
  /** The escrow as the ledger holds it, read without the provider: for every check that guards money. */
  readOnChain(contractId: string): Promise<OnChainEscrow>;
  /**
   * True only when the network reports this transaction as successful. An
   * escrow state that matches is not enough to record a hash: another
   * transaction may have caused it.
   */
  txSucceeded(txHash: string): Promise<boolean>;
  /**
   * True when `address` can be paid from an escrow now: the account exists and
   * holds an authorized trustline for the escrow's asset. A release to any
   * other account fails on chain, and a milestone that cannot be released
   * keeps its campaign from closing. Throws when the network gives no answer.
   */
  canReceive(address: string): Promise<boolean>;
}
