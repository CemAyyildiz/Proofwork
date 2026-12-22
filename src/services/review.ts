import "server-only";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, notExists, sql } from "drizzle-orm";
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
  xAccountLinks,
  type Decision,
  type Submission,
} from "@/db/schema";
import { publicFundingSources } from "@/config/env";
import { publicEnv } from "@/config/public-env";
import { evaluate, reasonCodeSchema, RUBRIC_VERSION, secondsPerSignalSchema, SIGNALS, signalsSchema, validateReason, type SignalId } from "@/domain/rubric";
import { DecisionPendingError, DecisionRejectedError, type DecisionLedger, type SignedDecision } from "@/ledger/decision-ledger";
import { canonicalJson, decisionHash, ledgerKey, rubricVersionOf, type DecisionRecord } from "@/ledger/canonical";
import { AppError, isUniqueViolation } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { log } from "@/lib/logger";
import { canManageCampaign } from "./access";
import { requireRole, rolesFor } from "./auth";
import { closeInFlight } from "./escrow-ops";
import { assertNotBlocked } from "./moderation";
import { checkSubmissionPost, postRefusal } from "./post-check";
import { xPostAuthorReader, type PostAuthorReader } from "./submission";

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
  campaign: { id: string; slug: string; title: string; brief: string; deadlineAt: Date };
  priorDecision: Decision | null;
  /**
   * Other submissions in the same campaign linked to this one by funding
   * source; null when this wallet's source was not checked. A count only:
   * no address and no id of a linked submission ever reaches the reviewer.
   */
  sharedFundingCount: number | null;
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

export async function reviewQueue(conn: Db = db, publicSources: ReadonlySet<string> = publicFundingSources()): Promise<QueueItem[]> {
  const rows = await conn
    .select({ s: submissions, c: campaigns })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(
      and(
        inArray(submissions.status, ["pending", "appealed"]),
        isNull(submissions.postRemovedAt),
        isNull(campaigns.closedAt),
        eq(campaigns.founderSealedReview, false),
      ),
    )
    .orderBy(asc(submissions.status), sql`md5(${submissions.id})`); // stable but not chronological: order reveals nothing

  const appealed = rows.filter((r) => r.s.status === "appealed").map((r) => r.s.id);
  const priors = appealed.length
    ? await conn.select().from(decisions).where(inArray(decisions.submissionId, appealed)).orderBy(desc(decisions.decidedAt))
    : [];
  const priorBySub = new Map<string, Decision>();
  for (const d of priors) if (!priorBySub.has(d.submissionId)) priorBySub.set(d.submissionId, d);

  const shared = await campaignFundingCounts([...new Set(rows.map((r) => r.c.id))], publicSources, conn);

  // One read of the link history for the page; each row then counts the wallets other than its own contributor.
  const xIds = [...new Set(rows.flatMap((r) => (r.s.xUserId === null ? [] : [r.s.xUserId])))];
  const walletsByX = new Map<string, Set<string>>();
  if (xIds.length > 0) {
    const links = await conn
      .selectDistinct({ xUserId: xAccountLinks.xUserId, pubkey: xAccountLinks.pubkey })
      .from(xAccountLinks)
      .where(inArray(xAccountLinks.xUserId, xIds));
    for (const l of links) walletsByX.set(l.xUserId, (walletsByX.get(l.xUserId) ?? new Set()).add(l.pubkey));
  }
  const otherWallets = (s: Submission): number => {
    const wallets = s.xUserId === null ? undefined : walletsByX.get(s.xUserId);
    return wallets ? wallets.size - (wallets.has(s.contributorPubkey) ? 1 : 0) : 0;
  };

  return rows.map((r) => ({
    submissionId: r.s.id,
    shortId: r.s.shortId,
    workUrl: r.s.workUrl,
    submittedAt: r.s.submittedAt,
    status: r.s.status,
    campaign: { id: r.c.id, slug: r.c.slug, title: r.c.title, brief: r.c.brief, deadlineAt: r.c.deadlineAt },
    priorDecision: priorBySub.get(r.s.id) ?? null,
    sharedFundingCount: shared.get(r.s.id) ?? null,
    postMissingSince: r.s.postMissingAt,
    postHiddenSince: r.s.postHiddenAt,
    postLatestId: r.s.postLatestId,
    xOtherWallets: otherWallets(r.s),
  }));
}

