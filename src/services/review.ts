import "server-only";
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, notExists, or, sql } from "drizzle-orm";
import { z } from "zod";
import { campaignIntakeLock, withAdvisoryLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import {
  campaigns,
  decisionIntents,
  decisions,
  payouts,
  reviewTimes,
  roleGrants,
  sealedReviews,
  submissions,
  type Decision,
  type Submission,
} from "@/db/schema";
import { publicFundingSources } from "@/config/env";
import { publicEnv } from "@/config/public-env";
import { plainLines } from "@/domain/plain-text";
import { submissionWrittenAt } from "@/domain/post-date";
import type { ReviewRefusal } from "@/domain/review-refusal";
import { evaluate, reasonCodeSchema, RUBRIC_VERSION, secondsPerSignalSchema, SIGNALS, signalsSchema, validateReason, type SignalId } from "@/domain/rubric";
import { DecisionPendingError, DecisionRejectedError, type DecisionLedger, type SignedDecision } from "@/ledger/decision-ledger";
import { canonicalJson, decisionHash, ledgerKey, rubricVersionOf, type DecisionRecord } from "@/ledger/canonical";
import { AppError, isUniqueViolation } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { log } from "@/lib/logger";
import { canManageCampaign } from "./access";
import { rolesFor } from "./auth";
import { closeShown } from "./escrow-balance";
import { closeInFlight, CLOSING } from "./escrow-ops";
import { assertNotBlocked, blockState, walletBlocked } from "./moderation";
import { checkSubmissionPost, postRefusal } from "./post-check";
import { xPostAuthorReader, type PostAuthorReader } from "./submission";
import { reviewableBy } from "./waiting";
import { otherWalletsOfX } from "./x-account";

/**
 * Blind review queue. The reviewer sees the work URL, a short id and the
 * campaign brief — never the contributor's identity beyond what the URL
 * itself reveals, and never any hint of which submissions were planted
 * (there is no such column, by design).
 */
export interface QueueItem {
  submissionId: string;
  shortId: string;
  workUrl: string;
  submittedAt: Date;
  status: Submission["status"];
  /** When the post was written, from its ID; null when the link carries none. */
  postedAt: Date | null;
  campaign: { id: string; slug: string; title: string; brief: string; deadlineAt: Date; createdAt: Date };
  priorDecision: Decision | null;
  /**
   * Other submissions in the same campaign linked to this one by funding
   * source; null when this wallet's source was not checked. A count only:
   * no address and no id of a linked submission ever reaches the reviewer.
   */
  sharedFundingCount: number | null;
  /** The campaign's funder created this contributor's wallet. A flag only; false also when the wallet's source was not checked. */
  funderCreatedWallet: boolean;
  /** Posts of this contributor that were paid and are gone from X since, across all campaigns. A count only. */
  removedPaidPosts: number;
  /** First not-found answer from X still standing: the post is being re-checked. Null when X last found it. */
  postMissingSince: Date | null;
  /** X answered that the post's author is protected or suspended, since then; PASS is refused while it lasts. Null when not hidden. */
  postHiddenSince: Date | null;
  /** The post's newest version when X last found it edited after submission; null when it was not. */
  postLatestId: string | null;
  /**
   * Other wallets the submission's X account has ever been bound to, before or
   * after this submission, from the link history. A count only: no address reaches the reviewer. 0 for a row stored
   * without an X account.
   */
  xOtherWallets: number;
}

/** What the link rule needs from a submission row. */
export type FundingLinkRow = Pick<Submission, "id" | "campaignId" | "contributorPubkey" | "fundingSource">;

/**
 * Two submissions are linked when the same non-public account created both
 * wallets, or one wallet created the other. Callers pass rows of one campaign
 * whose sources are known.
 */
function fundingLinked(a: FundingLinkRow, b: FundingLinkRow, publicSources: ReadonlySet<string>): boolean {
  const shared = (source: string | null, other: string | null): boolean => source !== null && source === other && !publicSources.has(source);
  return shared(a.fundingSource, b.fundingSource) || shared(a.fundingSource, b.contributorPubkey) || shared(b.fundingSource, a.contributorPubkey);
}

/**
 * Shared-funding count per submission id: how many other submissions of the
 * same campaign it is linked to. Null when the submission's own source is
 * unknown ("not checked"); such a row is never counted for another one either.
 * Rows of different campaigns are never compared.
 */
export function sharedFundingCounts(rows: readonly FundingLinkRow[], publicSources: ReadonlySet<string>): Map<string, number | null> {
  const checkedByCampaign = new Map<string, FundingLinkRow[]>();
  for (const r of rows) {
    if (r.fundingSource === null) continue;
    const group = checkedByCampaign.get(r.campaignId);
    if (group) group.push(r);
    else checkedByCampaign.set(r.campaignId, [r]);
  }
  const counts = new Map<string, number | null>();
  for (const r of rows) {
    if (r.fundingSource === null) {
      counts.set(r.id, null);
      continue;
    }
    const peers = checkedByCampaign.get(r.campaignId) ?? [];
    // A wallet's own earlier row (a post removed from X, then resubmitted) is not another account.
    counts.set(r.id, peers.filter((other) => other.contributorPubkey !== r.contributorPubkey && fundingLinked(r, other, publicSources)).length);
  }
  return counts;
}

/** Link counts for every submission of the given campaigns, decided ones included; withdrawn rows are left out. */
async function campaignFundingCounts(campaignIds: string[], publicSources: ReadonlySet<string>, conn: Db): Promise<Map<string, number | null>> {
  if (campaignIds.length === 0) return new Map();
  const rows = await conn
    .select({ id: submissions.id, campaignId: submissions.campaignId, contributorPubkey: submissions.contributorPubkey, fundingSource: submissions.fundingSource })
    .from(submissions)
    .where(and(inArray(submissions.campaignId, campaignIds), isNull(submissions.withdrawnAt)));
  return sharedFundingCounts(rows, publicSources);
}

/** Per wallet, how many of its paid posts X no longer has. Wallets without one are left out. */
async function removedPaidPosts(pubkeys: string[], conn: Db): Promise<Map<string, number>> {
  if (pubkeys.length === 0) return new Map();
  const rows = await conn
    .select({ pubkey: submissions.contributorPubkey, n: count() })
    .from(submissions)
    .innerJoin(payouts, eq(payouts.submissionId, submissions.id))
    .where(and(inArray(submissions.contributorPubkey, pubkeys), isNotNull(submissions.postRemovedAt), eq(payouts.status, "released")))
    .groupBy(submissions.contributorPubkey);
  return new Map(rows.map((r) => [r.pubkey, r.n]));
}

/** The most submissions the review page shows at once; it asks again once they are done. */
export const QUEUE_LIMIT = 100;

/**
 * What `reviewer` can decide now: up to QUEUE_LIMIT rows, and one more when
 * others are waiting behind them. It leaves out what
 * `decide` would refuse them: campaigns they fund, settle disputes on or entered
 * themselves. Rows of one campaign share one campaign object, so its brief
 * goes to the browser once.
 *
 * Campaigns past their deadline come first, since one open post holds back
 * their winners; then re-reviews; then the rest. Inside each group the order is
 * shuffled per reviewer and stays the same for that reviewer: it says nothing
 * about when a post came in, and two reviewers start on different ones.
 */
export async function reviewQueue(
  reviewer: { pubkey: string },
  conn: Db = db,
  publicSources: ReadonlySet<string> = publicFundingSources(),
  now: Date = new Date(),
): Promise<QueueItem[]> {
  const rows = await conn
    .select({ s: submissions, c: campaigns })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(reviewableBy(reviewer, conn))
    .orderBy(desc(lte(campaigns.deadlineAt, now)), desc(eq(submissions.status, "appealed")), sql`md5(${submissions.id} || ${reviewer.pubkey})`)
    .limit(QUEUE_LIMIT + 1);

  const appealed = rows.filter((r) => r.s.status === "appealed").map((r) => r.s.id);
  const priors = appealed.length
    ? await conn.select().from(decisions).where(inArray(decisions.submissionId, appealed)).orderBy(desc(decisions.decidedAt))
    : [];
  const priorBySub = new Map<string, Decision>();
  for (const d of priors) if (!priorBySub.has(d.submissionId)) priorBySub.set(d.submissionId, d);

  const shared = await campaignFundingCounts([...new Set(rows.map((r) => r.c.id))], publicSources, conn);

  const removed = await removedPaidPosts([...new Set(rows.map((r) => r.s.contributorPubkey))], conn);

  const xWallets = await otherWalletsOfX(rows.map((r) => r.s), conn);

  const shown = new Map<string, QueueItem["campaign"]>();
  for (const { c } of rows) if (!shown.has(c.id)) shown.set(c.id, { id: c.id, slug: c.slug, title: c.title, brief: c.brief, deadlineAt: c.deadlineAt, createdAt: c.createdAt });

  return rows.map((r) => ({
    submissionId: r.s.id,
    shortId: r.s.shortId,
    workUrl: r.s.workUrl,
    submittedAt: r.s.submittedAt,
    status: r.s.status,
    postedAt: submissionWrittenAt(r.s),
    campaign: shown.get(r.c.id) as QueueItem["campaign"],
    priorDecision: priorBySub.get(r.s.id) ?? null,
    sharedFundingCount: shared.get(r.s.id) ?? null,
    funderCreatedWallet: r.s.fundingSource === r.c.funderPubkey && !publicSources.has(r.c.funderPubkey),
    removedPaidPosts: removed.get(r.s.contributorPubkey) ?? 0,
    postMissingSince: r.s.postMissingAt,
    postHiddenSince: r.s.postHiddenAt,
    postLatestId: r.s.postLatestId,
    xOtherWallets: xWallets.get(r.s.id) ?? 0,
  }));
}

/** A refusal the review card acts on: `reason` tells it which. */
function refusal(code: "CONFLICT" | "FORBIDDEN", reason: ReviewRefusal, message: string): AppError {
  return new AppError(code, message, { reason });
}

/** The refusal of a wallet that may not review this campaign, or any. */
export const notAReviewer = () => refusal("FORBIDDEN", "reviewer_role", "requires reviewer role");
const campaignClosed = () => refusal("CONFLICT", "campaign_closed", "campaign is closed");
const alreadyDecided = (message = "submission already decided") => refusal("CONFLICT", "already_decided", message);
/** The refusal while another decision holds the submission. */
const beingRecorded = () => AppError.conflict("a decision for this submission is being recorded; try again in a moment");

/**
 * Why a submission is no longer there to decide: X no longer has its post,
 * this wallet decided it itself (a second tab, or an answer that never
 * arrived), or somebody else did.
 */
async function noLongerOpen(s: Pick<Submission, "id" | "status" | "withdrawnAt">, pubkey: string, conn: Db): Promise<AppError> {
  if (s.withdrawnAt) return refusal("CONFLICT", "post_removed", "the post was removed from X");
  const [latest] = await conn.select({ by: decisions.reviewerPubkey }).from(decisions).where(eq(decisions.submissionId, s.id)).orderBy(desc(decisions.decidedAt)).limit(1);
  if (latest?.by === pubkey) return refusal("CONFLICT", "decided_by_you", "you already recorded a decision for this submission");
  return alreadyDecided(`submission is ${s.status}, not reviewable`);
}

export const decideSchema = z.object({
  submissionId: z.string().min(1).max(64),
  /**
   * What the card was drawn for: the first review, or the one re-review. Answers given for the first must not become the
   * second, which is final. Missing from a page opened before cards said it.
   */
  round: z.enum(["pending", "appealed"]).optional(),
  signals: signalsSchema,
  reasonCode: reasonCodeSchema,
  note: plainLines(3, 1000),
  secondsTotal: z.number().int().min(0).max(24 * 3600),
  secondsPerSignal: secondsPerSignalSchema.default({}),
  /** The shared-funding count the card rendered with; null or missing = it showed "not checked". Bounded to fit the column. */
  sharedFundingCount: z.number().int().min(0).max(100_000).nullable().default(null),
});
export type DecideInput = z.infer<typeof decideSchema>;

/** Internal proof that a founder-sealed decision is coming from its verified round. */
export interface DecideAuthority {
  sealedReviewId?: string;
}

/**
 * A decision in flight younger than this belongs to a request that is still
 * running. Longer than a signed envelope stays valid (DECISION_TX_TIMEOUT_S),
 * so whoever resumes a stale intent finds its transaction either on chain or
 * expired, never still in flight.
 */
export const DECISION_IN_FLIGHT_MS = 2 * 60_000;

/**
 * Records a decision and commits it on-chain in the same call (AD-9). The
 * record is first written as an intent, which only one request per
 * submission can hold. Its transaction is then signed, and the envelope and
 * its hash are stored on the intent before anything is sent. The decision
 * row, its review time and the submission's new status are written together,
 * and only once that hash is on chain.
 *
 * When the network refuses the transaction for good, the intent is removed
 * and the reviewer can record again. When the answer is lost (timeout,
 * server error), the intent stays and `DecisionPendingError` is thrown: the
 * transaction may still land, so nothing new is signed.
 *
 * An intent older than DECISION_IN_FLIGHT_MS is a commit that never finished.
 * The next call takes it over (the caller's own input is not recorded) and
 * looks its stored hash up: on chain, the decision is stored with that hash;
 * not on chain and still valid, the same envelope is sent again. Only once
 * Horizon is past the envelope's time and does not have it does another
 * decision take its place. One submission therefore never gets two different
 * records under its ledger key.
 *
 * Every write to the intent is fenced by the claim's `createdAt`: a request
 * whose intent was taken over stops instead of writing over the new holder.
 *
 * The shared-funding count is the one the card rendered with, posted with the
 * decision and stored beside the review time as given: it is not recomputed
 * here, so the log states what the reviewer saw. It is not part of the record
 * that is hashed and committed, and nothing here derives a signal, outcome or
 * reason from it.
 *
 * Before a PASS, X is asked whether the post still exists
 * (`checkSubmissionPost`); a post that is missing, hidden (protected or suspended author) or removed refuses the PASS.
 * The check is skipped while a commit is running or may already be on chain,
 * so that one is always resumed. It takes seconds, so what the decision rests
 * on is read again once the submission is claimed, before anything is signed.
 * Whether the reviewer may decide is asked again right before the signature.
 *
 * `resumed`: the recorded decision is the one an earlier request had already
 * sent, not this caller's answers.
 */
export async function decide(
  input: DecideInput,
  actor: { pubkey: string },
  ledger: DecisionLedger,
  conn: Db = db,
  authority: DecideAuthority = {},
  postAuthor: PostAuthorReader = xPostAuthorReader,
): Promise<Decision & { resumed: boolean }> {
  // A blocked wallet records no decision, through the reviewer path or a sealed round's finalize.
  await assertNotBlocked(actor.pubkey, conn);
  const reason = validateReason(input.signals, input.reasonCode);
  if (!reason.ok) throw AppError.validation(reason.message);
  const { outcome } = evaluate(input.signals);

  const row = (
    await conn
      .select({ s: submissions, c: campaigns })
      .from(submissions)
      .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
      .where(eq(submissions.id, input.submissionId))
      .limit(1)
  )[0];
  if (!row) throw AppError.notFound("submission");

  // Founder-sealed campaigns never enter the ordinary reviewer path. The only
  // accepted call is the configured release signer finalizing this submission's
  // already receipt-verified round. This is a service backstop, not a UI rule.
  if (row.c.founderSealedReview) {
    if (!row.c.releaseSignerPubkey || actor.pubkey !== row.c.releaseSignerPubkey || !authority.sealedReviewId) {
      throw AppError.forbidden("founder-sealed submissions must be finalized through their verified sealed round");
    }
  } else {
    // Reviewer for this campaign (or globally), and no stake in the outcome:
    // not the contributor, not the wallet whose money pays, not the one who
    // settles disputes over it.
    if (!(await rolesFor(actor.pubkey, row.c.id, conn)).has("reviewer")) throw notAReviewer();
    if (actor.pubkey === row.s.contributorPubkey) throw refusal("FORBIDDEN", "own_campaign", "you cannot review your own submission");
    if (actor.pubkey === row.c.funderPubkey || actor.pubkey === row.c.disputeResolverPubkey) {
      throw refusal("FORBIDDEN", "own_campaign", "you fund this campaign or settle its disputes, so you cannot review its submissions");
    }
    // A reviewer cannot enter a campaign, but a wallet that entered can be made a reviewer later: it must not judge its rivals.
    const entered = (
      await conn
        .select({ id: submissions.id })
        .from(submissions)
        .where(and(eq(submissions.campaignId, row.c.id), eq(submissions.contributorPubkey, actor.pubkey), isNull(submissions.withdrawnAt)))
        .limit(1)
    )[0];
    if (entered) throw refusal("FORBIDDEN", "own_campaign", "you entered this campaign, so you cannot review its submissions");
  }

  if (row.c.closedAt) throw campaignClosed();
  const reviewable = row.s.status === "pending" || row.s.status === "appealed";
  if (!reviewable || (input.round && input.round !== row.s.status)) throw await noLongerOpen(row.s, actor.pubkey, conn);

  if (row.c.founderSealedReview) {
    const sealedReviewId = authority.sealedReviewId ?? "";
    const sealed = (
      await conn
        .select({ id: sealedReviews.id })
        .from(sealedReviews)
        .where(
          and(
            eq(sealedReviews.id, sealedReviewId),
            eq(sealedReviews.submissionId, row.s.id),
            eq(sealedReviews.status, "finalizing"),
            eq(sealedReviews.receiptVerified, true),
          ),
        )
        .limit(1)
    )[0];
    if (!sealed) throw AppError.forbidden("founder-sealed decision has no verified finalizing round");
  }

  const prior = (await conn.select().from(decisions).where(eq(decisions.submissionId, row.s.id)).orderBy(desc(decisions.decidedAt)).limit(1))[0];
  const isAppeal = row.s.status === "appealed";
  if (isAppeal && !prior) throw AppError.conflict("appealed submission has no prior decision");
  if (!isAppeal && prior) throw alreadyDecided();

  const appealOf = isAppeal ? (prior as Decision).id : null;

  // What an earlier request left behind goes first, unless it is on chain or can still get there.
  await clearDeadIntent(row.s.id, appealOf, row.c, actor.pubkey, ledger, conn);

  // A PASS can lead to a payout, so X is asked again whether the post still
  // exists. A FAIL needs no X call. An X error refuses the PASS and changes nothing.
  // A commit that may already be on chain, or one still running, is never blocked by it.
  const held = (
    await conn
      .select({ id: decisionIntents.submissionId })
      .from(decisionIntents)
      .where(and(eq(decisionIntents.submissionId, row.s.id), or(isNotNull(decisionIntents.txHash), gte(decisionIntents.createdAt, new Date(Date.now() - DECISION_IN_FLIGHT_MS)))))
      .limit(1)
  )[0];
  if (outcome === "PASS" && !held) {
    const state = await checkSubmissionPost(row.s.id, postAuthor, conn);
    const refused = postRefusal(state);
    if (refused && state !== "live") throw refusal("CONFLICT", `post_${state}`, refused.message);
  }

  const fresh: DecisionRecord = {
    v: 2,
    rubric: RUBRIC_VERSION,
    submission: row.s.shortId,
    campaign: row.c.slug,
    reviewer: actor.pubkey,
    outcome,
    reason: input.reasonCode,
    signals: input.signals,
    appealOf: isAppeal ? (prior as Decision).decisionHash : null,
    decidedAt: new Date().toISOString(),
  };
  const { intent, resumed } = await claimDecision(
    {
      submissionId: row.s.id,
      reviewerPubkey: actor.pubkey,
      canonicalJson: canonicalJson(fresh),
      input: {
        note: input.note,
        appealOf,
        secondsTotal: input.secondsTotal,
        secondsPerSignal: input.secondsPerSignal,
        sharedFundingCount: input.sharedFundingCount,
      },
    },
    conn,
  );
  if (!resumed) await assertStillOpen(intent, { status: row.s.status, latestId: prior?.id ?? null }, actor.pubkey, conn);
  // The intent's record, not `fresh`: for a resumed intent they differ, and the stored one is what may be on chain.
  const record = JSON.parse(intent.canonicalJson) as DecisionRecord;
  // The name on the record may be another reviewer's. What stops that one is not told to this caller.
  const stopped = async () => {
    const refusal = await decideRefusal(record.reviewer, row.c, conn);
    return refusal && record.reviewer !== actor.pubkey ? beingRecorded() : refusal;
  };
  const { txHash, held: holder } = await commitIntent(intent, record, stopped, ledger, conn);

  const id = newId("dec");
  let decision: Decision | undefined;
  try {
    decision = await conn.transaction(async (tx) => {
      // Fenced: only the claim that still holds the intent stores the decision.
      const released = await tx.delete(decisionIntents).where(heldBy(holder)).returning({ submissionId: decisionIntents.submissionId });
      if (released.length !== 1) throw AppError.conflict("another request took this decision over; reload to see it");
      const [stored] = await tx
        .insert(decisions)
        .values({
          id,
          submissionId: row.s.id,
          reviewerPubkey: record.reviewer,
          outcome: record.outcome,
          reasonCode: record.reason,
          signals: record.signals,
          note: intent.input.note,
          appealOf: intent.input.appealOf,
          canonicalJson: canonicalJson(record),
          decisionHash: decisionHash(record).toString("hex"),
          ledgerKey: ledgerKey(record.submission, record.appealOf !== null),
          txHash,
          decidedAt: new Date(record.decidedAt),
        })
        .returning();
      await tx.insert(reviewTimes).values({
        decisionId: id,
        secondsTotal: intent.input.secondsTotal,
        secondsPerSignal: intent.input.secondsPerSignal,
        blind: true,
        sharedFundingCount: intent.input.sharedFundingCount,
      });
      await tx
        .update(submissions)
        .set({ status: record.outcome === "PASS" ? "decided" : "rejected" })
        // A row withdrawn by a post removal stays out; the decision itself is stored as it landed.
        .where(and(eq(submissions.id, row.s.id), isNull(submissions.withdrawnAt)));
      return stored;
    });
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    // The partial unique indexes on `decision` refused a second first-pass or re-review row. `assertStillOpen` keeps it from
    // coming to this; if it does, the intent must not stay behind and stop the re-review.
    log.error("a decision is on chain without a row: the submission was already decided", { submissionId: row.s.id, txHash });
    await conn.delete(decisionIntents).where(heldBy(holder));
    throw alreadyDecided();
  }
  if (!decision) throw new AppError("INTERNAL", "decision insert returned no row");

  log.info("decision recorded", { decisionId: id, submission: row.s.shortId, outcome: record.outcome, txHash, appeal: isAppeal, resumed });
  return { ...decision, resumed };
}

/**
 * Refuses, and gives the claim back, when the submission was decided or its
 * campaign closed after `decide` read them. The claim is taken by then, and a
 * decision is stored in the same transaction that gives its claim up, so
 * nobody can store another one after this read.
 */
async function assertStillOpen(intent: DecisionIntent, read: { status: Submission["status"]; latestId: string | null }, pubkey: string, conn: Db): Promise<void> {
  const [now] = await conn
    .select({ id: submissions.id, status: submissions.status, withdrawnAt: submissions.withdrawnAt, closedAt: campaigns.closedAt })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(eq(submissions.id, intent.submissionId))
    .limit(1);
  const [latest] = await conn.select({ id: decisions.id }).from(decisions).where(eq(decisions.submissionId, intent.submissionId)).orderBy(desc(decisions.decidedAt)).limit(1);
  const refusal = !now
    ? AppError.notFound("submission")
    : now.closedAt
      ? campaignClosed()
      : (latest?.id ?? null) !== read.latestId || now.status !== read.status
        ? await noLongerOpen(now, pubkey, conn)
        : null;
  if (!refusal) return;
  await conn.delete(decisionIntents).where(heldBy(intent));
  throw refusal;
}

type DecisionIntent = typeof decisionIntents.$inferSelect;

/** The envelope an earlier request signed for this intent, stored before it was sent; null when nothing was signed. */
function envelopeOf(intent: DecisionIntent): SignedDecision | null {
  const { txHash, envelopeXdr, envelopeExpiresAt } = intent;
  return txHash && envelopeXdr && envelopeExpiresAt ? { txHash, envelopeXdr, expiresAt: envelopeExpiresAt } : null;
}

/** The claim that holds an intent: its submission and the `createdAt` it was claimed with. */
function heldBy(intent: Pick<DecisionIntent, "submissionId" | "createdAt">) {
  return and(eq(decisionIntents.submissionId, intent.submissionId), eq(decisionIntents.createdAt, intent.createdAt));
}

/** Waits used while committing; tests shorten them. */
export const reviewTiming = {
  /** One ledger: how long to wait before asking again whether a sent envelope landed. */
  badSeqRecheckMs: 6_000,
};

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Gets the intent's record on chain exactly once and returns the hash of the
 * transaction that carries it, with the intent as now held (its fence moves
 * when the ledger lock is taken). Throws `DecisionRejectedError` (intent
 * freed) when it cannot land, `DecisionPendingError` (intent kept) when it may
 * have. A ledger lock that is never obtained frees an intent nothing was
 * signed for: the reviewer's next answer starts afresh. So does `stopped`,
 * asked before every signature: the operator may have blocked the reviewer, or
 * taken the role, while X or the lock was waited for.
 *
 * On tx_bad_seq: an envelope signed in this call, never sent before, is
 * signed once more from a fresh account load. A stored envelope an earlier
 * request may have sent is never replaced that way: it may sit in a ledger
 * Horizon has not shown yet, so its hash is looked up again after one ledger,
 * twice, and the intent stays until the transaction is known to be lost.
 */
async function commitIntent(
  intent: DecisionIntent,
  record: DecisionRecord,
  stopped: () => Promise<AppError | null>,
  ledger: DecisionLedger,
  conn: Db,
): Promise<{ txHash: string; held: DecisionIntent }> {
  let held = intent;
  const free = (why: string) =>
    conn
      .delete(decisionIntents)
      .where(heldBy(held))
      .catch((cause: unknown) => log.error("decision intent not removed", { submissionId: intent.submissionId, why, err: String(cause) }));

  let signed = envelopeOf(intent);
  if (signed) {
    // A resumed intent whose envelope was sent before: the chain decides what happens next.
    const landed = await ledger.status(signed);
    if (landed === "success") return { txHash: signed.txHash, held };
    if (landed === "failed") {
      await free("stored transaction failed on chain");
      throw new DecisionRejectedError("the stored decision transaction failed on chain");
    }
    if (landed === "lost") {
      log.warn("stored decision envelope expired unseen; signing the same record again", { submissionId: intent.submissionId, txHash: signed.txHash });
      signed = null;
    }
  }

  // Sign and send under the ledger account's lock, so no other decision takes the same sequence number.
  let locked = false;
  const commit = async () => {
    locked = true;
    // The wait for the lock does not count as in flight: the fence moves to now, or this request was taken over meanwhile.
    const claimedAt = new Date();
    const kept = await conn.update(decisionIntents).set({ createdAt: claimedAt }).where(heldBy(held)).returning({ submissionId: decisionIntents.submissionId });
    if (kept.length !== 1) throw AppError.conflict("another request took this decision over; reload to see it");
    held = { ...held, createdAt: claimedAt };

    let current = signed;
    /** The envelope came from the intent: an earlier request may have sent it. */
    let stored = current !== null;
    for (let attempt = 0; ; attempt++) {
      if (!current) {
        const refusal = await stopped();
        if (refusal) {
          await free("its reviewer may no longer decide");
          throw refusal;
        }
        current = await signAndStore(held, record, ledger, conn, free);
        stored = false;
      }
      try {
        await ledger.submit(current);
        return { txHash: current.txHash, held };
      } catch (e) {
        if (!(e instanceof DecisionRejectedError)) {
          // Lost answer: the envelope may still be applied. Keep the intent; a later call looks the hash up.
          throw e instanceof DecisionPendingError ? e : new DecisionPendingError(e);
        }
        // A resent envelope that already landed is refused (tx_bad_seq): check the hash before freeing anything.
        const lookup = async () => {
          try {
            return await ledger.status(current as SignedDecision);
          } catch (err) {
            throw err instanceof DecisionPendingError ? err : new DecisionPendingError(err);
          }
        };
        let landed = await lookup();
        if (landed === "success") return { txHash: current.txHash, held };
        if (stored) {
          // Sent by an earlier request, which is why it can be refused now: give Horizon a ledger to show it, twice.
          for (let i = 0; i < 2 && landed === "open"; i++) {
            await pause(reviewTiming.badSeqRecheckMs);
            landed = await lookup();
          }
          if (landed === "success") return { txHash: current.txHash, held };
          // Freed now, another decision could go on chain beside it.
          if (landed === "open") throw new DecisionPendingError(e);
        } else if (e.badSeq && attempt === 0) {
          // Signed here and refused at its first send: it never went out, so sign again from a fresh account load.
          log.warn("decision refused as tx_bad_seq; signing again with a fresh sequence", { submissionId: intent.submissionId, txHash: current.txHash });
          current = null;
          continue;
        }
        await free("network rejected the transaction");
        throw e;
      }
    }
  };
  try {
    return await ledger.serialize(commit);
  } catch (e) {
    if (!locked && !intent.txHash) await free("ledger lock not taken");
    throw e;
  }
}

/**
 * Signs the record and stores the envelope and its hash on the intent before
 * anything is sent. A signing failure frees the intent: nothing went out.
 */
async function signAndStore(
  intent: DecisionIntent,
  record: DecisionRecord,
  ledger: DecisionLedger,
  conn: Db,
  free: (why: string) => Promise<unknown>,
): Promise<SignedDecision> {
  let signed: SignedDecision;
  try {
    signed = await ledger.sign(record);
  } catch (e) {
    // Nothing was sent: free the submission for another attempt.
    await free("signing failed");
    throw e;
  }
  const stored = await conn
    .update(decisionIntents)
    .set({ txHash: signed.txHash, envelopeXdr: signed.envelopeXdr, envelopeExpiresAt: signed.expiresAt })
    .where(heldBy(intent))
    .returning({ submissionId: decisionIntents.submissionId });
  if (stored.length !== 1) throw AppError.conflict("another request took this decision over; reload to see it");
  return signed;
}

/**
 * Why `pubkey` may not record a decision on this campaign, or null when it
 * may: not blocked, and the reviewer role for it (or globally) on an ordinary
 * campaign, the release signer on a founder-sealed one.
 */
async function decideRefusal(pubkey: string, c: typeof campaigns.$inferSelect, conn: Db): Promise<AppError | null> {
  if (await blockState(pubkey, conn)) return walletBlocked();
  const may = c.founderSealedReview ? c.releaseSignerPubkey !== null && pubkey === c.releaseSignerPubkey : (await rolesFor(pubkey, c.id, conn)).has("reviewer");
  return may ? null : notAReviewer();
}

/**
 * Takes away what an earlier request left behind when it can no longer become
 * this submission's decision, so the caller records its own answers:
 *   - it answers another round (a first decision while the re-review is due):
 *     that round's decision is stored already, whatever became of this one;
 *   - it is older than DECISION_IN_FLIGHT_MS and nothing of it can land: no
 *     envelope was stored (it is stored before it is sent), or its
 *     transaction failed on chain, or it is lost.
 * One that landed stays, to be stored as it landed. One that may still land,
 * or may have landed where Horizon has not looked yet, stays too and is
 * resumed, except in the name of a reviewer who was blocked or lost the role:
 * then the caller is refused until it is known to be lost.
 * The removal is fenced on the intent's `createdAt`, so an intent another
 * request took over meanwhile is left to it.
 */
async function clearDeadIntent(
  submissionId: string,
  appealOf: string | null,
  c: typeof campaigns.$inferSelect,
  actorPubkey: string,
  ledger: DecisionLedger,
  conn: Db,
): Promise<void> {
  const intent = (await conn.select().from(decisionIntents).where(eq(decisionIntents.submissionId, submissionId)).limit(1))[0];
  if (!intent) return;
  const drop = async (why: string) => {
    const removed = await conn.delete(decisionIntents).where(heldBy(intent)).returning({ submissionId: decisionIntents.submissionId });
    if (removed.length === 1) log.warn("discarded an abandoned decision", { submissionId, reviewer: intent.reviewerPubkey, txHash: intent.txHash, why });
  };
  if (intent.input.appealOf !== appealOf) return drop("its round was decided");
  if (Date.now() - intent.createdAt.getTime() <= DECISION_IN_FLIGHT_MS) return;
  const signed = envelopeOf(intent);
  if (!signed) return drop("never signed");
  const landed = await ledger.status(signed);
  if (landed === "success") return;
  if (landed !== "open") return drop(landed === "failed" ? "failed on chain" : "expired unseen");
  if (intent.reviewerPubkey !== actorPubkey && (await decideRefusal(intent.reviewerPubkey, c, conn))) throw beingRecorded();
}

/**
 * Takes the one in-flight slot of a submission. A slot held by a request that
 * is still running is refused. One left behind with a signed envelope that may
 * be on chain changes hands as it was written (`resumed`), with a new
 * `createdAt` that fences out the previous holder, so only one caller goes on
 * with it. One without an envelope is not finished here: `clearDeadIntent`
 * takes it away.
 */
async function claimDecision(
  values: Pick<DecisionIntent, "submissionId" | "reviewerPubkey" | "canonicalJson" | "input">,
  conn: Db,
): Promise<{ intent: DecisionIntent; resumed: boolean }> {
  // Set here, not by the column default: the fence compares this exact value, and JS dates carry milliseconds only.
  const claimedAt = new Date();
  try {
    const [row] = await conn.insert(decisionIntents).values({ ...values, createdAt: claimedAt }).returning();
    if (row) return { intent: row, resumed: false };
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
  }
  const [resumed] = await conn
    .update(decisionIntents)
    .set({ createdAt: claimedAt })
    .where(
      and(
        eq(decisionIntents.submissionId, values.submissionId),
        lt(decisionIntents.createdAt, new Date(claimedAt.getTime() - DECISION_IN_FLIGHT_MS)),
        isNotNull(decisionIntents.txHash),
      ),
    )
    .returning();
  if (!resumed) throw beingRecorded();
  log.warn("resuming a decision whose commit never finished", { submissionId: values.submissionId, reviewer: resumed.reviewerPubkey, txHash: resumed.txHash });
  return { intent: resumed, resumed: true };
}

/** Contributor asks for the one re-review the SOW allows. A blocked wallet cannot. */
export async function requestAppeal(submissionId: string, actor: { pubkey: string }, conn: Db = db): Promise<void> {
  await assertNotBlocked(actor.pubkey, conn);
  const row = (
    await conn
      .select({ s: submissions, c: { id: campaigns.id, slug: campaigns.slug, escrowContractId: campaigns.escrowContractId, closedAt: campaigns.closedAt, sealed: campaigns.founderSealedReview } })
      .from(submissions)
      .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
      .where(eq(submissions.id, submissionId))
      .limit(1)
  )[0];
  if (!row) throw AppError.notFound("submission");
  const { s, c } = row;
  if (s.contributorPubkey !== actor.pubkey) throw AppError.forbidden("not your submission");
  if (c.closedAt) throw AppError.conflict("campaign is closed");
  // A sealed round is final and one per submission: an appeal here could never be decided, and the campaign could never close.
  if (c.sealed) throw AppError.conflict("a founder-sealed decision is final; this campaign has no re-review");
  // The close's confirm would re-reject the appeal without a re-review. The escrow can show one that nobody here has heard of.
  if ((await closeInFlight(c.id, conn)) || (await closeShown(c, conn))) throw AppError.conflict(CLOSING);
  if (s.postRemovedAt) throw AppError.conflict("post was removed from X");
  if (s.status !== "rejected") throw AppError.conflict("only a rejected submission can be appealed");
  const count = (await conn.select({ n: sql<number>`count(*)::int` }).from(decisions).where(eq(decisions.submissionId, s.id)))[0]?.n ?? 0;
  if (count === 0) throw AppError.conflict("no decision to appeal");
  if (count >= 2) throw AppError.conflict("the one re-review has already been used");
  // Under the campaign's intake lock, which a close being sent holds too: either it sees this appeal or this sees the close.
  await withAdvisoryLock(conn, campaignIntakeLock(s.campaignId), async (tx) => {
    if (await closeInFlight(s.campaignId, tx)) throw AppError.conflict(CLOSING);
    // Conditional so an appeal racing a close or another appeal cannot land.
    const moved = await tx
      .update(submissions)
      .set({ status: "appealed" })
      .where(
        and(
          eq(submissions.id, s.id),
          eq(submissions.status, "rejected"),
          isNull(submissions.postRemovedAt),
          notExists(tx.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.id, submissions.campaignId), isNotNull(campaigns.closedAt)))),
        ),
      )
      .returning({ id: submissions.id });
    if (moved.length !== 1) throw AppError.conflict("submission changed concurrently; retry");
  });
}

