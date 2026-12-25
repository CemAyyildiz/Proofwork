import type { Campaign, EscrowOp, Payout, Submission } from "@/db/schema";
import { addAmounts, ESCROW_DUST_STROOPS, fromStroops, toStroops } from "@/escrow/amount";
import { filledRefusal, goLiveRefusal } from "./go-live";

/**
 * Where a campaign stands. Derived from chain-confirmed columns only
 * (`escrow_contract_id`, `funded_at`, `closed_at` and `remainder_tx_hash` are
 * each written after their transaction confirmed) plus submission and payout
 * counts:
 *
 *   draft → awaiting_funding → open → reviewing_and_paying ⇄ ready_to_close
 *         → closed_awaiting_return → settled
 *
 * `abandoned` is a deployed campaign given up before any budget went in. One
 * whose escrow held somebody's money all the same is closed on chain instead,
 * and then waits for the return like a funded one.
 *
 * A closed campaign that leaves less than a cent (`nothingLeft`) has nothing
 * to return: it is `settled` without a remainder transaction.
 */
export type CampaignStage =
  | "draft"
  | "awaiting_funding"
  | "open"
  | "reviewing_and_paying"
  | "ready_to_close"
  | "closed_awaiting_return"
  | "settled"
  | "abandoned";

export type StageFields = Pick<Campaign, "escrowContractId" | "fundedAt" | "closedAt" | "remainderTxHash" | "deadlineAt" | "budget">;

/** What a campaign's own escrow transactions say about its money, beside its payouts. Amounts are USDC decimal strings. */
export interface EscrowFacts {
  /** What settled disputes sent to anybody but the contributor: it left the escrow and paid nobody's post. */
  elsewhere: string;
  /** The close is on the escrow and not only in the app's records, so what the escrow holds goes back by a return. */
  closedOnChain: boolean;
  /**
   * What goes back to the funder: what the escrow held once it showed the close, and after the return what that took out
   * of it. Null when the escrow could not be read at the close, and on a campaign closed before this was kept. Before
   * the close only where a page read the escrow (`withUnrecorded`).
   */
  held: string | null;
  /**
   * The deploy or the fund this campaign waits for, or its close, went to the
   * network and is not recorded: only another press of its button finds out
   * what became of it.
   */
  sent: "deploy" | "fund" | "close" | null;
}

export const NO_ESCROW_FACTS: EscrowFacts = { elsewhere: "0", closedOnChain: false, held: null, sent: null };

/**
 * A transaction of this step went to the network and nobody here knows yet
 * what became of it: its last one, or one before it that was not looked up
 * since (`OpPayload` in escrow-ops.ts). Of a confirmed one only the campaign's
 * own record can still be missing.
 */
export function stepSent({ status, payload }: Pick<EscrowOp, "status" | "payload">): boolean {
  const { earlier = [], lookedUp } = payload as { earlier?: { handed?: true }[]; lookedUp?: true };
  return status === "submitted" || status === "confirmed" || (!lookedUp && earlier.some((a) => !a.handed));
}

/** `EscrowFacts` from a campaign's escrow ops. A close, a settlement or a return counts once it is confirmed. */
export function escrowFacts(ops: readonly Pick<EscrowOp, "kind" | "status" | "payload">[], c: Pick<Campaign, "escrowContractId" | "fundedAt" | "closedAt">): EscrowFacts {
  const facts = { ...NO_ESCROW_FACTS };
  let returned: string | null = null;
  const waitsFor = c.fundedAt || c.closedAt ? null : c.escrowContractId ? "fund" : "deploy";
  for (const op of ops) {
    const { kind, status, payload } = op;
    if (stepSent(op)) {
      if (kind === "dispute" && !c.closedAt) facts.sent = "close";
      // A close comes after them, so that is what is left to find out.
      else if (kind === waitsFor && facts.sent === null) facts.sent = waitsFor;
    }
    if (status !== "confirmed") continue;
    if (kind === "dispute") {
      facts.closedOnChain = true;
      if (typeof payload["held"] === "string") facts.held = payload["held"];
    }
    if (kind === "resolve" && typeof payload["elsewhere"] === "string") facts.elsewhere = addAmounts(facts.elsewhere, payload["elsewhere"]);
    if (kind === "withdraw_remaining" && typeof payload["amount"] === "string") returned = payload["amount"];
  }
  return { ...facts, held: returned ?? facts.held };
}

