import type { LandedOptions, UsedNumber } from "./horizon";
import type { SignatureGap } from "./signatures";
import type { EscrowCallRead } from "./xdr-guard";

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
  /** Its first word is the submission's short id. */
  description: string;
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

/** What a transaction already on chain did to an escrow, and when its ledger closed. */
export type LandedCall = EscrowCallRead & { at: Date };

export interface Submitted {
  txHash: string;
  contractId?: string;
}

/**
 * Told the hash of a transaction the platform signs itself, before it is
 * sent. The send waits for it and is not made when it throws, so a
 * transaction whose reply is lost can always be looked up. Told once more, of
 * another hash, when the transaction has to be built again.
 */
export type BeforeSend = (txHash: string, maxTime: number | null) => Promise<void>;

/**
 * Looks at the escrow as it was read for an append, right before that one is
 * built, and throws to stop it. An earlier append whose reply was lost may
 * have landed since the caller read the escrow itself.
 */
export type AppendCheck = (current: EscrowState) => void;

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

  /**
   * platform-signed: append per-submission milestones after funding; the
   * update must keep `roles`. Refuses (CONFLICT) a submission the escrow
   * already has a milestone for (`assertNotAppended`).
   */
  appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles, beforeSend?: BeforeSend, check?: AppendCheck): Promise<Submitted>;
  /** platform-signed: mark milestones delivered with the submission URL as evidence */
  markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>, beforeSend?: BeforeSend): Promise<Submitted[]>;
  /** platform-signed: approve milestones (rubric PASS + funder selection); moves no money */
  approveMilestones(contractId: string, milestoneIndexes: number[], beforeSend?: BeforeSend): Promise<Submitted[]>;

  submit(signedXdr: string): Promise<Submitted>;
  /** The provider's view of the escrow: for display only, never for a check that guards money. */
  getEscrow(contractId: string): Promise<EscrowState>;
  /** The escrow as the ledger holds it, read without the provider: for every check that guards money. */
  readOnChain(contractId: string): Promise<OnChainEscrow>;
  /**
   * True only when the network reports this transaction as successful. An
   * escrow state that matches is not enough to record a hash: another
   * transaction may have caused it. False only from a network view that is
   * current; throws when nobody could say.
   */
  txSucceeded(txHash: string, o?: LandedOptions): Promise<boolean>;
  /**
   * True only when a ledger holds this transaction as failed. That is its
   * end: its sequence number is used, so no later ledger takes it. False when
   * it succeeded or is not known; throws when nobody could say.
   */
  txFailed(txHash: string): Promise<boolean>;
  /**
   * The transaction that used up a sequence number of `account`, null while
   * the network shows none. A number is used once, so any other transaction
   * that carries it can never land. Throws when nobody could say.
   */
  usedNumber(account: string, sequence: string): Promise<UsedNumber | null>;
  /**
   * What the transaction `txHash` did to this escrow, read from the
   * transaction itself: for recording a release, a resolution or a withdrawal
   * the app did not send. Null when the network reports no successful
   * transaction with this hash that made one of these calls on this escrow;
   * throws when nobody could say.
   */
  readCall(contractId: string, txHash: string): Promise<LandedCall | null>;
  /**
   * Asks `seen` until it answers true, for about 15 seconds; false when it
   * never does. For the effect of a transaction that is known to have landed:
   * a node of the RPC pool can show a ledger seconds after Horizon does. What
   * `seen` throws passes through.
   */
  waitUntil(seen: () => Promise<boolean>): Promise<boolean>;
  /**
   * True when `address` can take `amount` of the escrow's asset now: the
   * account exists and holds an authorized trustline with room for it. A
   * release to any other account fails on chain, and a milestone that cannot
   * be released keeps its campaign from closing. Throws when the network gives
   * no answer.
   */
  canReceive(address: string, amount: string): Promise<boolean>;
  /**
   * What the signatures on a signed envelope lack for the account that sends
   * it, null when they are enough or nobody can tell. Asked after a refusal,
   * to name its cause: `submit` sends whatever was signed. Throws when the
   * network gives no answer.
   */
  signatureGap(signedXdr: string): Promise<SignatureGap | null>;
}
