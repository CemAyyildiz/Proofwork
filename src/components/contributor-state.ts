import type { Decision, Payout } from "@/db/schema";
import { payoutOver } from "@/domain/submission-state";
import type { XOutcome } from "@/domain/x-connect";
import type { MySubmission, PublicCampaign } from "@/services/submission";
import { canTake, type AccountState } from "@/wallet/onboarding";

/**
 * `paused`: funded and before its deadline, yet not taking posts, because the
 * operator blocked its funder or the funder is closing it. `barred`: never
 * funded and before its deadline, and nobody can fund it any more.
 */
export type Stage = "open" | "paused" | "closed" | "ended" | "unfunded" | "barred";

/** The stage in a word, for a status pill or a card. */
export const STAGE_LABEL: Record<Stage, string> = {
  open: "Open",
  paused: "Not taking posts",
  closed: "Closed",
  ended: "Deadline passed",
  unfunded: "Not funded yet",
  barred: "Never funded",
};

/** Where the campaign is, from the contributor's side. */
export function stageOf(c: Pick<PublicCampaign, "open" | "closedAt" | "deadlineAt"> & Partial<Pick<PublicCampaign, "funded" | "barred">>, now = Date.now()): Stage {
  if (c.open) return "open";
  if (c.closedAt) return "closed";
  if (c.deadlineAt.getTime() <= now) return "ended";
  if (c.funded) return "paused";
  return c.barred ? "barred" : "unfunded";
}

/**
 * Whether the visitor can enter the campaign: it takes posts, and no live
 * submission of theirs holds a place. A withdrawn one, whose post was removed
 * from X while in review, gave the place back, as `createSubmission` reads it.
 */
export function canSubmitPost(stage: Stage, mine: MySubmission | null): boolean {
  return stage === "open" && (mine === null || mine.submission.withdrawnAt !== null);
}

export interface TimelineView {
  /** Decisions with a confirmed on-chain tx: the only ones shown as made (AD-9). */
  recorded: Decision[];
  /** A decision row exists whose transaction has not confirmed. */
  unrecorded: boolean;
  reReviewPending: boolean;
  /** Re-review is offered on the latest recorded FAIL, once, while the campaign is open. */
  canAppeal: boolean;
  /** Paid only when released and the release tx hash is known. */
  paid: (Payout & { releaseTxHash: string }) | null;
}

/**
 * `appealsOpen` is the server's rule (`requestAppeal`): a re-review can be
 * asked until the campaign is closed, not only until its deadline, since most
 * rejections on a winner campaign are recorded after the deadline. A sealed
 * review has none.
 */
export function timelineView(mine: MySubmission, appealsOpen: boolean): TimelineView {
  const { submission: s, decisions, payout } = mine;
  const recorded = decisions.filter((d) => d.txHash !== null);
  const unrecorded = recorded.length < decisions.length;
  const latest = recorded.at(-1) ?? null;
  const releaseTxHash = payout?.status === "released" ? payout.releaseTxHash : null;
  return {
    recorded,
    unrecorded,
    reReviewPending: s.status === "appealed" && !unrecorded,
    canAppeal: s.status === "rejected" && !unrecorded && latest?.outcome === "FAIL" && decisions.length < 2 && s.postRemovedAt === null && appealsOpen,
    paid: payout && releaseTxHash ? { ...payout, releaseTxHash } : null,
  };
}

/**
 * The last step of a contributor's timeline on a winner campaign, in place of
 * "Paid": the place won and its payment, or why there is none yet. A pass
 * without a place is "not selected" only once the campaign is closed; until
 * then the funder may still give it one.
 */
export type PrizeStep =
  | { kind: "paid"; place: number | null; amount: string; releaseTxHash: string }
  | { kind: "won"; place: number | null; amount: string }
  /** The place was won, and its prize is over on the escrow without a transaction recorded here (`payoutOver`). */
  | { kind: "unrecorded"; place: number | null; amount: string }
  /** The place was won, and its dispute was settled on the escrow without paying this wallet. */
  | { kind: "not-paid"; place: number | null }
  | { kind: "after-deadline" }
  /** The deadline passed, but the server refuses every new place while a post is still in review. */
  | { kind: "reviews-first" }
  | { kind: "picking" }
  | { kind: "not-selected" }
  | { kind: "needs-pass" }
  | { kind: "if-passes" }
  /** The same after the deadline: the funder can pick it as soon as it passes. */
  | { kind: "if-passes-now" }
  /** Every place is given, so a pass that may still come wins nothing. */
  | { kind: "none-left" }
  /** The contributor's wallet is blocked: approving it a new prize is refused. */
  | { kind: "blocked" }
  /** The post was deleted on X: a prize is refused to it for good. */
  | { kind: "post-removed" }
  /** The funder's wallet is blocked: it can give no new prize while that lasts. */
  | { kind: "on-hold" }
  /** The funder's close is on its way: no new prize is given meanwhile. */
  | { kind: "closing" };

