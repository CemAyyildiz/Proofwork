import "server-only";
import { asc, count, desc, eq, inArray } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { hiddenPostNote, holdOf, submissionState, type Hold, type SubmissionState, type SubmissionStateInput } from "@/domain/submission-state";
import { closesInFlight } from "./escrow-ops";
import { blockedAmong } from "./moderation";

export interface MySubmissionRow {
  id: string;
  submittedAt: Date;
  campaign: { slug: string; title: string };
  state: SubmissionState;
  /** The post was removed from X. Noted beside a row whose payout keeps its won or paid state. */
  postRemoved: boolean;
  /** The post's newest version when X last found it edited after submission. Null when it was not, or when the post was removed. */
  postLatestId: string | null;
  /** What the post is kept from while X does not show it, as on the campaign page. Null when nothing waits for X. */
  hiddenNote: string | null;
  /** A failed post whose one re-review can still be asked on the campaign page, by the rules of `requestAppeal`. */
  canAskReReview: boolean;
  /** The same, were it not for the funder's close on its way. */
  reReviewShut: boolean;
  /** What keeps a pass from being given anything now: a block, or a close on its way. */
  hold: Hold | null;
}

/** How many places each winner campaign has given: its payout rows, whatever their step. A campaign with none is left out. */
export async function placesGiven(campaignIds: readonly string[], conn: Db = db): Promise<Map<string, number>> {
  const ids = [...new Set(campaignIds)];
  if (ids.length === 0) return new Map();
  const counts = await conn
    .select({ campaignId: submissions.campaignId, n: count() })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(inArray(submissions.campaignId, ids))
    .groupBy(submissions.campaignId);
  return new Map(counts.map((c) => [c.campaignId, c.n]));
}

const isOneRecordedFail = (ds: ReadonlyArray<{ outcome: "PASS" | "FAIL"; txHash: string | null }>) => ds.length === 1 && ds[0]?.outcome === "FAIL" && ds[0].txHash !== null;

/**
 * Every submission of the wallet, across campaigns, newest first, with where
 * each one stands (`submissionState`). A removed post and the one submitted
 * after it are both listed. Five reads whatever the row count: the rows with
 * their campaign and payout, their decisions, the places already given in
 * their winner campaigns, which of the wallets are blocked, and which of the
 * campaigns are being closed.
 */
export async function mySubmissions(pubkey: string, conn: Db = db, now = Date.now()): Promise<MySubmissionRow[]> {
  const rows = await conn
    .select({
      id: submissions.id,
      status: submissions.status,
      submittedAt: submissions.submittedAt,
      postHiddenAt: submissions.postHiddenAt,
      postRemovedAt: submissions.postRemovedAt,
      postLatestId: submissions.postLatestId,
      campaignId: campaigns.id,
      slug: campaigns.slug,
      title: campaigns.title,
      prizes: campaigns.prizes,
      closedAt: campaigns.closedAt,
      sealed: campaigns.founderSealedReview,
      funder: campaigns.funderPubkey,
      deadlineAt: campaigns.deadlineAt,
      payoutStatus: payouts.status,
      payoutPlace: payouts.place,
      payoutAmount: payouts.amount,
      releaseTxHash: payouts.releaseTxHash,
    })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .leftJoin(payouts, eq(payouts.submissionId, submissions.id))
    .where(eq(submissions.contributorPubkey, pubkey))
    .orderBy(desc(submissions.submittedAt), desc(submissions.id));
  if (rows.length === 0) return [];

  const ds = await conn
    .select({ submissionId: decisions.submissionId, outcome: decisions.outcome, txHash: decisions.txHash })
    .from(decisions)
    .where(
      inArray(
        decisions.submissionId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(decisions.decidedAt), asc(decisions.id));
  const bySubmission = new Map<string, Array<{ outcome: "PASS" | "FAIL"; txHash: string | null }>>();
  for (const d of ds) bySubmission.set(d.submissionId, [...(bySubmission.get(d.submissionId) ?? []), d]);

  const given = await placesGiven(rows.filter((r) => r.prizes !== null).map((r) => r.campaignId), conn);
  const blocked = await blockedAmong([pubkey, ...rows.map((r) => r.funder)], conn);
  const closing = await closesInFlight(rows.map((r) => r.campaignId), conn);

  return rows.map((r) => {
    const hasReReview = !blocked.has(pubkey) && r.status === "rejected" && r.postRemovedAt === null && r.closedAt === null && !r.sealed && isOneRecordedFail(bySubmission.get(r.id) ?? []);
    const canAskReReview = hasReReview && !closing.has(r.campaignId);
    const post: SubmissionStateInput = {
      status: r.status,
      postRemovedAt: r.postRemovedAt,
      decisions: bySubmission.get(r.id) ?? [],
      payout:
        r.payoutStatus !== null && r.payoutAmount !== null
          ? { status: r.payoutStatus, place: r.payoutPlace, amount: r.payoutAmount, releaseTxHash: r.releaseTxHash }
          : null,
      campaign: {
        winners: r.prizes !== null,
        closedAt: r.closedAt,
        deadlineAt: r.deadlineAt,
        placesLeft: r.prizes ? r.prizes.length - (given.get(r.campaignId) ?? 0) : 0,
        closing: closing.has(r.campaignId),
      },
    };
    return {
      id: r.id,
      submittedAt: r.submittedAt,
      campaign: { slug: r.slug, title: r.title },
      postRemoved: r.postRemovedAt !== null,
      postLatestId: r.postRemovedAt === null ? r.postLatestId : null,
      hiddenNote: hiddenPostNote({ ...post, postHiddenAt: r.postHiddenAt, canAskReReview }, now),
      hold: holdOf(post, { wallet: blocked.has(pubkey), funder: blocked.has(r.funder) }, now),
      canAskReReview,
      reReviewShut: hasReReview && !canAskReReview,
      state: submissionState(post, now),
    };
  });
}