export async function getDecision(id: string, conn: Db = db) {
  const row = (
    await conn
      .select({ d: decisions, s: submissions, c: campaigns })
      .from(decisions)
      .innerJoin(submissions, eq(submissions.id, decisions.submissionId))
      .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
      .where(eq(decisions.id, id))
      .limit(1)
  )[0];
  return row ?? null;
}

/**
 * Review log export (SOW §6.1 Deliverable 2 evidence): one row per decision,
 * re-reviews included, ordered by decision time. Column names are shared by
 * the CSV and JSON forms. There is no planted/genuine column: that list never
 * enters the app and is joined to this export offline (AD-10).
 *
 * `shared_funding_count` is the count the review card showed for the decision:
 * above 0 the card warned, 0 no link was found, empty the source was not checked.
 * `rubric_version` is read from the stored canonical record: `v1` or `v2`,
 * empty when the record is not one this app wrote. `posted_at` is the time in
 * the post's own X ID, empty when the link holds none.
 */
export const REVIEW_LOG_COLUMNS = [
  "campaign_slug",
  "submission_short_id",
  "work_url",
  "submitted_at",
  "posted_at",
  "contributor_pubkey",
  "decision_id",
  "is_appeal",
  "appeal_of",
  "reviewer_pubkey",
  "rubric_version",
  ...SIGNALS.map((s) => `signal_${s.id}` as const),
  "pass_count",
  "outcome",
  "reason_code",
  "note",
  "decision_hash",
  "ledger_key",
  "tx_hash",
  "explorer_url",
  "decided_at",
  "review_seconds",
  "blind",
  "shared_funding_count",
  "submission_status",
  "payout_status",
  "release_tx_hash",
] as const;