/** The campaign as `prizeStep` and `payoutAhead` read it. */
export type PrizeContext = Pick<PublicCampaign, "closedAt" | "deadlineAt"> & {
  /** Places no payout holds yet. */
  placesLeft: number;
  /** Posts of the campaign that still wait for a review or a re-review. */
  inReview?: number;
  /** The contributor's own wallet is blocked. */
  blocked?: boolean;
  funderBlocked?: boolean;
  closing?: boolean;
};

export function prizeStep(
  mine: MySubmission,
  view: Pick<TimelineView, "recorded" | "reReviewPending" | "paid" | "canAppeal">,
  c: PrizeContext,
  now = Date.now(),
): PrizeStep {
  if (view.paid) return { kind: "paid", place: view.paid.place, amount: view.paid.amount, releaseTxHash: view.paid.releaseTxHash };
  if (mine.payout?.status === "failed") return { kind: "not-paid", place: mine.payout.place };
  if (mine.payout) return { kind: payoutOver(c) ? "unrecorded" : "won", place: mine.payout.place, amount: mine.payout.amount };
  if (mine.submission.postRemovedAt !== null && !c.closedAt) return { kind: "post-removed" };
  const latest = view.recorded.at(-1) ?? null;
  const ended = c.deadlineAt.getTime() <= now;
  // Places are given only after the deadline.
  const full = ended && c.placesLeft <= 0;
  if (latest?.outcome === "PASS" && !view.reReviewPending) {
    if (c.closedAt || full) return { kind: "not-selected" };
    if (c.blocked) return { kind: "blocked" };
    if (c.funderBlocked) return { kind: "on-hold" };
    if (c.closing) return { kind: "closing" };
    if (!ended) return { kind: "after-deadline" };
    return { kind: (c.inReview ?? 0) > 0 ? "reviews-first" : "picking" };
  }
  // The close rejected it before a decision: it can no longer pass.
  if (!latest && mine.submission.status === "rejected") return { kind: "not-selected" };
  const failed = latest?.outcome === "FAIL" && !view.reReviewPending;
  if (failed && !view.canAppeal) return { kind: "needs-pass" };
  if (full && !c.closedAt) return { kind: "none-left" };
  if (failed) return { kind: "needs-pass" };
  if (c.blocked) return { kind: "blocked" };
  if (c.funderBlocked) return { kind: "on-hold" };
  return ended ? { kind: "if-passes-now" } : { kind: "if-passes" };
}

/** The browser's latest read of the connected wallet on Horizon testnet. */
export type WalletCheck = { status: "checking" } | { status: "unreachable" } | { status: "read"; account: AccountState };

/**
 * Money can still reach this submission's wallet: a payout is on its way, or a
 * recorded pass that the campaign can still pay. Then the wallet has to be able
 * to receive USDC, whatever it could do when the post was submitted.
 */
export function payoutAhead(
  mine: MySubmission,
  c: PrizeContext & Pick<PublicCampaign, "prizes">,
  now = Date.now(),
): boolean {
  const view = timelineView(mine, c.closedAt === null);
  if (view.paid || mine.payout?.status === "failed") return false;
  if (mine.payout) return !payoutOver(c);
  if (view.reReviewPending || view.recorded.at(-1)?.outcome !== "PASS" || c.closedAt || c.closing || c.blocked || mine.submission.postRemovedAt) return false;
  return c.prizes === null || prizeStep(mine, view, c, now).kind !== "not-selected";
}

export type OnboardingStep = "checking" | "unreachable" | "no-account" | "no-trustline" | "no-room" | "ready";
export type OnboardingNode = "done" | "current" | "pending";

/** What the server said about X for this wallet when the page was rendered. */
export interface XGate {
  /** The wallet has an X account connected. */
  connected: boolean;
  /** The deployment has X credentials, so the server can check a post's author. */
  available: boolean;
}

