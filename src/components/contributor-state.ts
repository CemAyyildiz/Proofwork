import type { Decision, Payout } from "@/db/schema";
import type { XOutcome } from "@/domain/x-connect";
import type { MySubmission, PublicCampaign } from "@/services/submission";
import type { AccountState } from "@/wallet/onboarding";

export type Stage = "open" | "closed" | "ended" | "unfunded";

/** Where the campaign is, from the contributor's side. */
export function stageOf(c: Pick<PublicCampaign, "open" | "closedAt" | "deadlineAt">, now = Date.now()): Stage {
  if (c.open) return "open";
  if (c.closedAt) return "closed";
  if (c.deadlineAt.getTime() <= now) return "ended";
  return "unfunded";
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
 * rejections on a winner campaign are recorded after the deadline.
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
    canAppeal: s.status === "rejected" && !unrecorded && latest?.outcome === "FAIL" && decisions.length < 2 && appealsOpen,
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
  | { kind: "after-deadline" }
  | { kind: "picking" }
  | { kind: "not-selected" }
  | { kind: "needs-pass" }
  | { kind: "if-passes" };

export function prizeStep(
  mine: MySubmission,
  view: Pick<TimelineView, "recorded" | "reReviewPending" | "paid">,
  /** `placesLeft`: places no payout holds yet. At 0 after the deadline a pass without a place can no longer win. */
  c: Pick<PublicCampaign, "closedAt" | "deadlineAt"> & { placesLeft: number },
  now = Date.now(),
): PrizeStep {
  if (view.paid) return { kind: "paid", place: view.paid.place, amount: view.paid.amount, releaseTxHash: view.paid.releaseTxHash };
  if (mine.payout) return { kind: "won", place: mine.payout.place, amount: mine.payout.amount };
  const latest = view.recorded.at(-1) ?? null;
  if (latest?.outcome === "PASS" && !view.reReviewPending) {
    if (c.closedAt) return { kind: "not-selected" };
    if (c.deadlineAt.getTime() > now) return { kind: "after-deadline" };
    return c.placesLeft > 0 ? { kind: "picking" } : { kind: "not-selected" };
  }
  // The close rejected it before a decision: it can no longer pass.
  if (!latest && mine.submission.status === "rejected") return { kind: "not-selected" };
  return latest?.outcome === "FAIL" && !view.reReviewPending ? { kind: "needs-pass" } : { kind: "if-passes" };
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
  c: Pick<PublicCampaign, "prizes" | "closedAt" | "deadlineAt"> & { placesLeft: number },
  now = Date.now(),
): boolean {
  const view = timelineView(mine, c.closedAt === null);
  if (view.paid) return false;
  if (mine.payout) return true;
  if (view.reReviewPending || view.recorded.at(-1)?.outcome !== "PASS" || c.closedAt) return false;
  return c.prizes === null || prizeStep(mine, view, c, now).kind !== "not-selected";
}

export type OnboardingStep = "checking" | "unreachable" | "no-account" | "no-trustline" | "ready";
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

/** What the contributor sees before the submit form, from one wallet check and the wallet's X state. */
export function onboardingView(check: WalletCheck, x: XGate): OnboardingView {
  const step: OnboardingStep = check.status === "read" ? check.account.kind : check.status;
  return {
    step,
    canSubmit: step === "ready" && x.connected && x.available,
    activate: step === "no-account" ? "current" : step === "no-trustline" || step === "ready" ? "done" : "pending",
    trustline: step === "no-trustline" ? "current" : step === "ready" ? "done" : "pending",
  };
}

export interface XNotice {
  text: string;
  /** `fail` for something that went wrong, `muted` for something the contributor chose or has to do. */
  tone: "fail" | "muted";
}

const X_NOTICES: Partial<Record<XOutcome, XNotice>> = {
  taken: { tone: "fail", text: "This X account is connected to another wallet. Disconnect it from that wallet's profile first." },
  cancelled: { tone: "muted", text: "The X connection was cancelled. Nothing was saved." },
  retry: { tone: "fail", text: "That X sign-in could not be completed. Try again." },
  x_failed: { tone: "fail", text: "X did not answer. Try again in a moment." },
  unavailable: { tone: "fail", text: "X sign-in is not available right now." },
  rate_limited: { tone: "fail", text: "Too many attempts. Try again in a few minutes." },
  blocked: { tone: "fail", text: "This wallet is blocked, so it cannot connect an X account. Nothing was saved." },
};

/**
 * What to say about the last connect attempt, from the `?x=` outcome in the
 * URL. The URL is only a hint and can be stale or hand-typed, so nothing here
 * claims a connection: "connected" is shown from the database alone, and a
 * message that no longer fits the wallet's state is dropped.
 */
export function xNotice(outcome: XOutcome | null, state: { signedIn: boolean; connected: boolean }): XNotice | null {
  if (outcome === null) return null;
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
 * which campaign it started from: X sent the contributor back to another
 * browser, or the flow cookie was gone.
 */
export function xExploreNotice(outcome: XOutcome | null): XNotice | null {
  return outcome === null ? null : (X_EXPLORE_NOTICES[outcome] ?? null);
}
