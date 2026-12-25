import "server-only";
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { PROOFWORK_FUNDERS } from "@/config/network";
import { publicEnv } from "@/config/public-env";
import { db, type Db } from "@/db/client";
import { accounts, campaigns, decisions, escrowOps, funderRequests, payouts, profiles, submissions, xAccounts } from "@/db/schema";
import { leftOver, NO_SUBMISSIONS } from "@/domain/campaign-status";
import { goLiveRefusal } from "@/domain/go-live";
import { idempotencyKey } from "@/lib/ids";
import { closeInFlight } from "./escrow-ops";
import { approveKeyParts, deliverKeyParts } from "./op-keys";
import { listPublicCampaigns, type ListedCampaign } from "./submission";
import { countSubmissionsByCampaign } from "./submission-counts";

/**
 * What the public pages show about campaigns as a whole: the directory rows,
 * the latest payouts and the running totals. Everything here is already
 * public on chain or on a campaign page; no contributor's wallet or X account
 * is returned, and the one wallet that is, the funder's, is in the escrow's
 * own roles.
 */
export interface DirectoryRow extends ListedCampaign {
  /** Team name from the funder's approved access request, when there is one. */
  team: string | null;
  submissions: number;
  paid: number;
}

/**
 * The listed campaigns, open ones first, newest first within each group. One
 * whose funder is blocked is not open: no new prize can be given there, so
 * nobody is sent to do its task. Nor is one whose close was sent and is not
 * recorded yet: it takes no post.
 */
export async function publicDirectory(conn: Db = db, now = new Date()): Promise<DirectoryRow[]> {
  const list = await listPublicCampaigns(conn, now);
  if (list.length === 0) return [];
  const ids = list.map((c) => c.id);
  const counts = await countSubmissionsByCampaign(ids, conn);
  const funders = await conn
    .select({ id: campaigns.id, funder: campaigns.funderPubkey, blockedAt: accounts.blockedAt })
    .from(campaigns)
    .leftJoin(accounts, eq(accounts.pubkey, campaigns.funderPubkey))
    .where(inArray(campaigns.id, ids));
  const teams = await conn
    .select({ pubkey: funderRequests.pubkey, team: funderRequests.team })
    .from(funderRequests)
    .where(and(eq(funderRequests.status, "approved"), inArray(funderRequests.pubkey, [...new Set(funders.map((f) => f.funder))])))
    .orderBy(desc(funderRequests.decidedAt));
  const teamOf = new Map<string, string>();
  // Newest first, so the first name seen for a wallet is its current one.
  for (const t of teams) if (!teamOf.has(t.pubkey)) teamOf.set(t.pubkey, t.team);
  const funderOf = new Map(funders.map((f) => [f.id, f]));
  const rows = list.map((c) => {
    const n = counts.get(c.id);
    const f = funderOf.get(c.id);
    return { ...c, open: c.open && !f?.blockedAt && n?.escrow.sent !== "close", team: teamOf.get(f?.funder ?? "") ?? null, submissions: n?.total ?? 0, paid: n?.paid ?? 0 };
  });
  return [...rows.filter((c) => c.open), ...rows.filter((c) => !c.open)];
}

export interface RecentPayout {
  amount: string;
  releaseTxHash: string;
  releasedAt: Date;
  campaignTitle: string;
  campaignSlug: string;
}

/** Released payouts that carry their transaction, newest first; `contributor` narrows them to one wallet's. */
async function releasedPayouts(limit: number, contributor: string | null, conn: Db): Promise<RecentPayout[]> {
  const rows = await conn
    .select({ amount: payouts.amount, releaseTxHash: payouts.releaseTxHash, releasedAt: payouts.releasedAt, campaignTitle: campaigns.title, campaignSlug: campaigns.slug })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(
      and(
        eq(payouts.status, "released"),
        isNotNull(payouts.releaseTxHash),
        isNotNull(payouts.releasedAt),
        isNull(campaigns.unlistedAt),
        contributor === null ? undefined : eq(submissions.contributorPubkey, contributor),
      ),
    )
    .orderBy(desc(payouts.releasedAt))
    .limit(limit);
  return rows.flatMap((r) => (r.releaseTxHash && r.releasedAt ? [{ ...r, releaseTxHash: r.releaseTxHash, releasedAt: r.releasedAt }] : []));
}

/** The latest released payouts, each with the transaction that paid it. */
export async function recentPayouts(limit = 6, conn: Db = db): Promise<RecentPayout[]> {
  return releasedPayouts(limit, null, conn);
}

