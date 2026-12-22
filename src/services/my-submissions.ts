import "server-only";
import { asc, count, desc, eq, inArray } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { submissionState, type SubmissionState } from "@/domain/submission-state";

export interface MySubmissionRow {
  id: string;
  submittedAt: Date;
  campaign: { slug: string; title: string };
  state: SubmissionState;
  /** The post was removed from X. Noted beside a row whose payout keeps its won or paid state. */
  postRemoved: boolean;
  /** The post's newest version when X last found it edited after submission. Null when it was not, or when the post was removed. */
  postLatestId: string | null;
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

/**
 * Every submission of the wallet, across campaigns, newest first, with where
 * each one stands (`submissionState`). A removed post and the one submitted
 * after it are both listed. Three reads whatever the row count: the rows with
 * their campaign and payout, their decisions, and the places already given in
 * their winner campaigns.
 */
export async function mySubmissions(pubkey: string, conn: Db = db, now = Date.now()): Promise<MySubmissionRow[]> {
  const rows = await conn
    .select({
      id: submissions.id,
      status: submissions.status,
      submittedAt: submissions.submittedAt,
      postRemovedAt: submissions.postRemovedAt,
      postLatestId: submissions.postLatestId,
      campaignId: campaigns.id,
      slug: campaigns.slug,
      title: campaigns.title,
      prizes: campaigns.prizes,
      closedAt: campaigns.closedAt,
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

  return rows.map((r) => ({
    id: r.id,
    submittedAt: r.submittedAt,
    campaign: { slug: r.slug, title: r.title },
    postRemoved: r.postRemovedAt !== null,
    postLatestId: r.postRemovedAt === null ? r.postLatestId : null,
    state: submissionState(
      {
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
        },
      },
      now,
    ),
  }));
}
