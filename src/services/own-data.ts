import "server-only";
import { asc, eq, inArray } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import {
  accessLog,
  accounts,
  campaigns,
  decisions,
  funderRequests,
  payouts,
  profiles,
  reviewTimes,
  roleGrants,
  sealedReviewAssignments,
  sessionRevocations,
  submissions,
  xAccountLinks,
  xAccounts,
} from "@/db/schema";
import { postStateOf, type PostState } from "@/domain/post-state";
import { pubkeySchema } from "@/domain/wallet-auth";
import { AppError } from "@/lib/errors";

/**
 * The records Proofwork keeps about one wallet, for that wallet to
 * download. Every read is filtered on the wallet's own key: its profile,
 * account row with any block and its reason, last sign-out, X binding and
 * link history, submissions with their decisions and payouts, funder
 * requests, role grants and the log of role changes and blocks, the campaigns
 * it funds (public fields), and the decisions and sealed-review assignments
 * it made as a reviewer. The only other wallets' data in it is what `/verify`
 * already shows publicly for a decision (the reviewer's wallet, the record
 * and its hash). The operator wallet that decided a request, changed a role
 * or blocked the wallet is left out. Not exported, and named as such on
 * `/data`: sign-in challenges, a decision still being written to Stellar, and
 * the operator's side of a sealed review. All reads share one read-only snapshot, so the parts agree with each other.
 */
export interface OwnData {
  format: "proofwork-own-data/1";
  exportedAt: Date;
  network: string;
  pubkey: string;
  /** `blockedAt` and `blockedReason` are set while ops block the wallet; the ops wallet that did it is left out. */
  account: { firstSeenAt: Date | null; lastSeenAt: Date | null; blockedAt: Date | null; blockedReason: string | null } | null;
  profile: {
    displayName: string | null;
    bio: string | null;
    telegram: string | null;
    country: string | null;
    city: string | null;
    promptedAt: Date;
    updatedAt: Date;
  } | null;
  xAccount: { xUserId: string; connectedAt: Date } | null;
  xAccountLinks: Array<{ xUserId: string; linkedAt: Date; unlinkedAt: Date | null }>;
  submissions: OwnSubmission[];
  /** Every session issued before this time was ended by a sign-out on all devices. */
  sessionsRevokedBefore: Date | null;
  funderRequests: Array<{ id: string; team: string; note: string; status: string; createdAt: Date; decidedAt: Date | null }>;
  roleGrants: Array<{ role: string; campaignId: string | null; grantedAt: Date }>;
  /** Grants and revocations of this wallet's roles, and blocks of the wallet with their reason, without the operator who made them. */
  roleLog: Array<{ id: string; role: string | null; action: string; via: string; campaignId: string | null; requestId: string | null; reason: string | null; at: Date }>;
  fundedCampaigns: Array<{
    id: string;
    slug: string;
    title: string;
    brief: string;
    rewardAmount: string;
    prizes: string[] | null;
    budget: string;
    deadlineAt: Date;
    escrowContractId: string | null;
    fundedAt: Date | null;
    closedAt: Date | null;
    remainderTxHash: string | null;
    createdAt: Date;
  }>;
  /** Decisions this wallet made as a reviewer: the record `/verify` shows. */
  /** `timing`: how long the review took, in seconds, as the review page measured it. Null when none was stored. */
  reviewerDecisions: Array<ExportedDecision & { submissionId: string; timing: { secondsTotal: number; secondsPerSignal: Record<string, number> } | null }>;
  sealedReviewAssignments: Array<{
    id: string;
    sealedReviewId: string;
    commitment: string | null;
    commitTxHash: string | null;
    revealTxHash: string | null;
    revealedReview: Record<string, unknown> | null;
    committedAt: Date | null;
    revealedAt: Date | null;
  }>;
}

/** A decision as `/verify` shows it. */
export interface ExportedDecision {
  id: string;
  reviewerPubkey: string;
  outcome: string;
  reasonCode: string;
  signals: Record<string, boolean>;
  note: string;
  appealOf: string | null;
  canonicalJson: string;
  decisionHash: string;
  ledgerKey: string;
  txHash: string | null;
  decidedAt: Date;
}

const decisionColumns = {
  id: decisions.id,
  submissionId: decisions.submissionId,
  reviewerPubkey: decisions.reviewerPubkey,
  outcome: decisions.outcome,
  reasonCode: decisions.reasonCode,
  signals: decisions.signals,
  note: decisions.note,
  appealOf: decisions.appealOf,
  canonicalJson: decisions.canonicalJson,
  decisionHash: decisions.decisionHash,
  ledgerKey: decisions.ledgerKey,
  txHash: decisions.txHash,
  decidedAt: decisions.decidedAt,
};