/** One contributor's released payouts, for their public profile. */
export async function contributorPayouts(pubkey: string, limit = 50, conn: Db = db): Promise<RecentPayout[]> {
  return releasedPayouts(limit, pubkey, conn);
}

export interface PublicTotals {
  /** Sum of released payouts, a USDC decimal string. */
  paidAmount: string;
  payouts: number;
  /** Decisions that are on chain. */
  decisions: number;
  campaigns: number;
  /** Accounts: wallets that have completed a sign-in on this deployment. */
  registered: number;
  /** Wallets with a connected X account. */
  xVerified: number;
  /** Distinct contributors with a payout released on chain from a listed campaign. */
  paidContributors: number;
  /** Of `campaigns`, those Proofwork funded itself; null on a network where none of its wallets is listed. */
  ownCampaigns: number | null;
}

/**
 * Public figures leave out unlisted campaigns (test runs); the operator's
 * metrics still count them. Accounts and X links are counted whole, per
 * deployment. Counts only: no wallet address leaves here.
 */
export async function publicTotals(conn: Db = db, ownFunders: readonly string[] = PROOFWORK_FUNDERS[publicEnv.network]): Promise<PublicTotals> {
  const [paid] = await conn
    .select({
      amount: sql<string>`coalesce(sum(${payouts.amount}), 0)::text`,
      n: sql<number>`count(*)::int`,
      contributors: sql<number>`count(distinct ${submissions.contributorPubkey}) filter (where ${payouts.releaseTxHash} is not null)::int`,
    })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(and(eq(payouts.status, "released"), isNull(campaigns.unlistedAt)));
  const [decided] = await conn
    .select({ n: sql<number>`count(*)::int` })
    .from(decisions)
    .innerJoin(submissions, eq(submissions.id, decisions.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(and(isNotNull(decisions.txHash), isNull(campaigns.unlistedAt)));
  const [funded] = await conn
    .select({
      n: sql<number>`count(*)::int`,
      own: ownFunders.length > 0 ? sql<number>`count(*) filter (where ${inArray(campaigns.funderPubkey, [...ownFunders])})::int` : sql<null>`null`,
    })
    .from(campaigns)
    .where(and(isNotNull(campaigns.fundedAt), isNull(campaigns.unlistedAt)));
  // A row a block created for a wallet that never signed in is not registered.
  const [registered] = await conn.select({ n: sql<number>`count(*)::int` }).from(accounts).where(isNotNull(accounts.firstSeenAt));
  const [linked] = await conn.select({ n: sql<number>`count(*)::int` }).from(xAccounts);
  return {
    paidAmount: paid?.amount ?? "0",
    payouts: paid?.n ?? 0,
    decisions: decided?.n ?? 0,
    campaigns: funded?.n ?? 0,
    registered: registered?.n ?? 0,
    xVerified: linked?.n ?? 0,
    paidContributors: paid?.contributors ?? 0,
    ownCampaigns: funded?.own ?? null,
  };
}

/** The newest decision already written to Stellar, for the landing's "check it" link; null before the first one. */
export async function latestDecisionId(conn: Db = db): Promise<string | null> {
  const [row] = await conn
    .select({ id: decisions.id })
    .from(decisions)
    .innerJoin(submissions, eq(submissions.id, decisions.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(and(isNotNull(decisions.txHash), isNull(campaigns.unlistedAt)))
    .orderBy(desc(decisions.decidedAt))
    .limit(1);
  return row?.id ?? null;
}

/** At most this many transactions go on the landing's belt. */
const EVIDENCE_TXS = 12;

export interface DecisionEvidence {
  id: string;
  canonicalJson: string;
  /** SHA-256 of `canonicalJson`, the memo of `txHash`. */
  decisionHash: string;
  txHash: string;
  /** The decided submission's own transactions (its milestone's deliver, approve and release, and the decisions on it), newest first. */
  txs: Array<{ label: string; hash: string }>;
}

/**
 * The newest decision already written to Stellar, with its record and the
 * transactions of the submission it decided: what the mainnet landing lets a
 * visitor check. Null before the first one.
 *
 * The milestone append is left out: one append carries a batch of
 * submissions and its key cannot be traced back to one of them.
 */
export async function latestDecisionEvidence(conn: Db = db): Promise<DecisionEvidence | null> {
  const onChain = and(isNotNull(decisions.txHash), ne(decisions.txHash, ""));
  const [row] = await conn
    .select({
      id: decisions.id,
      canonicalJson: decisions.canonicalJson,
      decisionHash: decisions.decisionHash,
      txHash: decisions.txHash,
      submissionId: decisions.submissionId,
      campaignId: campaigns.id,
    })
    .from(decisions)
    .innerJoin(submissions, eq(submissions.id, decisions.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(and(onChain, isNull(campaigns.unlistedAt)))
    .orderBy(desc(decisions.decidedAt), desc(decisions.id))
    .limit(1);
  if (!row?.txHash) return null;
  const [ops, paid, decided] = await Promise.all([
    conn
      .select({ kind: escrowOps.kind, txHash: escrowOps.txHash, at: escrowOps.updatedAt })
      .from(escrowOps)
      .where(
        and(
          eq(escrowOps.campaignId, row.campaignId),
          eq(escrowOps.status, "confirmed"),
          isNotNull(escrowOps.txHash),
          ne(escrowOps.txHash, ""),
          inArray(escrowOps.idempotencyKey, [idempotencyKey(deliverKeyParts(row.campaignId, row.submissionId)), idempotencyKey(approveKeyParts(row.campaignId, row.submissionId))]),
        ),
      ),
    conn
      .select({ txHash: payouts.releaseTxHash, at: payouts.releasedAt })
      .from(payouts)
      .where(and(eq(payouts.submissionId, row.submissionId), eq(payouts.status, "released"), isNotNull(payouts.releaseTxHash), ne(payouts.releaseTxHash, ""))),
    conn
      .select({ ledgerKey: decisions.ledgerKey, txHash: decisions.txHash, at: decisions.decidedAt })
      .from(decisions)
      .where(and(eq(decisions.submissionId, row.submissionId), onChain)),
  ]);
  const txs = [
    ...ops.map((o) => ({ label: o.kind === "approve" ? "Approve" : "Mark delivered", hash: o.txHash, at: o.at })),
    ...paid.map((p) => ({ label: "Release", hash: p.txHash, at: p.at })),
    ...decided.map((d) => ({ label: `Decision ${d.ledgerKey}`, hash: d.txHash, at: d.at })),
  ].flatMap((t) => (t.hash ? [{ label: t.label, hash: t.hash, at: t.at?.getTime() ?? 0 }] : []));
  txs.sort((a, b) => b.at - a.at);
  return {
    id: row.id,
    canonicalJson: row.canonicalJson,
    decisionHash: row.decisionHash,
    txHash: row.txHash,
    txs: txs.slice(0, EVIDENCE_TXS).map(({ label, hash }) => ({ label, hash })),
  };
}

export interface CampaignFacts {
  /** Team name from the funder's approved access request, when there is one. */
  team: string | null;
  /** The funder's wallet, the same one the escrow names. */
  funder: string;
  /** `/u/<funder>` exists for everyone: the wallet saved a name and is not blocked. */
  funderPage: boolean;
  /** The operator blocked the funder's wallet: no post is taken and no new prize can be given while it lasts. */
  funderBlocked: boolean;
  /** The funder has a close on its way, or one that was sent and is not recorded yet: no post is taken meanwhile (`closeInFlight`). */
  closing: boolean;
  /** The campaign's team decides in a sealed review, which has no re-review. */
  sealed: boolean;
  submissions: number;
  /** Still waiting for a review or a re-review. */
  inReview: number;
  /** Passes without a payout that can still be given one: now, or once a block of the funder's wallet ends. */
  toPick: number;
  /** Posts whose pass is on chain, whatever came of it. */
  passed: number;
  /** Payouts at any step: on a winner campaign, the prizes given. */
  given: number;
  paid: number;
  /** Of `given`: prizes and rewards a settled dispute left unpaid. */
  lost: number;
  /** Released to contributors. This and the two below are USDC decimal strings. */
  paidAmount: string;
  /** Sent to somebody else when a dispute over a prize was settled. */
  elsewhere: string;
  /** Still in the escrow by the records, or what was in it at the close (`leftOver`). */
  left: string;
  /** The budget was sent to the escrow and is not recorded there: nobody has asked yet whether it arrived. */
  fundSent: boolean;
  /** No budget is in or on its way, and a rule for new campaigns came to refuse this one (`goLiveRefusal`): it never takes a post. */
  barred: boolean;
}

/** What a campaign's public page says about it beside its own row: who funds it and what became of its posts. `resolver` is `pinnedDisputeResolver()`. */
export async function campaignFacts(campaignId: string, conn: Db = db, resolver: string | null = null): Promise<CampaignFacts> {
  const counts = (await countSubmissionsByCampaign([campaignId], conn)).get(campaignId) ?? NO_SUBMISSIONS;
  const [c] = await conn
    .select({
      funder: campaigns.funderPubkey,
      budget: campaigns.budget,
      rewardAmount: campaigns.rewardAmount,
      prizes: campaigns.prizes,
      disputeResolverPubkey: campaigns.disputeResolverPubkey,
      founderSealedReview: campaigns.founderSealedReview,
      fundedAt: campaigns.fundedAt,
      blockedAt: accounts.blockedAt,
      name: profiles.displayName,
    })
    .from(campaigns)
    .leftJoin(accounts, eq(accounts.pubkey, campaigns.funderPubkey))
    .leftJoin(profiles, eq(profiles.pubkey, campaigns.funderPubkey))
    .where(eq(campaigns.id, campaignId))
    .limit(1);
  const [team] = await conn
    .select({ team: funderRequests.team })
    .from(funderRequests)
    .where(and(eq(funderRequests.pubkey, c?.funder ?? ""), eq(funderRequests.status, "approved")))
    .orderBy(desc(funderRequests.decidedAt))
    .limit(1);
  // A pass is final, so a submission holds at most one.
  const [passed] = await conn
    .select({ n: sql<number>`count(distinct ${submissions.id})::int` })
    .from(submissions)
    .innerJoin(decisions, eq(decisions.submissionId, submissions.id))
    .where(and(eq(submissions.campaignId, campaignId), eq(decisions.outcome, "PASS"), isNotNull(decisions.txHash)));
  const [given] = await conn
    .select({ n: sql<number>`count(*)::int` })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(eq(submissions.campaignId, campaignId));
  const blocked = Boolean(c?.blockedAt);
  const fundSent = counts.escrow.sent === "fund";
  return {
    team: team?.team ?? null,
    funder: c?.funder ?? "",
    funderPage: Boolean(c?.name) && !blocked,
    funderBlocked: blocked,
    closing: await closeInFlight(campaignId, conn),
    sealed: c?.founderSealedReview ?? false,
    submissions: counts.total,
    inReview: counts.inReview,
    toPick: counts.readyToPay - counts.unfinished + (blocked ? counts.blocked : 0),
    passed: passed?.n ?? 0,
    given: given?.n ?? 0,
    paid: counts.paid,
    lost: counts.lost,
    paidAmount: counts.paidAmount,
    elsewhere: counts.escrow.elsewhere,
    left: c ? leftOver(c, counts) : "0",
    fundSent,
    barred: c !== undefined && c.fundedAt === null && !fundSent && goLiveRefusal(c, resolver) !== null,
  };
}

export interface CampaignPayout {
  shortId: string;
  amount: string;
  releaseTxHash: string;
  releasedAt: Date;
  decisionId: string | null;
  /** When the paid post was found deleted on X. Null while it is there. */
  postRemovedAt: Date | null;
}

/** Released payouts of one campaign, newest first, each with the decision that passed it. */
export async function campaignPayouts(campaignId: string, conn: Db = db): Promise<CampaignPayout[]> {
  const rows = await conn
    .select({ submissionId: submissions.id, shortId: submissions.shortId, amount: payouts.amount, releaseTxHash: payouts.releaseTxHash, releasedAt: payouts.releasedAt, postRemovedAt: submissions.postRemovedAt })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(and(eq(submissions.campaignId, campaignId), eq(payouts.status, "released"), isNotNull(payouts.releaseTxHash), isNotNull(payouts.releasedAt)))
    .orderBy(desc(payouts.releasedAt));
  if (rows.length === 0) return [];
  const passed = await conn
    .select({ id: decisions.id, submissionId: decisions.submissionId })
    .from(decisions)
    .where(and(inArray(decisions.submissionId, rows.map((r) => r.submissionId)), eq(decisions.outcome, "PASS")))
    .orderBy(desc(decisions.decidedAt));
  const decisionOf = new Map<string, string>();
  for (const d of passed) if (!decisionOf.has(d.submissionId)) decisionOf.set(d.submissionId, d.id);
  return rows.flatMap((r) =>
    r.releaseTxHash && r.releasedAt
      ? [{ shortId: r.shortId, amount: r.amount, releaseTxHash: r.releaseTxHash, releasedAt: r.releasedAt, decisionId: decisionOf.get(r.submissionId) ?? null, postRemovedAt: r.postRemovedAt }]
      : [],
  );
}