/** What the funder's table and the list count, per campaign. Amounts are USDC decimal strings. */
export interface SubmissionCounts {
  total: number;
  /** pending or appealed: a reviewer still has to decide. */
  inReview: number;
  /** Passed the rubric, not yet approved on chain (no payout, or one stopped before approval). */
  readyToPay: number;
  /** Of `readyToPay`: a payout run started on chain and stopped before approval. Approving again finishes it. */
  unfinished: number;
  /** Approved on chain, waiting for the funder's release signature. */
  awaitingSignature: number;
  /** Payouts that can still be made: `awaitingSignature` and `readyToPay`, on a winner campaign no more passes than it has free places. */
  payable: number;
  /** Passes that will not be paid: the campaign closed without paying them, every place went to another post, or a dispute was settled without them (`failed`). */
  unpaid: number;
  /** Of `unpaid`: payouts a dispute settled on the escrow without paying the contributor (`failed`). Each has used up its place, or its reward. */
  lost: number;
  /** Payouts that are over on the escrow and still open in the records (`payoutState`). They wait for nobody, and each has used up its place, or its reward. */
  unrecorded: number;
  paid: number;
  rejected: number;
  /** Sent in, but never judged and no longer waited for: a sealed review that can no longer happen. */
  unreviewed: number;
  /** Passes without a payout that can be given none now: their contributor's wallet is blocked, or the funder's own (`paused`). */
  blocked: number;
  /** Sum of released payouts. */
  paidAmount: string;
  /** The operator blocked the funder's wallet: the campaign cannot start, takes no posts and gives no new prize while that lasts. */
  paused: boolean;
  /** The funder's wallet no longer has the funder role: an unfunded campaign cannot start without it. Not counted here: set by whoever knows the roles. */
  revoked?: true;
  /** The site's own dispute resolver key, where it has one: an unfunded campaign that names another cannot start. Set by whoever knows the settings. */
  resolver?: string | null;
  /** What the escrow of an unfunded campaign holds, where that is its budget and no fund of its own put it there: it gets no other (`filledRefusal`). Set by a page that read the escrow. */
  filled?: string;
  escrow: EscrowFacts;
}

/** Where a payout stands: its recorded step, or `unrecorded` when it is over and the records do not say how. */
export type PayoutState = Payout["status"] | "unrecorded";

/**
 * `over`: nothing can be paid from its milestone any more, whatever its
 * recorded step. The escrow shows it as released or settled, or the campaign
 * is closed or its close was sent: a close is taken only once that is so for
 * every payout.
 */
export function payoutState(status: PayoutState, over: boolean): PayoutState {
  return over && status !== "released" && status !== "failed" ? "unrecorded" : status;
}

/** What a page says of `n` payouts that are over and not recorded. `prizes`: of a winner campaign. */
export function unrecordedLine(n: number, prizes: boolean): string {
  const what = `${n} ${prizes ? "prize" : "payout"}${n === 1 ? " was" : "s were"}`;
  return `${what} already released or settled on the escrow, and ${n === 1 ? "its transaction is" : "their transactions are"} not recorded here.`;
}

export interface CountRow {
  status: Submission["status"];
  payoutStatus: PayoutState | null;
  payoutAmount: string | null;
  /** A founder-sealed submission nobody can review any more (`sealedReviewLapsed`): it stops holding the campaign up. */
  reviewLapsed?: boolean;
  /** The operator blocked its contributor's wallet: it can be given no new prize. A payout already started goes on. */
  blocked?: boolean;
}

/** Still waits for a reviewer's decision. */
export function isInReview(r: Pick<CountRow, "status" | "reviewLapsed">): boolean {
  return (r.status === "pending" || r.status === "appealed") && r.reviewLapsed !== true;
}

/** Payout states that approving again resumes: the server finishes them from chain state. */
const RESUMABLE: ReadonlySet<PayoutState | null> = new Set([null, "milestone_added", "delivered"]);

/** True when the funder can select this submission to approve for payout. */
export function isReadyToPay(r: Pick<CountRow, "status" | "payoutStatus">): boolean {
  return r.status === "decided" && RESUMABLE.has(r.payoutStatus);
}

/**
 * How a winner campaign's passes count, from `winnerWindow`: how many places
 * its prize list has, and whether the funder may give them yet (only after
 * the deadline). Null for a legacy per-post campaign.
 */
export interface WinnerWindow {
  places: number;
  picking: boolean;
}

export function winnerWindow(c: Pick<Campaign, "prizes" | "deadlineAt">, now: Date): WinnerWindow | null {
  return c.prizes === null ? null : { places: c.prizes.length, picking: deadlinePassed(c, now) };
}