export interface OwnSubmission {
  id: string;
  shortId: string;
  campaign: { id: string; slug: string; title: string };
  workUrl: string;
  postId: string | null;
  /** The post's newest version when X last found it edited after submission; null when it was not. */
  postLatestId: string | null;
  xUserId: string | null;
  fundingSource: string | null;
  status: string;
  submittedAt: Date;
  post: {
    /** live, missing (one not-found answer waiting for a second), hidden (author protected or suspended, never a removal) or removed. */
    state: PostState;
    checkedAt: Date | null;
    missingAt: Date | null;
    hiddenAt: Date | null;
    removedAt: Date | null;
    withdrawnAt: Date | null;
  };
  /** `sharedFundingCount`: how many other submissions in the campaign the reviewer was told come from wallets the same account created. Null when that was not checked. */
  decisions: Array<ExportedDecision & { sharedFundingCount: number | null }>;
  payout: {
    id: string;
    place: number | null;
    amount: string;
    status: string;
    milestoneIndex: number | null;
    releaseTxHash: string | null;
    releasedAt: Date | null;
    createdAt: Date;
  } | null;
}

export async function ownData(actor: { pubkey: string }, network: string, conn: Db = db, now = new Date()): Promise<OwnData> {
  const pk = pubkeySchema.safeParse(actor.pubkey);
  if (!pk.success) throw AppError.unauthenticated();
  const pubkey = pk.data;
  return conn.transaction((tx) => readOwnData(tx, pubkey, network, now), { isolationLevel: "repeatable read", accessMode: "read only" });
}