export const decideSchema = z.object({
  submissionId: z.string().min(1).max(64),
  signals: signalsSchema,
  reasonCode: reasonCodeSchema,
  note: z.string().trim().min(3).max(1000),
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
 * Slack added to an envelope's maxTime before it is treated as expired. The
 * network checks maxTime against ledger close time, not this server's clock.
 */
export const ENVELOPE_EXPIRY_MARGIN_MS = 60_000;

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
 * not on chain and still valid, the same envelope is sent again; expired, a
 * new envelope is signed for the same record. One submission therefore never
 * gets two different records under its ledger key.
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
 * The check is skipped while an intent is held, so a commit that may already
 * be on chain is always resumed.
 */
export async function decide(
  input: DecideInput,
  actor: { pubkey: string },
  ledger: DecisionLedger,
  conn: Db = db,
  authority: DecideAuthority = {},
  postAuthor: PostAuthorReader = xPostAuthorReader,
): Promise<Decision> {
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
    await requireRole(actor.pubkey, "reviewer", row.c.id, conn);
    if (actor.pubkey === row.s.contributorPubkey) throw AppError.forbidden("you cannot review your own submission");
    if (actor.pubkey === row.c.funderPubkey || actor.pubkey === row.c.disputeResolverPubkey) {
      throw AppError.forbidden("campaign roles cannot review their own campaign");
    }
    // A reviewer cannot enter a campaign, but a wallet that entered can be made a reviewer later: it must not judge its rivals.
    const entered = (
      await conn
        .select({ id: submissions.id })
        .from(submissions)
        .where(and(eq(submissions.campaignId, row.c.id), eq(submissions.contributorPubkey, actor.pubkey), isNull(submissions.withdrawnAt)))
        .limit(1)
    )[0];
    if (entered) throw AppError.forbidden("you entered this campaign, so you cannot review its submissions");
  }

  if (row.c.closedAt) throw AppError.conflict("campaign is closed");
  if (row.s.status !== "pending" && row.s.status !== "appealed") {
    throw AppError.conflict(`submission is ${row.s.status}, not reviewable`);
  }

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
  if (!isAppeal && prior) throw AppError.conflict("submission already decided");

  // An abandoned intent of a reviewer who lost the role is not finished in their name.
  await dropRevokedIntent(row.s.id, row.c, actor.pubkey, ledger, conn);

  // A PASS can lead to a payout, so X is asked again whether the post still
  // exists. A FAIL needs no X call. An X error refuses the PASS and changes nothing.
  // A held intent is a commit that may already be on chain: resuming it is never blocked.
  const held = (await conn.select({ id: decisionIntents.submissionId }).from(decisionIntents).where(eq(decisionIntents.submissionId, row.s.id)).limit(1))[0];
  if (outcome === "PASS" && !held) {
    const refused = postRefusal(await checkSubmissionPost(row.s.id, postAuthor, conn));
    if (refused) throw refused;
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
  const intent = await claimDecision(
    {
      submissionId: row.s.id,
      reviewerPubkey: actor.pubkey,
      canonicalJson: canonicalJson(fresh),
      input: {
        note: input.note,
        appealOf: isAppeal ? (prior as Decision).id : null,
        secondsTotal: input.secondsTotal,
        secondsPerSignal: input.secondsPerSignal,
        sharedFundingCount: input.sharedFundingCount,
      },
    },
    conn,
  );
  // The intent's record, not `fresh`: for a resumed intent they differ, and the stored one is what may be on chain.
  const record = JSON.parse(intent.canonicalJson) as DecisionRecord;
  const { txHash, held: holder } = await commitIntent(intent, record, ledger, conn);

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
    // The partial unique indexes on `decision` refused a second first-pass or re-review row.
    if (isUniqueViolation(e)) throw AppError.conflict("submission already decided");
    throw e;
  }
  if (!decision) throw new AppError("INTERNAL", "decision insert returned no row");

  log.info("decision recorded", { decisionId: id, submission: row.s.shortId, outcome: record.outcome, txHash, appeal: isAppeal });
  return decision;
}

type DecisionIntent = typeof decisionIntents.$inferSelect;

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
 * have.
 *
 * On tx_bad_seq: an envelope signed in this call, never sent before, is
 * signed once more from a fresh account load. A stored envelope an earlier
 * request may have sent is never replaced that way: it may sit in a ledger
 * Horizon has not shown yet, so its hash is looked up again after one ledger,
 * twice, before the intent is freed.
 */
async function commitIntent(intent: DecisionIntent, record: DecisionRecord, ledger: DecisionLedger, conn: Db): Promise<{ txHash: string; held: DecisionIntent }> {
  let held = intent;
  const free = (why: string) =>
    conn
      .delete(decisionIntents)
      .where(heldBy(held))
      .catch((cause: unknown) => log.error("decision intent not removed", { submissionId: intent.submissionId, why, err: String(cause) }));

  let signed: SignedDecision | null =
    intent.txHash && intent.envelopeXdr && intent.envelopeExpiresAt
      ? { txHash: intent.txHash, envelopeXdr: intent.envelopeXdr, expiresAt: intent.envelopeExpiresAt }
      : null;

  if (signed) {
    // A resumed intent whose envelope was sent before: the chain decides what happens next.
    const landed = await ledger.status(signed.txHash);
    if (landed === "success") return { txHash: signed.txHash, held };
    if (landed === "failed") {
      await free("stored transaction failed on chain");
      throw new DecisionRejectedError("the stored decision transaction failed on chain");
    }
    if (Date.now() > signed.expiresAt.getTime() + ENVELOPE_EXPIRY_MARGIN_MS) {
      log.warn("stored decision envelope expired unseen; signing the same record again", { submissionId: intent.submissionId, txHash: signed.txHash });
      signed = null;
    }
  }

  // Sign and send under the ledger account's lock, so no other decision takes the same sequence number.
  return ledger.serialize(async () => {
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
            return await ledger.status((current as SignedDecision).txHash);
          } catch (err) {
            throw err instanceof DecisionPendingError ? err : new DecisionPendingError(err);
          }
        };
        let landed = await lookup();
        if (landed === "success") return { txHash: current.txHash, held };
        if (e.badSeq && stored) {
          // Sent by an earlier request: give Horizon a ledger to show it, twice, before calling it lost.
          for (let i = 0; i < 2 && landed !== "success"; i++) {
            await pause(reviewTiming.badSeqRecheckMs);
            landed = await lookup();
          }
          if (landed === "success") return { txHash: current.txHash, held };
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
  });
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
 * Whether `pubkey` may still record a decision on this campaign: the reviewer
 * role for it (or globally) on an ordinary campaign, the release signer on a
 * founder-sealed one.
 */
async function mayStillDecide(pubkey: string, c: typeof campaigns.$inferSelect, conn: Db): Promise<boolean> {
  if (c.founderSealedReview) return c.releaseSignerPubkey !== null && pubkey === c.releaseSignerPubkey;
  return (await rolesFor(pubkey, c.id, conn)).has("reviewer");
}

/**
 * An intent left behind (older than DECISION_IN_FLIGHT_MS) by another
 * reviewer who no longer holds the role for this campaign is not resumed in
 * their name: it is removed, and the caller decides afresh with its own
 * input. Only when nothing of it can be on chain:
 *   - no envelope stored, or its transaction failed on chain, or it expired
 *     unseen: removed;
 *   - its transaction landed: kept, and resumed as usual: the chain already
 *     holds that decision, signed while the reviewer held the role;
 *   - still possibly in flight: refused, try again once it has expired.
 * The removal is fenced on the intent's `createdAt`, so an intent another
 * request took over meanwhile is left to it.
 */
async function dropRevokedIntent(submissionId: string, c: typeof campaigns.$inferSelect, actorPubkey: string, ledger: DecisionLedger, conn: Db): Promise<void> {
  const intent = (await conn.select().from(decisionIntents).where(eq(decisionIntents.submissionId, submissionId)).limit(1))[0];
  if (!intent || intent.reviewerPubkey === actorPubkey) return;
  if (Date.now() - intent.createdAt.getTime() <= DECISION_IN_FLIGHT_MS) return;
  if (await mayStillDecide(intent.reviewerPubkey, c, conn)) return;

  if (intent.txHash) {
    const landed = await ledger.status(intent.txHash);
    if (landed === "success") return;
    const expired = intent.envelopeExpiresAt !== null && Date.now() > intent.envelopeExpiresAt.getTime() + ENVELOPE_EXPIRY_MARGIN_MS;
    if (landed === "not_found" && !expired) throw AppError.conflict("a decision for this submission is being recorded; try again in a moment");
  }
  const removed = await conn.delete(decisionIntents).where(heldBy(intent)).returning({ submissionId: decisionIntents.submissionId });
  if (removed.length === 1) {
    log.warn("discarded an abandoned decision of a reviewer who lost the role", { submissionId, reviewer: intent.reviewerPubkey, txHash: intent.txHash });
  }
}

/**
 * Takes the one in-flight slot of a submission. A slot held by a request that
 * is still running is refused; a slot left behind by one that never finished
 * is handed over as it was written, with a new `createdAt` that fences out the
 * previous holder, so only one caller resumes it.
 */
async function claimDecision(
  values: Pick<DecisionIntent, "submissionId" | "reviewerPubkey" | "canonicalJson" | "input">,
  conn: Db,
): Promise<DecisionIntent> {
  // Set here, not by the column default: the fence compares this exact value, and JS dates carry milliseconds only.
  const claimedAt = new Date();
  try {
    const [row] = await conn.insert(decisionIntents).values({ ...values, createdAt: claimedAt }).returning();
    if (row) return row;
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
  }
  const staleBefore = new Date(claimedAt.getTime() - DECISION_IN_FLIGHT_MS);
  const [resumed] = await conn
    .update(decisionIntents)
    .set({ createdAt: claimedAt })
    .where(and(eq(decisionIntents.submissionId, values.submissionId), lt(decisionIntents.createdAt, staleBefore)))
    .returning();
  if (!resumed) throw AppError.conflict("a decision for this submission is being recorded; try again in a moment");
  log.warn("resuming a decision whose commit never finished", { submissionId: values.submissionId, reviewer: resumed.reviewerPubkey, txHash: resumed.txHash });
  return resumed;
}

/** Contributor asks for the one re-review the SOW allows. A blocked wallet cannot. */
export async function requestAppeal(submissionId: string, actor: { pubkey: string }, conn: Db = db): Promise<void> {
  await assertNotBlocked(actor.pubkey, conn);
  const row = (
    await conn
      .select({ s: submissions, closedAt: campaigns.closedAt, sealed: campaigns.founderSealedReview })
      .from(submissions)
      .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
      .where(eq(submissions.id, submissionId))
      .limit(1)
  )[0];
  if (!row) throw AppError.notFound("submission");
  const { s } = row;
  if (s.contributorPubkey !== actor.pubkey) throw AppError.forbidden("not your submission");
  if (row.closedAt) throw AppError.conflict("campaign is closed");
  // A sealed round is final and one per submission: an appeal here could never be decided, and the campaign could never close.
  if (row.sealed) throw AppError.conflict("a founder-sealed decision is final; this campaign has no re-review");
  // The close's confirm would re-reject the appeal without a re-review.
  if (await closeInFlight(s.campaignId, conn)) throw AppError.conflict("campaign is closing");
  if (s.postRemovedAt) throw AppError.conflict("post was removed from X");
  if (s.status !== "rejected") throw AppError.conflict("only a rejected submission can be appealed");
  const count = (await conn.select({ n: sql<number>`count(*)::int` }).from(decisions).where(eq(decisions.submissionId, s.id)))[0]?.n ?? 0;
  if (count === 0) throw AppError.conflict("no decision to appeal");
  if (count >= 2) throw AppError.conflict("the one re-review has already been used");
  // Under the campaign's intake lock, which a close being sent holds too: either it sees this appeal or this sees the close.
  await withAdvisoryLock(conn, campaignIntakeLock(s.campaignId), async (tx) => {
    if (await closeInFlight(s.campaignId, tx)) throw AppError.conflict("campaign is closing");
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
 * empty when the record is not one this app wrote.
 */
export const REVIEW_LOG_COLUMNS = [
  "campaign_slug",
  "submission_short_id",
  "work_url",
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