/** The places of a contest that no post holds. A prize that was started, approved, paid or lost in a dispute holds its place for good. */
export function placesFree(prizes: readonly string[], n: Pick<SubmissionCounts, "paid" | "awaitingSignature" | "unfinished" | "lost" | "unrecorded">): number {
  return Math.max(0, prizes.length - n.paid - n.awaitingSignature - n.unfinished - n.lost - n.unrecorded);
}

/**
 * On a winner campaign a pass with no payout yet is ready to pay only while
 * the funder can give it a place: after the deadline, once no submission is
 * in review any more (the server refuses places until then), with a place
 * still free. Until then the funder is not asked to pick, and once every
 * place is given the passes left over are not selected. A payout already
 * started counts as before, whatever the window.
 *
 * A closed campaign approves nothing more (`closed`), nor does one whose
 * close was sent and is not recorded here: a pass it left over was not paid
 * and never reads as ready, and a payout still open in the records is over
 * (`payoutState`). A payout whose dispute was settled on the escrow without
 * paying it (`failed`) never reads as ready either, closed or not, nor does a
 * pass that a block keeps from any new prize: neither waits on the funder.
 */
export function countSubmissions(
  rows: readonly CountRow[],
  winners: WinnerWindow | null = null,
  closed = false,
  { paused = false, escrow = NO_ESCROW_FACTS }: Partial<Pick<SubmissionCounts, "paused" | "escrow">> = {},
): SubmissionCounts {
  let paidAmount = "0";
  const counts = { total: rows.length, inReview: rows.filter(isInReview).length, readyToPay: 0, unfinished: 0, awaitingSignature: 0, payable: 0, unpaid: 0, lost: 0, unrecorded: 0, paid: 0, rejected: 0, unreviewed: 0, blocked: 0 };
  const placesFree = winners ? winners.places - rows.filter((r) => r.payoutStatus !== null).length : 0;
  const pickable = winners === null || (winners.picking && counts.inReview === 0);
  const shut = closed || escrow.sent === "close";
  /** Nothing can be given to a pass without a payout any more. */
  const over = shut || (winners !== null && winners.picking && placesFree <= 0);
  /** Passes without a payout that the funder can still approve. */
  let fresh = 0;
  for (const r of rows) {
    if (r.status === "rejected") counts.rejected += 1;
    else if (r.reviewLapsed && (r.status === "pending" || r.status === "appealed")) counts.unreviewed += 1;
    const payout = r.payoutStatus && payoutState(r.payoutStatus, shut);
    if (payout === "released") {
      counts.paid += 1;
      if (r.payoutAmount) paidAmount = addAmounts(paidAmount, r.payoutAmount);
    } else if (payout === "unrecorded") {
      counts.unrecorded += 1;
    } else if (payout === "approved") {
      counts.awaitingSignature += 1;
    } else if (payout === "failed") {
      counts.unpaid += 1;
      counts.lost += 1;
    } else if (isReadyToPay(r)) {
      if (r.payoutStatus !== null) {
        counts.readyToPay += 1;
        counts.unfinished += 1;
      } else if (over) {
        counts.unpaid += 1;
      } else if (paused || r.blocked === true) {
        counts.blocked += 1;
      } else if (pickable) {
        counts.readyToPay += 1;
        fresh += 1;
      }
    }
  }
  counts.payable = counts.awaitingSignature + counts.readyToPay - fresh + (winners ? Math.min(fresh, Math.max(0, placesFree)) : fresh);
  return { ...counts, paidAmount, paused, escrow };
}

export const NO_SUBMISSIONS: SubmissionCounts = countSubmissions([]);

/** The counts of an open campaign whose escrow was read: payouts with these recorded steps are over on it, and it holds `held`. */
export function withUnrecorded(counts: SubmissionCounts, over: readonly Payout["status"][], held: string): SubmissionCounts {
  const approved = over.filter((status) => status === "approved").length;
  const started = over.length - approved;
  return {
    ...counts,
    awaitingSignature: counts.awaitingSignature - approved,
    readyToPay: counts.readyToPay - started,
    unfinished: counts.unfinished - started,
    payable: counts.payable - over.length,
    unrecorded: counts.unrecorded + over.length,
    escrow: { ...counts.escrow, held },
  };
}

/** Something still waits on review, approval or release. */
function pending(c: SubmissionCounts): boolean {
  return c.inReview > 0 || c.readyToPay > 0 || c.awaitingSignature > 0;
}

/** True once submissions are shut by the deadline (at the deadline itself included). */
export function deadlinePassed(c: Pick<Campaign, "deadlineAt">, now: Date): boolean {
  return c.deadlineAt.getTime() <= now.getTime();
}

