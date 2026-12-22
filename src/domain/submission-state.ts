import { ordinal } from "./prizes";

/**
 * Where one of a contributor's submissions stands, in a word, for the list of
 * their submissions across campaigns. It follows the campaign page's timeline
 * (`timelineView` and `prizeStep` in components/contributor-state.ts), so a
 * row never says something the campaign page contradicts:
 *
 * - only a decision with a confirmed transaction counts as made (AD-9), and a
 *   re-review in progress is still in review;
 * - only a released payout with its transaction is paid;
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
  };
}

export type SubmissionState =
  | { kind: "paid"; place: number | null; amount: string; releaseTxHash: string }
  | { kind: "won"; place: number | null; amount: string }
  | { kind: "payment-failed" }
  | { kind: "removed" }
  | { kind: "passed" }
  | { kind: "eligible" }
  | { kind: "closed-unpaid" }
  | { kind: "not-passed" }
  | { kind: "not-selected" }
  | { kind: "closed-unreviewed" }
  | { kind: "in-review" };

export function submissionState(s: SubmissionStateInput, now = Date.now()): SubmissionState {
  const p = s.payout;
  if (p && p.status === "released" && p.releaseTxHash) return { kind: "paid", place: p.place, amount: p.amount, releaseTxHash: p.releaseTxHash };
  if (p?.status === "failed") return { kind: "payment-failed" };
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

const placeName = (place: number | null) => (place === null ? "a prize" : `${ordinal(place)} place`);

/** The row's label. A paid row's transaction link is shown beside it by the page. */
export function submissionStateLabel(state: SubmissionState): string {
  switch (state.kind) {
    case "paid":
      return state.place === null ? "Paid" : `Paid · ${placeName(state.place)}`;
    case "won":
      return `Won ${placeName(state.place)}`;
    case "payment-failed":
      return "Payment failed";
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
