import type { Decision, Payout, Submission } from "@/db/schema";
import { payoutState } from "@/domain/campaign-status";
import { submissionWrittenAt } from "@/domain/post-date";
import { SIGNALS } from "@/domain/rubric";
import { formatDateShort, formatDay, formatRelative } from "@/lib/format";
import type { BoardRow } from "./submissions-board";

/** A submission with its latest decision and its payout, as `submissionsForFunder` reads them. */
export interface BoardSource {
  submission: Submission;
  latest: Decision | null;
  payout: Payout | null;
}

export interface BoardContext {
  createdAt: Date;
  now: Date;
  /** How many other submissions of the campaign share a funding account with this one's wallet, by submission id (`sharedFundingCounts`). */
  shared: ReadonlyMap<string, number | null>;
  /** How many other wallets each submission's X account was ever connected to, by submission id (`otherWalletsOfX`). */
  xWallets: ReadonlyMap<string, number>;
  /** The contributor wallets the operator blocked (`blockedAmong`). */
  blocked: ReadonlySet<string>;
  /** The operator blocked the funder's own wallet: it can give no new prize. */
  funderBlocked: boolean;
  /** Submissions whose sealed review can no longer happen (`lapsedSealedSubmissions`). */
  lapsed: ReadonlySet<string>;
  /** Nothing can be paid from this payout's milestone any more, whatever the records say (`payoutState`). */
  over: (payout: Payout) => boolean;
}

/** The Yes answers out of all of them. Null when the decision misses an answer: what was not recorded is unknown, not a No. */
function scoreOf(signals: Record<string, boolean> | undefined): BoardRow["score"] {
  if (!signals || SIGNALS.some((s) => typeof signals[s.id] !== "boolean")) return null;
  return { yes: SIGNALS.filter((s) => signals[s.id] === true).length, of: SIGNALS.length };
}

/** What the funder's board shows of each submission, formatted on the server. */
export function boardRows(source: readonly BoardSource[], { createdAt, now, shared, xWallets, blocked, funderBlocked, lapsed, over }: BoardContext): BoardRow[] {
  return source.map(({ submission: s, latest, payout }) => {
    const posted = submissionWrittenAt(s);
    return {
      submissionId: s.id,
      shortId: s.shortId,
      workUrl: s.workUrl,
      contributor: s.contributorPubkey,
      submitted: `${formatDateShort(s.submittedAt)} · ${formatRelative(s.submittedAt, now)}`,
      status: s.status,
      unreviewed: lapsed.has(s.id),
      outcome: latest?.outcome ?? null,
      reasonCode: latest?.reasonCode ?? null,
      note: latest?.note ?? null,
      decisionId: latest?.id ?? null,
      score: scoreOf(latest?.signals),
      failedSignals: SIGNALS.filter((x) => latest?.signals[x.id] === false).map((x) => x.label),
      payoutStatus: payout && payoutState(payout.status, over(payout)),
      releaseTxHash: payout?.releaseTxHash ?? null,
      milestoneIndex: payout?.milestoneIndex ?? null,
      place: payout?.place ?? null,
      postRemoved: s.postRemovedAt !== null,
      postMissing: s.postMissingAt !== null,
      postHidden: s.postHiddenAt !== null,
      postLatestId: s.postLatestId,
      postedBefore: posted !== null && posted.getTime() < createdAt.getTime() ? `${formatDay(posted)} ${posted.getUTCFullYear()}` : null,
      sharedFunding: shared.get(s.id) ?? null,
      xOtherWallets: xWallets.get(s.id) ?? 0,
      blocked: blocked.has(s.contributorPubkey),
      barred: payout === null && (funderBlocked || blocked.has(s.contributorPubkey)),
    };
  });
}