export type ReviewLogColumn = (typeof REVIEW_LOG_COLUMNS)[number];
export type ReviewLogRow = Record<ReviewLogColumn, string | number | boolean | null>;

/**
 * Reviewer (global or for this campaign) or the campaign's own funder; anyone
 * else is refused. Returns whether the caller is that funder. A funder whose
 * access was revoked keeps the log of a campaign it funded (`canManageCampaign`).
 */
async function assertCanReadReviewLog(
  campaign: { id: string; funderPubkey: string; fundedAt: Date | null },
  actor: { pubkey: string },
  conn: Db,
): Promise<{ isFunder: boolean }> {
  const roles = await rolesFor(actor.pubkey, campaign.id, conn);
  const isFunder = canManageCampaign(campaign, { pubkey: actor.pubkey, roles });
  if (isFunder || roles.has("reviewer")) return { isFunder };
  throw AppError.forbidden("review log is for reviewers and the campaign funder");
}

export async function reviewLog(
  campaignId: string,
  actor: { pubkey: string },
  conn: Db = db,
): Promise<{ campaign: { id: string; slug: string }; rows: ReviewLogRow[] }> {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1))[0];
  if (!c) throw AppError.notFound("campaign");
  const { isFunder } = await assertCanReadReviewLog(c, actor, conn);
  // Review stays blind while the campaign is open: only the funder sees contributor keys before close.
  const showContributor = isFunder || c.closedAt !== null;

  const found = await conn
    .select({ d: decisions, s: submissions, t: reviewTimes, p: payouts })
    .from(decisions)
    .innerJoin(submissions, eq(submissions.id, decisions.submissionId))
    .leftJoin(reviewTimes, eq(reviewTimes.decisionId, decisions.id))
    .leftJoin(payouts, eq(payouts.submissionId, submissions.id))
    .where(eq(submissions.campaignId, c.id))
    .orderBy(asc(decisions.decidedAt), asc(decisions.id));

  const rows = found.map(({ d, s, t, p }): ReviewLogRow => {
    const signal = (id: SignalId): boolean | null => (typeof d.signals[id] === "boolean" ? d.signals[id] : null);
    const signals = Object.fromEntries(SIGNALS.map((x) => [`signal_${x.id}`, signal(x.id)])) as Record<`signal_${SignalId}`, boolean | null>;
    return {
      campaign_slug: c.slug,
      submission_short_id: s.shortId,
      work_url: s.workUrl,
      submitted_at: s.submittedAt.toISOString(),
      posted_at: submissionWrittenAt(s)?.toISOString() ?? null,
      contributor_pubkey: showContributor ? s.contributorPubkey : null,
      decision_id: d.id,
      is_appeal: d.appealOf !== null,
      appeal_of: d.appealOf,
      reviewer_pubkey: d.reviewerPubkey,
      rubric_version: rubricVersionOf(d.canonicalJson),
      ...signals,
      pass_count: SIGNALS.filter((x) => d.signals[x.id] === true).length,
      outcome: d.outcome,
      reason_code: d.reasonCode,
      note: d.note,
      decision_hash: d.decisionHash,
      ledger_key: d.ledgerKey,
      tx_hash: d.txHash,
      explorer_url: d.txHash ? publicEnv.explorerTxUrl(d.txHash) : null,
      decided_at: d.decidedAt.toISOString(),
      review_seconds: t?.secondsTotal ?? null,
      blind: t?.blind ?? null,
      shared_funding_count: t?.sharedFundingCount ?? null,
      submission_status: s.status,
      payout_status: p?.status ?? null,
      release_tx_hash: p?.releaseTxHash ?? null,
    };
  });
  return { campaign: { id: c.id, slug: c.slug }, rows };
}

/** Campaigns with at least one decision whose log this reviewer may download, newest first. */
export async function reviewLogCampaigns(actor: { pubkey: string }, conn: Db = db): Promise<Array<{ id: string; slug: string; title: string; decisions: number }>> {
  const grants = await conn
    .select({ campaignId: roleGrants.campaignId })
    .from(roleGrants)
    .where(and(eq(roleGrants.pubkey, actor.pubkey), eq(roleGrants.role, "reviewer")));
  if (grants.length === 0) return [];
  const global = grants.some((g) => g.campaignId === null);
  const scoped = grants.flatMap((g) => (g.campaignId === null ? [] : [g.campaignId]));
  return conn
    .select({ id: campaigns.id, slug: campaigns.slug, title: campaigns.title, decisions: sql<number>`count(${decisions.id})::int` })
    .from(campaigns)
    .innerJoin(submissions, eq(submissions.campaignId, campaigns.id))
    .innerJoin(decisions, eq(decisions.submissionId, submissions.id))
    .where(global ? undefined : inArray(campaigns.id, scoped))
    .groupBy(campaigns.id)
    .orderBy(desc(campaigns.createdAt));
}