/** Why an unfunded campaign gets no deploy or fund any more, whatever its deadline: a rule came to refuse it, or its escrow is full. */
const barredBy = (c: Parameters<typeof goLiveRefusal>[0], { resolver = null, filled }: Pick<SubmissionCounts, "resolver" | "filled">): string | null =>
  goLiveRefusal(c, resolver) ?? (filled === undefined ? null : filledRefusal(filled));

/** A campaign that has no budget and gets none any more: it was closed, its deadline passed, or it is barred. A fund that was sent before can still turn up. */
export function tooLateToFund(c: Pick<Campaign, "fundedAt" | "closedAt" | "deadlineAt"> & Parameters<typeof goLiveRefusal>[0], counts: Pick<SubmissionCounts, "resolver" | "filled">, now: Date): boolean {
  return c.fundedAt === null && (c.closedAt !== null || deadlinePassed(c, now) || barredBy(c, counts) !== null);
}

type MoneyCounts = Pick<SubmissionCounts, "paidAmount" | "escrow">;
type Budgeted = Pick<Campaign, "budget" | "fundedAt">;

/** What the records say went out of the budget: paid to contributors, or sent to somebody else when a dispute was settled. */
const spent = (m: MoneyCounts) => toStroops(m.paidAmount) + toStroops(m.escrow.elsewhere);

/**
 * What is left of a campaign's money, a decimal string never below zero: what
 * the escrow was seen to hold (`held`), which counts money that was never part
 * of the budget too; where that is not known, the budget less what went out of
 * it. It is the same figure once it is returned.
 */
export function leftOver(c: Budgeted, m: MoneyCounts): string {
  if (m.escrow.held !== null) return m.escrow.held;
  const left = (c.fundedAt ? toStroops(c.budget) : 0n) - spent(m);
  return fromStroops(left > 0n ? left : 0n);
}

/**
 * A close leaves less than a cent (equal prizes rarely divide a budget to the
 * last stroop), so there is nothing to return. The escrow has to have been
 * empty by then and the records have to say where the budget went: an empty
 * escrow they cannot explain is a transaction nobody recorded yet.
 */
export function nothingLeft(c: Budgeted, m: MoneyCounts): boolean {
  if (m.escrow.held !== null && toStroops(m.escrow.held) >= ESCROW_DUST_STROOPS) return false;
  if (!c.fundedAt) return m.escrow.held !== null;
  const out = spent(m);
  return out > 0n && toStroops(c.budget) - out < ESCROW_DUST_STROOPS;
}

export function campaignStage(c: StageFields, counts: SubmissionCounts, now: Date): CampaignStage {
  if (c.closedAt) {
    if (c.remainderTxHash) return "settled";
    if (!c.fundedAt && !counts.escrow.closedOnChain) return "abandoned";
    if (!nothingLeft(c, counts)) return "closed_awaiting_return";
    return c.fundedAt ? "settled" : "abandoned";
  }
  if (!c.fundedAt) return c.escrowContractId ? "awaiting_funding" : "draft";
  if (!deadlinePassed(c, now)) return "open";
  return pending(counts) ? "reviewing_and_paying" : "ready_to_close";
}

/** Whose move it is. Null when nothing waits on anyone. */
export type StepOwner = "funder" | "reviewer" | "contributors" | "resolver";

export type StepKind =
  | "deploy"
  | "fund"
  /** A draft or unfunded campaign past its deadline: it is not nudged to deploy or fund. */
  | "expired"
  /** A draft or unfunded campaign that a rule for new ones came to refuse, or whose escrow is full (`barredBy`): it is no longer deployed or funded. */
  | "barred"
  /** The funder's wallet is blocked: nothing new can start until that ends. */
  | "paused"
  /** The funder lost the funder role before the campaign was funded: a new deploy or fund needs it. */
  | "revoked"
  | "release"
  | "approve"
  | "review"
  | "share"
  | "collect"
  | "close"
  | "remainder"
  | "done";

export interface NextStep {
  kind: StepKind;
  /** Submissions the step covers, for release, approve and review. */
  count?: number;
  owner: StepOwner | null;
  /** Barred only: the refusal the server would give, without a full stop. */
  why?: string;
  /** Deploy, fund and close only: its transaction went out already (`EscrowFacts.sent`), so the next press looks that one up. */
  sent?: true;
  /** Approve only: every payout it covers was already started on chain, so there is nothing to choose, only to finish. */
  finish?: true;
  /** Review only: a pass can be given no prize after it, because every place is given or the funder's wallet is blocked. */
  noPrize?: true;
}

