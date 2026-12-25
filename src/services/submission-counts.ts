import { and, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, campaigns, escrowOps, payouts, sealedReviews, submissions, type EscrowOp } from "@/db/schema";
import { countSubmissions, escrowFacts, winnerWindow, type CountRow, type SubmissionCounts } from "@/domain/campaign-status";
import { sealedReviewLapsed } from "@/domain/sealed-review";

/**
 * The undecided submissions among `campaignIds` that a founder-sealed review
 * can no longer decide (`sealedReviewLapsed`). They wait for nobody.
 */
async function lapsedRows(campaignIds: readonly string[], conn: Db, now: Date) {
  if (campaignIds.length === 0) return [];
  const rows = await conn
    .select({ id: submissions.id, campaignId: submissions.campaignId, status: submissions.status, deadlineAt: campaigns.deadlineAt, round: sealedReviews })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .leftJoin(sealedReviews, eq(sealedReviews.submissionId, submissions.id))
    .where(and(inArray(submissions.campaignId, [...campaignIds]), eq(campaigns.founderSealedReview, true), inArray(submissions.status, ["pending", "appealed"])));
  return rows.filter((r) => sealedReviewLapsed(r.deadlineAt, r.round, now));
}

/** `lapsedRows` as submission ids. */
export async function lapsedSealedSubmissions(campaignIds: readonly string[], conn: Db, now = new Date()): Promise<Set<string>> {
  return new Set((await lapsedRows(campaignIds, conn, now)).map((r) => r.id));
}

type MoneyOp = Pick<EscrowOp, "kind" | "status" | "payload">;

/** The transactions on each campaign's escrow that say where its money is or went besides the payouts (`escrowFacts`), by campaign. */
async function moneyOps(campaignIds: readonly string[], conn: Db): Promise<Map<string, MoneyOp[]>> {
  const rows = await conn
    .select({ campaignId: escrowOps.campaignId, kind: escrowOps.kind, status: escrowOps.status, payload: escrowOps.payload })
    .from(escrowOps)
    .where(and(inArray(escrowOps.campaignId, [...campaignIds]), inArray(escrowOps.kind, ["deploy", "fund", "dispute", "resolve", "withdraw_remaining"])));
  const by = new Map<string, MoneyOp[]>();
  for (const { campaignId, ...op } of rows) by.set(campaignId, [...(by.get(campaignId) ?? []), op]);
  return by;
}

/**
 * Submission and payout counts for each of `campaignIds`, and what its escrow
 * transactions add to them: the one source every page takes a campaign's
 * stage, next step and figures from. The database groups the submissions by
 * status, payout step and block, so a view reads a handful of rows per
 * campaign however many posts it has. A campaign without submissions gets
 * all-zero counts. `closing`: campaigns whose close the caller saw on the
 * escrow while the records do not know of it (`closeShown`); they count as
 * after a close that was sent. Takes its connection and does not import
 * "server-only", so `access.ts` (which the role script also runs) can use it.
 */
export async function countSubmissionsByCampaign(
  campaignIds: readonly string[],
  conn: Db,
  now = new Date(),
  closing: readonly string[] = [],
): Promise<Map<string, SubmissionCounts>> {
  const out = new Map<string, SubmissionCounts>();
  if (campaignIds.length === 0) return out;
  // A winner campaign's passes count by its places and deadline, and a closed campaign's are not payable any more (`countSubmissions`).
  const found = await conn
    .select({
      id: campaigns.id,
      prizes: campaigns.prizes,
      deadlineAt: campaigns.deadlineAt,
      escrowContractId: campaigns.escrowContractId,
      fundedAt: campaigns.fundedAt,
      closedAt: campaigns.closedAt,
      sealed: campaigns.founderSealedReview,
      funderBlockedAt: accounts.blockedAt,
    })
    .from(campaigns)
    .leftJoin(accounts, eq(accounts.pubkey, campaigns.funderPubkey))
    .where(inArray(campaigns.id, [...campaignIds]));
  const ops = await moneyOps(campaignIds, conn);
  // A blocked contributor can be given no new prize (`planApproval`). Asked of passes without a payout only, so the other groups stay whole.
  const blocked = sql<boolean>`(${submissions.status} = 'decided' and ${payouts.status} is null and ${accounts.blockedAt} is not null)`;
  const groups = await conn
    .select({
      campaignId: submissions.campaignId,
      status: submissions.status,
      payoutStatus: payouts.status,
      blocked,
      n: sql<number>`count(*)::int`,
      amount: sql<string | null>`sum(${payouts.amount})::text`,
    })
    .from(submissions)
    .leftJoin(payouts, eq(payouts.submissionId, submissions.id))
    .leftJoin(accounts, eq(accounts.pubkey, submissions.contributorPubkey))
    .where(inArray(submissions.campaignId, [...campaignIds]))
    .groupBy(submissions.campaignId, submissions.status, payouts.status, blocked);
  /** By campaign and status, how many submissions of a sealed campaign nobody can review any more. */
  const lapsed = new Map<string, number>();
  for (const r of await lapsedRows(found.filter((c) => c.sealed).map((c) => c.id), conn, now)) {
    const key = `${r.campaignId} ${r.status}`;
    lapsed.set(key, (lapsed.get(key) ?? 0) + 1);
  }
  const byCampaign = new Map<string, CountRow[]>(campaignIds.map((id) => [id, []]));
  for (const g of groups) {
    // `countSubmissions` holds the rules and counts rows: a group is `n` equal rows, the first carrying the group's amount.
    const list = byCampaign.get(g.campaignId);
    const unreviewable = g.payoutStatus === null ? (lapsed.get(`${g.campaignId} ${g.status}`) ?? 0) : 0;
    for (let i = 0; i < g.n; i += 1) {
      list?.push({ status: g.status, payoutStatus: g.payoutStatus, payoutAmount: i === 0 ? g.amount : null, reviewLapsed: i < unreviewable, blocked: g.blocked });
    }
  }
  for (const [id, list] of byCampaign) {
    const c = found.find((f) => f.id === id);
    const facts = c ? { paused: Boolean(c.funderBlockedAt), escrow: { ...escrowFacts(ops.get(id) ?? [], c), ...(closing.includes(id) ? { sent: "close" as const } : {}) } } : {};
    out.set(id, countSubmissions(list, c ? winnerWindow(c, now) : null, Boolean(c?.closedAt), facts));
  }
  return out;
}
