import { POST_HIDDEN } from "./post-state";
import { ordinal } from "./prizes";

/**
 * Where one of a contributor's submissions stands, in a word, for the list of
 * their submissions across campaigns. It follows the campaign page's timeline
 * (`timelineView` and `prizeStep` in components/contributor-state.ts), so a
 * row never says something the campaign page contradicts:
 *
 * - only a decision with a confirmed transaction counts as made (AD-9), and a
 *   re-review in progress is still in review;
 * - only a released payout with its transaction is paid, and one still open in the records of a closed campaign
 *   waits for nobody;
 * - a pass on a winner campaign is eligible for a prize, not owed one, and is "not selected" once the campaign closed,
 *   or once the deadline passed with every place given;
 * - a pass on a per-post campaign that closed without paying it stays unpaid.
 *
 * A removed post ends the row ("Post removed from X") unless it already has a
 * payout row, which keeps its won or paid label as on the campaign page; the
 * list notes the removal beside it. A submission the campaign closed on
 * before any recorded decision is "Closed unreviewed", as on the ops board.
 */

export interface SubmissionStateInput {
  status: "pending" | "decided" | "appealed" | "paid" | "rejected";
  postRemovedAt: Date | null;
  /** Oldest first. */
  decisions: ReadonlyArray<{ outcome: "PASS" | "FAIL"; txHash: string | null }>;
  payout: { status: string; place: number | null; amount: string; releaseTxHash: string | null } | null;
  campaign: {
    /** A winner campaign (prizes by place), as opposed to a legacy per-post one. */
    winners: boolean;
    closedAt: Date | null;
    deadlineAt: Date;
    /** Winner campaign: places no payout holds yet. Ignored on a per-post campaign. */
    placesLeft: number;
    /** The funder's close is on its way, or went out and is not recorded yet (`closesInFlight`). */
    closing?: boolean;
  };
}

export type SubmissionState =
  | { kind: "paid"; place: number | null; amount: string; releaseTxHash: string }
  | { kind: "won"; place: number | null; amount: string }
  /** Over on the escrow (`payoutOver`), and the transaction is not recorded. */
  | { kind: "unrecorded"; place: number | null; winners: boolean }
  /** Its dispute was settled on the escrow and none of the prize went to the contributor. */
  | { kind: "not-paid" }
  | { kind: "removed" }
  | { kind: "passed" }
  | { kind: "eligible" }
  | { kind: "closed-unpaid" }
  | { kind: "not-passed" }
  | { kind: "not-selected" }
  | { kind: "closed-unreviewed" }
  | { kind: "in-review" };

/** Nothing is paid from a campaign any more that is closed or being closed: a close waits until every payout is over on the escrow. */
export const payoutOver = (c: { closedAt: Date | null; closing?: boolean }): boolean => c.closedAt !== null || c.closing === true;

export function submissionState(s: SubmissionStateInput, now = Date.now()): SubmissionState {
  const p = s.payout;
  if (p && p.status === "released" && p.releaseTxHash) return { kind: "paid", place: p.place, amount: p.amount, releaseTxHash: p.releaseTxHash };
  if (p?.status === "failed") return { kind: "not-paid" };
  if (p && payoutOver(s.campaign)) return { kind: "unrecorded", place: p.place, winners: s.campaign.winners };
  // A payout row on a winner campaign is a place given; on a per-post campaign it is a pass awaiting release.
  if (p) return s.campaign.winners ? { kind: "won", place: p.place, amount: p.amount } : { kind: "passed" };
  if (s.postRemovedAt !== null) return { kind: "removed" };

  const recorded = s.decisions.filter((d) => d.txHash !== null);
  if (recorded.length < s.decisions.length) return { kind: "in-review" };
  if (s.status === "appealed") return { kind: "in-review" };
  const latest = recorded.at(-1);
  // Closing a campaign rejects every submission still without a decision.
  if (!latest) return s.status === "rejected" ? { kind: "closed-unreviewed" } : { kind: "in-review" };
  if (latest.outcome === "FAIL") return { kind: "not-passed" };
  if (!s.campaign.winners) return { kind: s.campaign.closedAt ? "closed-unpaid" : "passed" };
  if (s.campaign.closedAt) return { kind: "not-selected" };
  if (s.campaign.deadlineAt.getTime() > now) return { kind: "eligible" };
  return s.campaign.placesLeft > 0 ? { kind: "eligible" } : { kind: "not-selected" };
}