export interface OnboardingView {
  step: OnboardingStep;
  /**
   * The submit form is open only when the wallet can receive USDC, has an X
   * account connected and the server can check posts against it: anything
   * less and the server would refuse the submission.
   */
  canSubmit: boolean;
  /** Per-step state for "Activate testnet account" and "Add USDC trustline". */
  activate: OnboardingNode;
  trustline: OnboardingNode;
}

/** The smallest amount of USDC there is: a line that cannot take it can take nothing. */
const ONE_STROOP = "0.0000001";

/**
 * What the contributor sees before the submit form, from one wallet check and
 * the wallet's X state. `amount`: the most this wallet can be paid; a USDC
 * line without room for it is one more thing to fix, since the payout to it
 * would fail.
 */
export function onboardingView(check: WalletCheck, x: XGate, amount: string = ONE_STROOP): OnboardingView {
  const step: OnboardingStep =
    check.status !== "read" ? check.status : check.account.kind === "ready" && !canTake(check.account.line, amount) ? "no-room" : check.account.kind;
  return {
    step,
    canSubmit: step === "ready" && x.connected && x.available,
    activate: step === "no-account" ? "current" : step === "no-trustline" || step === "no-room" || step === "ready" ? "done" : "pending",
    trustline: step === "no-trustline" || step === "no-room" ? "current" : step === "ready" ? "done" : "pending",
  };
}

export interface XNotice {
  text: string;
  /** `fail` for something that went wrong, `muted` for something the contributor chose or has to do. */
  tone: "fail" | "muted";
}

const X_NOTICES: Partial<Record<XOutcome, XNotice>> = {
  // Also for an account a blocked wallet holds or held, which nobody can move: that a wallet is blocked is not said.
  taken: { tone: "fail", text: "This X account is or was connected to another wallet. Disconnect it in that wallet's settings first. If you cannot, write to @proofworkapp on X." },
  cancelled: { tone: "muted", text: "The X connection was cancelled. Nothing was saved." },
  retry: { tone: "fail", text: "That X sign-in could not be completed. Try again." },
  x_failed: { tone: "fail", text: "X did not answer. Try again in a moment." },
  unavailable: { tone: "fail", text: "X sign-in is not available right now." },
  rate_limited: { tone: "fail", text: "Too many attempts. Try again in a few minutes." },
  blocked: { tone: "fail", text: "This wallet is blocked, so it cannot connect an X account. Nothing was saved." },
  other_wallet: {
    tone: "fail",
    text: "The page was open for another wallet than the one signed in to this browser now, so nothing was connected. It shows the wallet signed in now: if that is the right one, press Connect X again.",
  },
};

/**
 * What to say about the last connect attempt, from the `?x=` outcome in the
 * URL. The URL is only a hint and can be stale or hand-typed, so nothing here
 * claims a connection: "connected" is shown from the database alone, and a
 * message that no longer fits the wallet's state is dropped.
 */
export function xNotice(outcome: XOutcome | null, state: { signedIn: boolean; connected: boolean }): XNotice | null {
  if (outcome === null) return null;
  if (outcome === "elsewhere" && !state.connected) {
    const wallet = state.signedIn ? "check that this is the same wallet" : "connect the same wallet here";
    return { tone: "fail", text: `X brought you back in a different browser or after more than 10 minutes, so nothing is connected yet. Stay in this browser: ${wallet}, then press Connect X again.` };
  }
  if (!state.signedIn) {
    return outcome === "signin" ? { tone: "muted", text: "Connect your wallet first, then connect your X account." } : null;
  }
  if (state.connected) {
    return outcome === "wallet_bound" ? { tone: "fail", text: "This wallet already has an X account. It stays connected to that one." } : null;
  }
  return X_NOTICES[outcome] ?? null;
}

const X_EXPLORE_NOTICES: Partial<Record<XOutcome, XNotice>> = {
  retry: { tone: "fail", text: "That X sign-in could not be completed. Open the campaign and try again." },
  signin: { tone: "muted", text: "Connect your wallet on the campaign page first, then connect your X account." },
  x_failed: { tone: "fail", text: "The X sign-in did not go through. Open the campaign and try again in a moment." },
  rate_limited: { tone: "fail", text: "Too many attempts. Try again in a few minutes." },
  blocked: { tone: "fail", text: "This wallet is blocked, so it cannot connect an X account. Nothing was saved." },
};

/**
 * The same on the campaign list, where an attempt lands when nothing says
 * where it started: neither the flow cookie nor a `state` this server signed.
 */
export function xExploreNotice(outcome: XOutcome | null): XNotice | null {
  return outcome === null ? null : (X_EXPLORE_NOTICES[outcome] ?? null);
}