/**
 * The one next step and whose it is. Payouts come before review: approved
 * money waits on the funder alone. A winner campaign's passes are no payouts
 * yet while a post is in review (`countSubmissions`), so the review comes first.
 * No reviewer sees the posts of a founder-sealed campaign (`reviewableBy`):
 * its funder opens the sealed round of each.
 * A step whose transaction was sent and is not recorded comes before them all,
 * whatever the deadline, a block or a lost role says: those stop a new
 * transaction, not the look-up of one that went out. While that is a close, the
 * campaign takes no post and gives no prize (`closeInFlight`).
 */
export function nextStep(
  stage: CampaignStage,
  c: Pick<Campaign, "deadlineAt" | "prizes" | "budget" | "rewardAmount" | "founderSealedReview" | "disputeResolverPubkey">,
  counts: SubmissionCounts,
  now: Date,
): NextStep {
  if (counts.escrow.sent) return { kind: counts.escrow.sent, owner: "funder", sent: true };
  switch (stage) {
    case "draft":
    case "awaiting_funding": {
      if (deadlinePassed(c, now)) return { kind: "expired", owner: null };
      const why = barredBy(c, counts);
      if (why) return { kind: "barred", owner: null, why };
      if (counts.paused) return { kind: "paused", owner: null };
      if (counts.revoked) return { kind: "revoked", owner: null };
      return { kind: stage === "draft" ? "deploy" : "fund", owner: "funder" };
    }
    case "closed_awaiting_return":
      return { kind: "remainder", owner: "resolver" };
    case "settled":
    case "abandoned":
      return { kind: "done", owner: null };
    case "ready_to_close":
      return { kind: "close", owner: "funder" };
    case "open":
    case "reviewing_and_paying":
      if (counts.awaitingSignature > 0) return { kind: "release", count: counts.awaitingSignature, owner: "funder" };
      if (counts.readyToPay > 0) return { kind: "approve", count: counts.readyToPay, owner: "funder", ...(counts.unfinished === counts.readyToPay ? { finish: true as const } : {}) };
      if (counts.inReview > 0) {
        const noPrize = counts.paused || (c.prizes !== null && placesFree(c.prizes, counts) === 0);
        return { kind: "review", count: counts.inReview, owner: c.founderSealedReview ? "funder" : "reviewer", ...(noPrize ? { noPrize: true as const } : {}) };
      }
      if (counts.paused) return { kind: "paused", owner: null };
      return { kind: counts.total === 0 ? "share" : "collect", owner: "contributors" };
  }
}

/**
 * Why Close is not available yet, in the order the funder has to clear them.
 * Mirrors the server's close guard: a live payout lease, submissions in
 * review, and payouts started but not released. Passes the funder chose not
 * to pay do not block; their money comes back with the remainder. Nor does
 * anything block a close that was sent: pressing Close looks that one up.
 */
export type CloseBlocker =
  /** A winner campaign with submissions, before its deadline: its prize pool stays until places can be given. */
  | { kind: "deadline" }
  | { kind: "lease" }
  | { kind: "review"; count: number }
  | { kind: "unfinished"; count: number }
  | { kind: "release"; count: number };

const CLOSABLE: ReadonlySet<CampaignStage> = new Set(["open", "reviewing_and_paying", "ready_to_close"]);

export function closeBlockers(
  stage: CampaignStage,
  c: Pick<Campaign, "payoutLockUntil"> & Partial<Pick<Campaign, "prizes" | "deadlineAt">>,
  counts: SubmissionCounts,
  now: Date,
): CloseBlocker[] {
  if (!CLOSABLE.has(stage) || counts.escrow.sent === "close") return [];
  const out: CloseBlocker[] = [];
  // With no submission yet, a winner campaign may close before its deadline: nobody is owed a chance at the pool.
  if ((c.prizes ?? null) !== null && c.deadlineAt !== undefined && counts.total > 0 && !deadlinePassed({ deadlineAt: c.deadlineAt }, now)) out.push({ kind: "deadline" });
  if (c.payoutLockUntil !== null && c.payoutLockUntil.getTime() > now.getTime()) out.push({ kind: "lease" });
  if (counts.inReview > 0) out.push({ kind: "review", count: counts.inReview });
  if (counts.unfinished > 0) out.push({ kind: "unfinished", count: counts.unfinished });
  if (counts.awaitingSignature > 0) out.push({ kind: "release", count: counts.awaitingSignature });
  return out;
}