async function readOwnData(conn: Db, pubkey: string, network: string, now: Date): Promise<OwnData> {
  const [account] = await conn
    .select({ firstSeenAt: accounts.firstSeenAt, lastSeenAt: accounts.lastSeenAt, blockedAt: accounts.blockedAt, blockedReason: accounts.blockedReason })
    .from(accounts)
    .where(eq(accounts.pubkey, pubkey))
    .limit(1);
  const [revocation] = await conn
    .select({ revokedBefore: sessionRevocations.revokedBefore })
    .from(sessionRevocations)
    .where(eq(sessionRevocations.pubkey, pubkey))
    .limit(1);
  const [profile] = await conn
    .select({
      displayName: profiles.displayName,
      bio: profiles.bio,
      telegram: profiles.telegram,
      country: profiles.country,
      city: profiles.city,
      promptedAt: profiles.promptedAt,
      updatedAt: profiles.updatedAt,
    })
    .from(profiles)
    .where(eq(profiles.pubkey, pubkey))
    .limit(1);
  const [x] = await conn
    .select({ xUserId: xAccounts.xUserId, connectedAt: xAccounts.connectedAt })
    .from(xAccounts)
    .where(eq(xAccounts.pubkey, pubkey))
    .limit(1);
  // This wallet's own bindings only, never other wallets that held the same X account.
  const links = await conn
    .select({ xUserId: xAccountLinks.xUserId, linkedAt: xAccountLinks.linkedAt, unlinkedAt: xAccountLinks.unlinkedAt })
    .from(xAccountLinks)
    .where(eq(xAccountLinks.pubkey, pubkey))
    .orderBy(asc(xAccountLinks.linkedAt), asc(xAccountLinks.id));

  const subs = await conn
    .select({ s: submissions, campaign: { id: campaigns.id, slug: campaigns.slug, title: campaigns.title } })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(eq(submissions.contributorPubkey, pubkey))
    .orderBy(asc(submissions.submittedAt), asc(submissions.id));
  const ids = subs.map((r) => r.s.id);
  const ds = ids.length
    ? await conn
        .select({ ...decisionColumns, sharedFundingCount: reviewTimes.sharedFundingCount })
        .from(decisions)
        .leftJoin(reviewTimes, eq(reviewTimes.decisionId, decisions.id))
        .where(inArray(decisions.submissionId, ids))
        .orderBy(asc(decisions.decidedAt), asc(decisions.id))
    : [];
  const ps = ids.length ? await conn.select().from(payouts).where(inArray(payouts.submissionId, ids)) : [];

  const requests = await conn
    .select({
      id: funderRequests.id,
      team: funderRequests.team,
      note: funderRequests.note,
      status: funderRequests.status,
      createdAt: funderRequests.createdAt,
      decidedAt: funderRequests.decidedAt,
    })
    .from(funderRequests)
    .where(eq(funderRequests.pubkey, pubkey))
    .orderBy(asc(funderRequests.createdAt));
  const grants = await conn
    .select({ role: roleGrants.role, campaignId: roleGrants.campaignId, grantedAt: roleGrants.grantedAt })
    .from(roleGrants)
    .where(eq(roleGrants.pubkey, pubkey))
    .orderBy(asc(roleGrants.grantedAt));
  const roleLog = await conn
    .select({
      id: accessLog.id,
      role: accessLog.role,
      action: accessLog.action,
      via: accessLog.via,
      campaignId: accessLog.campaignId,
      requestId: accessLog.requestId,
      reason: accessLog.reason,
      at: accessLog.at,
    })
    .from(accessLog)
    .where(eq(accessLog.pubkey, pubkey))
    .orderBy(asc(accessLog.at), asc(accessLog.id));

  const funded = await conn
    .select({
      id: campaigns.id,
      slug: campaigns.slug,
      title: campaigns.title,
      brief: campaigns.brief,
      rewardAmount: campaigns.rewardAmount,
      prizes: campaigns.prizes,
      budget: campaigns.budget,
      deadlineAt: campaigns.deadlineAt,
      escrowContractId: campaigns.escrowContractId,
      fundedAt: campaigns.fundedAt,
      closedAt: campaigns.closedAt,
      remainderTxHash: campaigns.remainderTxHash,
      createdAt: campaigns.createdAt,
    })
    .from(campaigns)
    .where(eq(campaigns.funderPubkey, pubkey))
    .orderBy(asc(campaigns.createdAt), asc(campaigns.id));
  const reviewed = await conn
    .select({ ...decisionColumns, timing: { secondsTotal: reviewTimes.secondsTotal, secondsPerSignal: reviewTimes.secondsPerSignal } })
    .from(decisions)
    .leftJoin(reviewTimes, eq(reviewTimes.decisionId, decisions.id))
    .where(eq(decisions.reviewerPubkey, pubkey))
    .orderBy(asc(decisions.decidedAt), asc(decisions.id));
  const sealed = await conn
    .select({
      id: sealedReviewAssignments.id,
      sealedReviewId: sealedReviewAssignments.sealedReviewId,
      commitment: sealedReviewAssignments.commitment,
      commitTxHash: sealedReviewAssignments.commitTxHash,
      revealTxHash: sealedReviewAssignments.revealTxHash,
      revealedReview: sealedReviewAssignments.revealedReview,
      committedAt: sealedReviewAssignments.committedAt,
      revealedAt: sealedReviewAssignments.revealedAt,
    })
    .from(sealedReviewAssignments)
    .where(eq(sealedReviewAssignments.reviewerPubkey, pubkey))
    .orderBy(asc(sealedReviewAssignments.id));

  return {
    format: "proofwork-own-data/1",
    exportedAt: now,
    network,
    pubkey,
    account: account ?? null,
    sessionsRevokedBefore: revocation?.revokedBefore ?? null,
    profile: profile ?? null,
    xAccount: x ?? null,
    xAccountLinks: links,
    submissions: subs.map(({ s, campaign }) => {
      const p = ps.find((row) => row.submissionId === s.id);
      return {
        id: s.id,
        shortId: s.shortId,
        campaign,
        workUrl: s.workUrl,
        postId: s.postId,
        postLatestId: s.postLatestId,
        xUserId: s.xUserId,
        fundingSource: s.fundingSource,
        status: s.status,
        submittedAt: s.submittedAt,
        post: { state: postStateOf(s), checkedAt: s.postCheckedAt, missingAt: s.postMissingAt, hiddenAt: s.postHiddenAt, removedAt: s.postRemovedAt, withdrawnAt: s.withdrawnAt },
        decisions: ds.filter((d) => d.submissionId === s.id),
        payout: p
          ? {
              id: p.id,
              place: p.place,
              amount: p.amount,
              status: p.status,
              milestoneIndex: p.milestoneIndex,
              releaseTxHash: p.releaseTxHash,
              releasedAt: p.releasedAt,
              createdAt: p.createdAt,
            }
          : null,
      };
    }),
    funderRequests: requests,
    roleGrants: grants,
    roleLog,
    fundedCampaigns: funded,
    reviewerDecisions: reviewed,
    sealedReviewAssignments: sealed,
  };
}

/** `proofwork-<network>-<first 6 of the wallet>.json`. */
export function ownDataFilename(network: string, pubkey: string): string {
  return `proofwork-${network}-${pubkey.slice(0, 6)}.json`;
}