/**
 * What a post that X does not show is kept from meanwhile, for its author, who alone can change it. Null when
 * nothing waits for X: it is asked before a post passes and before one is given a prize or a payout, not after.
 */
export function hiddenPostNote(s: SubmissionStateInput & { postHiddenAt: Date | null; canAskReReview: boolean }, now = Date.now()): string | null {
  if (s.postHiddenAt === null || s.payout !== null || s.campaign.closedAt !== null || s.campaign.closing) return null;
  const { kind } = submissionState(s, now);
  const kept = kind === "in-review" || s.canAskReReview ? "pass a review" : kind === "eligible" ? "be given a prize" : kind === "passed" ? "be paid" : null;
  return kept && `${POST_HIDDEN}. It cannot ${kept} until X shows it again.`;
}

/** What keeps a pass from being given anything: a block of the contributor's own wallet or of the funder's, or a close of the campaign that is on its way. */
export type Hold = "wallet" | "funder" | "close";

/** What holds up a pass without a payout, or null. What was given before is still paid. */
export function holdOf(s: SubmissionStateInput, blocked: { wallet: boolean; funder: boolean }, now = Date.now()): Hold | null {
  const { kind } = submissionState(s, now);
  if (s.payout !== null || (kind !== "eligible" && kind !== "passed")) return null;
  return blocked.wallet ? "wallet" : blocked.funder ? "funder" : s.campaign.closing ? "close" : null;
}

/** A hold as the contributor reads it. `winners`: the campaign gives prizes by place. */
export function holdNote(hold: Hold, winners: boolean): string {
  switch (hold) {
    case "wallet":
      return `This wallet is blocked, so its post cannot be ${winners ? "given a prize" : "paid"}.`;
    case "funder":
      return "Proofwork blocked the funder's wallet, so nothing new can be paid from this campaign while that lasts.";
    case "close":
      return `The funder is closing this campaign, so ${winners ? "no new prize is given" : "nothing new is paid from it"}.`;
  }
}

/** In place of the offer of a re-review while the funder's close is on its way. It may still come back: a close that was only prepared lapses. */
export const NO_RE_REVIEW_NOW = "The funder is closing this campaign, so no re-review can be asked now. If it is still open in a few minutes, reload this page.";

/** What a contributor reads of a payout that is over on the escrow and not recorded (`payoutOver`). */
export const UNRECORDED_PAYOUT = "Already released or settled on the escrow, and the transaction is not recorded here. If nothing reached your wallet, write to @proofworkapp on X.";

const placeName = (place: number | null) => (place === null ? "a prize" : `${ordinal(place)} place`);

/** The row's label. A paid row's transaction link is shown beside it by the page. */
export function submissionStateLabel(state: SubmissionState): string {
  switch (state.kind) {
    case "paid":
      return state.place === null ? "Paid" : `Paid · ${placeName(state.place)}`;
    case "won":
      return `Won ${placeName(state.place)}`;
    case "unrecorded":
      return state.winners ? `Won ${placeName(state.place)}` : "Passed";
    case "not-paid":
      return "Not paid";
    case "closed-unreviewed":
      return "Closed unreviewed";
    case "removed":
      return "Post removed from X";
    case "passed":
    case "eligible":
      return "Passed";
    case "closed-unpaid":
      return "Closed unpaid";
    case "not-passed":
      return "Not passed";
    case "not-selected":
      return "Not selected";
    case "in-review":
      return "In review";
  }
}
