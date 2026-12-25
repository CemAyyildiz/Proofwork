import "server-only";
import { and, asc, desc, eq, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { campaignIntakeLock, withAdvisoryLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, sealedReviews, submissions, type Campaign, type Decision, type EscrowOp, type Payout, type Submission } from "@/db/schema";
import { deadlinePassed, NO_SUBMISSIONS } from "@/domain/campaign-status";
import { prizeFor } from "@/domain/prizes";
import { canonicalizeSubmissionUrl, postVersionUrl } from "@/domain/submission-url";
import { addAmounts, fromStroops, isTwAmount, netOfFee, toStroops, twStroops } from "@/escrow/amount";
import type { AppendCheck, EscrowMilestone, EscrowPort, EscrowState, LandedCall } from "@/escrow/port";
import { AppError, isAppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { APPROVE_TIME_BUDGET_MS } from "@/lib/duration";
import { log } from "@/lib/logger";
import { blockedAmong, blockedContributor, walletBlocked } from "./moderation";
import { approveKeyParts, deliverKeyParts, releaseKeyParts } from "./op-keys";
import { checkSubmissionPost, postDeleted, postRefusal } from "./post-check";
import { xPostAuthorReader, type PostAuthorReader } from "./submission";
import { countSubmissionsByCampaign } from "./submission-counts";
import { assertAppendsSettled, assertNotClosing, beforeSending, campaignOwnedBy, campaignRoles, findOp, OpUnresolved, ownCloseShown, prepareOp, recordOutsideOp, recordOutsideStep, recordOwnStep, recordServerOp, showsClose, stepConflict, submitOp, type OnConfirmed, type PreparedOp, type Verify } from "./escrow-ops";

/**
 * Payout pipeline (architecture §3.1), per approved submission:
 *
 *   funder selects in UI  →  platform appends milestone   (server key)
 *                         →  platform marks delivered     (server key)
 *                         →  platform approves milestone  (server key)
 *                         →  funder signs release-milestone-funds  (one wallet signature)
 *
 * The release is the funder's final approval, and no server key can make one.
 * The DB mirrors chain state.
 */
export interface FunderSubmissionRow {
  submission: Submission;
  latest: Decision | null;
  payout: Payout | null;
}

/**
 * Legacy campaigns remain controlled by their funder. A founder-sealed
 * campaign instead requires its immutable external release signer for every
 * reward approval/release request; the campaign creator is refused even if it
 * still has the global funder role.
 */
async function campaignForRewardAuthority(campaignId: string, actorPubkey: string, conn: Db): Promise<Campaign> {
  const c = (await conn.select().from(campaigns).where(eq(campaigns.id, campaignId)).limit(1))[0];
  if (!c) throw AppError.notFound("campaign");
  if (c.founderSealedReview) {
    if (!c.releaseSignerPubkey || actorPubkey !== c.releaseSignerPubkey) {
      throw AppError.forbidden("founder-sealed rewards require the configured founder wallet");
    }
    return c;
  }
  return campaignOwnedBy(campaignId, actorPubkey, conn);
}

export async function submissionsForFunder(campaignId: string, conn: Db = db): Promise<FunderSubmissionRow[]> {
  const subs = await conn.select().from(submissions).where(eq(submissions.campaignId, campaignId)).orderBy(asc(submissions.submittedAt));
  if (subs.length === 0) return [];
  const ids = subs.map((s) => s.id);
  const ds = await conn.select().from(decisions).where(inArray(decisions.submissionId, ids)).orderBy(desc(decisions.decidedAt));
  const ps = await conn.select().from(payouts).where(inArray(payouts.submissionId, ids));
  const latest = new Map<string, Decision>();
  for (const d of ds) if (!latest.has(d.submissionId)) latest.set(d.submissionId, d);
  const payoutBySub = new Map(ps.map((p) => [p.submissionId, p]));
  return subs.map((s) => ({ submission: s, latest: latest.get(s.id) ?? null, payout: payoutBySub.get(s.id) ?? null }));
}

/** How long a payout lease holds without renewal; a crashed holder's lease lapses after this. */
export const PAYOUT_LEASE_MS = 10 * 60_000;

/** Extends the caller's lease; throws CONFLICT when another run has taken it. */
export type RenewLease = () => Promise<void>;

/**
 * Runs `fn` while holding the campaign's payout lease, so one approve run at a
 * time touches the escrow. The lease is a token and expiry on the campaign
 * row, not a row lock: the run makes minutes of network calls and must not
 * hold a transaction open. `fn` renews before each chain step; a renewal that
 * finds another token means the lease lapsed and was taken, and aborts.
 */
export async function withPayoutLease<T>(campaignId: string, conn: Db, fn: (renew: RenewLease) => Promise<T>): Promise<T> {
  const token = newId("lease");
  const until = sql`now() + ${`${PAYOUT_LEASE_MS} milliseconds`}::interval`;
  const taken = await conn
    .update(campaigns)
    .set({ payoutLockToken: token, payoutLockUntil: until })
    .where(and(eq(campaigns.id, campaignId), or(isNull(campaigns.payoutLockUntil), lt(campaigns.payoutLockUntil, sql`now()`))))
    .returning({ id: campaigns.id });
  if (taken.length !== 1) throw AppError.conflict("payout run in progress");

  const renew: RenewLease = async () => {
    const kept = await conn
      .update(campaigns)
      .set({ payoutLockUntil: until })
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.payoutLockToken, token)))
      .returning({ id: campaigns.id });
    if (kept.length !== 1) throw AppError.conflict("payout run lost its lease; retry");
  };

  try {
    return await fn(renew);
  } finally {
    try {
      await conn
        .update(campaigns)
        .set({ payoutLockToken: null, payoutLockUntil: null })
        .where(and(eq(campaigns.id, campaignId), eq(campaigns.payoutLockToken, token)));
    } catch (e) {
      // The lease lapses on its own; do not mask the run's own outcome.
      log.warn("payout lease not cleared", { campaignId, err: e instanceof Error ? e.message : String(e) });
    }
  }
}

/**
 * A submission's own milestone on chain: its description starts with
 * `<shortId> ` and it pays the submission's contributor. Never located by
 * index, which depends on what else was appended.
 */
function milestoneOf(milestones: EscrowMilestone[], s: Submission): EscrowMilestone | undefined {
  return milestones.find((m) => m.description.startsWith(`${s.shortId} `) && m.receiver === s.contributorPubkey);
}

/**
 * The post as a payout line names it: by its ID alone. The line stays public
 * on Stellar for good, so the X handle in the submitted link is left out.
 */
const postLink = (s: Submission): string => postVersionUrl(s.postId ?? canonicalizeSubmissionUrl(s.workUrl).statusId);

/** Whether a line is marked delivered with this submission's post. Lines written before carry the link as it was submitted. */
const deliveredWith = (m: EscrowMilestone | undefined, s: Submission): boolean => m !== undefined && [postLink(s), s.workUrl].includes(m.evidence);

async function readMilestone(escrow: EscrowPort, contractId: string, s: Submission): Promise<EscrowMilestone | undefined> {
  return milestoneOf((await escrow.readOnChain(contractId)).milestones, s);
}

/** A prize the escrow has and the node that answered does not show: one node of the RPC pool can be some ledgers behind another. */
const notShownYet = (shortId: string) =>
  new OpUnresolved(`the payout for ${shortId} is on Stellar, but the escrow does not show it yet. Reload the page in a minute and press again to go on from there`);

/** The same for a release: nothing went out, so it is no step that waits for its transaction. */
const notApprovedYet = (shortId: string) =>
  new AppError("ESCROW", `the escrow does not show the approval of ${shortId} yet, so nothing was built. Reload the page in a minute and press Release again`);

const RESOLVED = (shortId: string) => `${shortId} was settled on the escrow by the dispute resolver, so there is nothing left to pay from here`;

/**
 * Why a submission's milestone can no longer be paid from the app, or null.
 * The escrow answers to its own roles, not to the app: a winner may dispute
 * their milestone, the funder may release it from another client, and the
 * resolver settles what is disputed.
 */
function offTheTable(m: EscrowMilestone, shortId: string): string | null {
  if (m.released) return `${shortId} was already released on the escrow, outside Proofwork; write to @proofworkapp on X to have it recorded here`;
  if (m.resolved) return RESOLVED(shortId);
  if (m.disputed) return `${shortId} is in dispute on the escrow contract, so it cannot be paid until the dispute is settled`;
  return null;
}

/** Payout states nothing follows: paid, or settled on the escrow without paying the contributor (`failed`, see `recordSettled`). */
const SETTLED: Array<Payout["status"]> = ["released", "failed"];

/** Pipeline order; a settled payout ranks above every step, so none is written over it. */
const STEP_RANK: Record<Payout["status"], number> = { milestone_added: 0, delivered: 1, approved: 2, released: 3, failed: 3 };

/** Move a payout to `to` only if it is behind it: the DB never walks back. */
async function advancePayout(conn: Db, payoutId: string, to: "delivered" | "approved"): Promise<void> {
  const behind = (Object.keys(STEP_RANK) as Array<Payout["status"]>).filter((s) => STEP_RANK[s] < STEP_RANK[to]);
  await conn
    .update(payouts)
    .set({ status: to })
    .where(and(eq(payouts.id, payoutId), inArray(payouts.status, behind)));
}

/** A place given to one eligible submission on a winner campaign. */
export interface Winner {
  submissionId: string;
  place: number;
}

/** One submission to approve, with its place on a winner campaign (null on a per-post one). */
interface Pick {
  submissionId: string;
  place: number | null;
}

/** The place a winner milestone's description carries: `<shortId> #<place> <url>`. */
const PLACE_IN_DESCRIPTION = /^(\S+) #(\d+) /;

function placeOf(m: EscrowMilestone): { shortId: string; place: number } | null {
  const match = PLACE_IN_DESCRIPTION.exec(m.description);
  return match?.[1] && match[2] ? { shortId: match[1], place: Number(match[2]) } : null;
}

/** The place a reward line names, null for a line without one. */
const placeIn = (m: EscrowMilestone | undefined): number | null => (m && placeOf(m)?.place) ?? null;

/** Refuses a pick that names another place than the one its submission holds already. */
function assertOwnPlace(s: Submission, held: number | null, asked: number | null): void {
  if (held !== asked) throw AppError.conflict(`${s.shortId} already holds ${held === null ? "a payout without a place" : `place ${held}`}`);
}

/**
 * Most picks one approve request takes. Each pick is two platform-signed
 * chain steps; ten fit in a money route's time budget with room to spare.
 * The funder's page sends a larger selection in chunks of this size.
 */
export const MAX_PICKS_PER_APPROVE = 10;

/** What an approve request did. `remaining` are picks it did not start before its time budget ran out: send them again. */
export interface ApproveResult {
  appended: number;
  txHash: string;
  remaining: string[];
}

/** The approve run's time budget, injectable so tests need not wait, and the dry run. */
export interface ApproveRunOptions {
  /** Past this many ms since the run started, no further step is started. Default APPROVE_TIME_BUDGET_MS. */
  budgetMs?: number;
  clock?: () => number;
  /** Check the whole selection as a run would, without the lease or any chain write. */
  dryRun?: boolean;
}

/**
 * Funder's final approval for a set of rubric-passed submissions on a legacy
 * per-post campaign: each is paid the campaign's reward. See `approvePicks`.
 */
export async function approveForPayout(
  campaignId: string,
  submissionIds: string[],
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
  postAuthor: PostAuthorReader = xPostAuthorReader,
  run: ApproveRunOptions = {},
): Promise<ApproveResult> {
  return approvePicks(campaignId, [...new Set(submissionIds)].map((submissionId) => ({ submissionId, place: null })), actor, escrow, conn, postAuthor, run);
}

/**
 * The funder's winners on a winner campaign, after its deadline: each
 * eligible submission gets one place, and its milestone pays that place's
 * prize from the stored list, never an amount from the client. A place goes
 * to one submission and a submission holds one place, checked against the
 * payouts recorded and the milestones on chain. See `approvePicks`.
 */
export async function approveWinners(
  campaignId: string,
  winners: readonly Winner[],
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
  postAuthor: PostAuthorReader = xPostAuthorReader,
  run: ApproveRunOptions = {},
): Promise<ApproveResult> {
  if (new Set(winners.map((w) => w.submissionId)).size !== winners.length) throw AppError.validation("a submission is given more than one place");
  const twice = winners.find((w, i) => winners.findIndex((o) => o.place === w.place) !== i);
  if (twice) throw AppError.conflict(`place ${twice.place} is given twice`);
  return approvePicks(campaignId, winners.map((w) => ({ submissionId: w.submissionId, place: w.place })), actor, escrow, conn, postAuthor, run);
}

/**
 * Who holds each place on a winner campaign: the payouts recorded, then the
 * milestones on chain, whose description names the place. A milestone that
 * landed before its payout row was written still holds its place.
 */
function heldPlaces(rows: readonly FunderSubmissionRow[], milestones: readonly EscrowMilestone[]): Map<number, string> {
  const held = new Map<number, string>();
  for (const r of rows) if (r.payout?.place != null) held.set(r.payout.place, r.submission.id);
  const byShortId = new Map(rows.map((r) => [r.submission.shortId, r.submission]));
  for (const m of milestones) {
    const p = placeOf(m);
    const s = p ? byShortId.get(p.shortId) : undefined;
    if (p && s && m.receiver === s.contributorPubkey && !held.has(p.place)) held.set(p.place, s.id);
  }
  return held;
}

/** Everything an approval needs, read and checked before any chain write. */
interface ApprovalPlan {
  c: Campaign;
  contractId: string;
  /** The picks this run works on: all of them, or only the resumed ones when a new pick was refused. */
  run: FunderSubmissionRow[];
  /** Of `run`, those without their own milestone on chain. */
  missing: FunderSubmissionRow[];
  /** Why the new picks were left out, thrown once the resumed ones are finished. */
  refusal: AppError | null;
  /** Refuses when the escrow, as read, has no room for the picks in `missing`. */
  assertRoom: AppendCheck;
  amountFor: (submissionId: string) => string;
  descriptionFor: (s: Submission) => string;
}

/**
 * Reads and checks an approval without writing to the chain: the campaign,
 * the picks and their places, the chain state, blocks and X, and the funded
 * balance against every new milestone. Returns null when `outOfTime` says so
 * before the X checks.
 */
async function planApproval(
  campaignId: string,
  picks: readonly Pick[],
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db,
  postAuthor: PostAuthorReader,
  renew: RenewLease,
  outOfTime: () => boolean,
): Promise<ApprovalPlan | null> {
  const unique = picks.map((p) => p.submissionId);
  const placeOfPick = new Map(picks.map((p) => [p.submissionId, p.place]));
  const c = await campaignForRewardAuthority(campaignId, actor.pubkey, conn);
  if (!c.escrowContractId || !c.fundedAt) throw AppError.conflict("campaign is not funded");
  if (c.closedAt) throw AppError.conflict("campaign is closed");
  // A close on its way to the chain would leave a milestone appended now unreleasable, as createSubmission refuses too.
  await assertNotClosing(campaignId, conn);
  const contractId = c.escrowContractId;
  const prizes = c.prizes;
  const winners = prizes !== null;
  if (winners && picks.some((p) => p.place === null)) throw AppError.validation("this campaign picks winners: give each submission a place");
  if (!winners && picks.some((p) => p.place !== null)) throw AppError.validation("this campaign pays per post: approve without places");
  if (winners && !deadlinePassed(c, new Date())) throw AppError.conflict("winners are picked after the deadline");

  /** What a pick's milestone pays: its place's prize, or the per-post reward. */
  const amountFor = (submissionId: string): string => {
    const place = placeOfPick.get(submissionId) ?? null;
    if (prizes === null || place === null) return c.rewardAmount;
    const prize = prizeFor(prizes, place);
    if (prize === null) throw AppError.validation(`place ${place} is not one of this campaign's ${prizes.length} prizes`);
    return prize;
  };
  const descriptionFor = (s: Submission): string => {
    const place = placeOfPick.get(s.id) ?? null;
    return place === null ? `${s.shortId} ${postLink(s)}` : `${s.shortId} #${place} ${postLink(s)}`;
  };
  for (const id of unique) amountFor(id);

  const rows = await submissionsForFunder(campaignId, conn);
  const chosen = rows.filter((r) => unique.includes(r.submission.id));
  if (chosen.length !== unique.length) throw AppError.notFound("submission");
  const sealed = c.founderSealedReview
    ? await conn.select().from(sealedReviews).where(inArray(sealedReviews.submissionId, chosen.map((r) => r.submission.id)))
    : [];
  const sealedBySubmission = new Map(sealed.map((round) => [round.submissionId, round]));
  for (const r of chosen) {
    if (r.payout?.status === "released") throw AppError.conflict(`${r.submission.shortId} is already paid`);
    if (!r.payout && r.submission.postRemovedAt) throw postDeleted(r.submission.shortId);
    if (r.submission.status !== "decided" || r.latest?.outcome !== "PASS") {
      throw AppError.conflict(`${r.submission.shortId} has not passed the rubric`);
    }
    if (c.founderSealedReview) {
      const round = sealedBySubmission.get(r.submission.id);
      if (!round || round.status !== "finalized" || !round.receiptVerified || round.finalDecisionId !== r.latest.id) {
        throw AppError.conflict(`${r.submission.shortId} has no verified founder final decision`);
      }
    }
  }

  // Chain first: only submissions without their own milestone need one.
  await renew();
  const state = await escrow.readOnChain(contractId);
  if (outOfTime()) return null;

  // Settled or disputed outside the app: approving it again could not get it paid.
  for (const r of chosen) {
    const own = milestoneOf(state.milestones, r.submission);
    const why = own && !own.approved ? offTheTable(own, r.submission.shortId) : r.payout?.status === "failed" ? RESOLVED(r.submission.shortId) : null;
    if (why) throw AppError.conflict(why);
  }

  // X before any chain write: a post deleted since its PASS cannot win or be paid. An X error refuses with nothing changed.
  // A pick with a payout row or its milestone on chain is resumed as it is: refusing it would strand that milestone.
  // A refused new pick, or a blocked funder with new picks, leaves the new picks out; the resumed ones finish first.
  const isNew = (r: FunderSubmissionRow) => !r.payout && !milestoneOf(state.milestones, r.submission);
  let refusal = await blockRefusal(actor.pubkey, chosen.filter(isNew), conn);
  // A close made here that nobody recorded yet: the funder ended the campaign, so what is left goes back to them.
  if (!refusal && chosen.some(isNew) && (await ownCloseShown(campaignId, async () => showsClose(state), () => escrow, conn))) {
    refusal = AppError.conflict("the campaign is already closed on the escrow, so no more prizes can be given. Press Close to record it");
  }
  // A place given now is gone for a submission still waiting for its review or re-review, so new places wait for those.
  if (!refusal && winners && chosen.some(isNew)) {
    const inReview = await countInReview(campaignId, conn);
    if (inReview > 0) refusal = AppError.conflict(`${inReview} submission(s) still in review; give places once they are decided`);
  }
  for (const r of chosen) {
    if (refusal) break;
    if (!isNew(r)) continue;
    refusal =
      postRefusal(await checkSubmissionPost(r.submission.id, postAuthor, conn), r.submission.shortId) ??
      (await receiverRefusal(escrow, r.submission, amountFor(r.submission.id)));
  }
  const run = refusal ? chosen.filter((r) => !isNew(r)) : chosen;
  const missing = run.filter((r) => !milestoneOf(state.milestones, r.submission));

  if (winners) {
    // A submission holds one place: the one recorded or on the escrow already.
    for (const r of run) {
      const place = placeOfPick.get(r.submission.id) ?? null;
      const own = milestoneOf(state.milestones, r.submission);
      if (r.payout || own) assertOwnPlace(r.submission, r.payout ? r.payout.place : placeIn(own), place);
      if (own && !isTwAmount(toStroops(own.amount), amountFor(r.submission.id))) {
        throw AppError.conflict(`the milestone for ${r.submission.shortId} on chain pays ${own.amount}, not the prize for place ${place}`);
      }
    }
  }

  const shortIdOf = new Map(rows.map((r) => [r.submission.id, r.submission.shortId]));
  const assertPlacesFree = ({ milestones }: EscrowState, wanted: readonly FunderSubmissionRow[]) => {
    const held = heldPlaces(rows, milestones);
    for (const r of wanted) {
      const place = placeOfPick.get(r.submission.id) ?? null;
      const holder = place === null ? undefined : held.get(place);
      if (holder !== undefined && holder !== r.submission.id) {
        throw AppError.conflict(`place ${place} is already given to ${shortIdOf.get(holder) ?? "another submission"}`);
      }
    }
  };
  const assertRoom: AppendCheck = (current) => {
    assertPlacesFree(current, missing);
    if (missing.length === 0) return;
    // Budget check against what is actually still in escrow, for the new rewards only.
    // Milestone 0 is the campaign-close milestone (AD-2): it is never released,
    // only disputed at close, so its stroop is not owed to anyone. Counting it
    // left the last reward unpayable whenever the budget was an exact multiple.
    const committed = current.milestones
      .filter((m, i) => i !== 0 && !m.released && !m.resolved)
      .reduce((acc, m) => acc + toStroops(m.amount), 0n);
    const wanted = missing.map((r) => amountFor(r.submission.id));
    // TW may write a prize one stroop short, and then the budget came one short too (`paysAllCut`): the least it can be is what has to fit.
    const least = wanted.reduce((acc, amount) => acc + twStroops(amount).reduce((a, b) => (a < b ? a : b)), committed);
    if (least > toStroops(current.balance)) {
      throw AppError.conflict(`escrow balance ${current.balance} cannot cover ${wanted.reduce(addAmounts, "0")} more in rewards`);
    }
  };
  if (winners) assertPlacesFree(state, run);
  assertRoom(state);
  return { c, contractId, run, missing, refusal, assertRoom, amountFor, descriptionFor };
}

/** Why none of these new picks can be given a payout: the funder's wallet is blocked, or a contributor's. */
async function blockRefusal(funder: string, picks: readonly FunderSubmissionRow[], conn: Db): Promise<AppError | null> {
  if (picks.length === 0) return null;
  const blocked = await blockedAmong([funder, ...picks.map((r) => r.submission.contributorPubkey)], conn);
  if (blocked.has(funder)) return walletBlocked();
  const theirs = picks.find((r) => blocked.has(r.submission.contributorPubkey));
  return theirs ? blockedContributor(theirs.submission.shortId) : null;
}

/**
 * What a delivery or an approval that did not go through says. Whatever
 * stopped it, the prize was put on the escrow before it and its place is
 * given: pressing again finds out how far it got and goes on from there.
 */
function halfApproved(e: unknown, shortId: string): unknown {
  if (!isAppError(e)) return e;
  const stands = `the payout for ${shortId} is on the escrow, but the next step of its approval`;
  if (e instanceof OpUnresolved) return new OpUnresolved(`${stands} is not confirmed yet. Reload the page in a minute and press again to go on from there`, e.details);
  return new AppError(e.code, `${stands} did not go through. Press again to go on from there`, e.details, { cause: e });
}

/** `e` with the ids of the picks this request finished on chain, so the page can say what landed. */
function withFinished(e: unknown, finished: readonly string[]): unknown {
  if (!isAppError(e)) return e;
  return new AppError(e.code, e.message, { ...(e.details ?? {}), finished: [...finished] }, { cause: e });
}

/**
 * The approval run, resumable, under the campaign's payout lease:
 *
 *   read chain → append the milestones not on chain (one update-escrow)
 *              → re-read chain, record each payout at its own milestone index
 *              → per submission: deliver, then approve, each only if not on chain
 *
 * Chain state decides every skip, so a retry after any partial failure
 * finishes the work without a second chain effect. All steps are
 * platform-signed and move no money.
 *
 * After the first chain read and before any chain write, X is asked whether
 * each newly chosen post still exists; one missing or removed post refuses the
 * whole approval. A pick that already has a payout row or its milestone on
 * chain is a resumed run: it is not re-checked, because refusing it would leave
 * that milestone unreleasable and the campaign unclosable. A new pick is also
 * refused when the funder or its contributor is blocked, which is asked once
 * more right before the append is sent. A refused new pick
 * leaves every new pick out of the run: the resumed picks still finish, and
 * the refusal is thrown after them. A thrown error carries the ids of the
 * picks this request finished (`details.finished`).
 *
 * At most MAX_PICKS_PER_APPROVE picks per call. The time budget is checked
 * before the X checks, before the append and before each deliver and each
 * approve: once it is spent nothing more is started, and the run returns, its
 * lease released, with every unfinished pick as `remaining` for the next call.
 *
 * `dryRun` checks the whole selection, any size, as the run would (places,
 * blocks, X, the funded balance) and writes nothing to the chain.
 */
async function approvePicks(
  campaignId: string,
  picks: readonly Pick[],
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db,
  postAuthor: PostAuthorReader,
  { budgetMs = APPROVE_TIME_BUDGET_MS, clock = Date.now, dryRun = false }: ApproveRunOptions,
): Promise<ApproveResult> {
  const startedAt = clock();
  const outOfTime = () => clock() - startedAt > budgetMs;
  if (!dryRun && picks.length > MAX_PICKS_PER_APPROVE) {
    throw AppError.validation(`approve at most ${MAX_PICKS_PER_APPROVE} submissions per request; send the rest in another request`);
  }
  await campaignForRewardAuthority(campaignId, actor.pubkey, conn);
  if (picks.length === 0) throw AppError.validation("no submissions selected");
  const all = picks.map((p) => p.submissionId);

  if (dryRun) {
    const plan = await planApproval(campaignId, picks, actor, escrow, conn, postAuthor, async () => undefined, () => false);
    if (plan?.refusal) throw plan.refusal;
    return { appended: 0, txHash: "", remaining: [] };
  }

  return withPayoutLease(campaignId, conn, async (renew) => {
    const plan = await planApproval(campaignId, picks, actor, escrow, conn, postAuthor, renew, outOfTime);
    if (!plan || outOfTime()) {
      log.warn("approve run stopped at its time budget", { campaignId, done: 0, remaining: all.length });
      return { appended: 0, txHash: "", remaining: all };
    }
    const { c, contractId, run, missing, refusal, assertRoom, amountFor, descriptionFor } = plan;
    const placeOfPick = new Map(picks.map((p) => [p.submissionId, p.place]));

    let txHash = "";
    if (missing.length > 0) {
      await renew();
      let size = 0;
      const res = await recordServerOp(
        {
          campaignId,
          kind: "append_milestones",
          keyParts: ["append", campaignId, ...missing.map((r) => r.submission.id).sort()],
          run: (beforeSend) =>
            escrow.appendMilestones(
              contractId,
              missing.map((r) => ({
                description: descriptionFor(r.submission),
                amount: amountFor(r.submission.id),
                receiver: r.submission.contributorPubkey,
              })),
              campaignRoles(c),
              async (txHash, maxTime) => {
                // X's answers and the wait for the platform's account take their time: a wallet can have been blocked since the picks were looked at.
                const blocked = await blockRefusal(actor.pubkey, missing, conn);
                if (blocked) throw blocked;
                await beforeSend(txHash, maxTime, size);
              },
              (current) => {
                assertRoom(current);
                size = current.milestones.length + missing.length;
              },
            ),
          // Each submission has its milestone. Whether that is the place and the prize asked for now is looked at below: an earlier try may have named others.
          verify: async () => {
            const { milestones } = await escrow.readOnChain(contractId);
            return missing.every((r) => milestoneOf(milestones, r.submission) !== undefined);
          },
        },
        escrow,
        conn,
      );
      txHash = res.txHash;
    }

    // Every payout points at its own milestone as the chain reports it now.
    await renew();
    const after = await escrow.readOnChain(contractId);
    const plans: Array<{ row: FunderSubmissionRow; milestone: EscrowMilestone; payoutId: string }> = [];
    const own = run.map((r) => {
      const m = milestoneOf(after.milestones, r.submission);
      // The escrow showed it a moment ago, to this run or to an earlier one.
      if (!m) throw notShownYet(r.submission.shortId);
      // A payout is recorded only against a milestone that names its place and pays exactly its amount.
      if (c.prizes !== null) assertOwnPlace(r.submission, placeIn(m), placeOfPick.get(r.submission.id) ?? null);
      if (!isTwAmount(toStroops(m.amount), amountFor(r.submission.id))) {
        throw new AppError("ESCROW", `the milestone for ${r.submission.shortId} on chain pays ${m.amount}, not ${amountFor(r.submission.id)}`);
      }
      return { r, m };
    });
    for (const { r, m } of own) {
      const [p] = await conn
        .insert(payouts)
        .values({
          id: newId("pay"),
          submissionId: r.submission.id,
          milestoneIndex: m.index,
          place: placeOfPick.get(r.submission.id) ?? null,
          amount: amountFor(r.submission.id),
          status: "milestone_added",
        })
        .onConflictDoUpdate({ target: payouts.submissionId, set: { milestoneIndex: m.index }, setWhere: notInArray(payouts.status, SETTLED) })
        .returning({ id: payouts.id });
      if (!p) throw AppError.conflict(`${r.submission.shortId} is already paid`);
      plans.push({ row: r, milestone: m, payoutId: p.id });
    }

    // Deliver and approve per submission, so one failure does not hold back the rest.
    const failures: Array<{ shortId: string; error: unknown }> = [];
    const remaining: string[] = [];
    const finished: string[] = [];
    let stopped = false;
    /** Out of time: this pick and every later one are left for the next request. */
    const stopHere = () => (stopped ||= outOfTime());
    try {
      for (const { row, milestone: m, payoutId } of plans) {
        const s = row.submission;
        if (stopHere()) {
          remaining.push(s.id);
          continue;
        }
        await renew();
        try {
          if (!m.approved && !deliveredWith(m, s)) {
            await recordServerOp(
              {
                campaignId,
                kind: "mark_delivered",
                keyParts: deliverKeyParts(campaignId, s.id),
                run: async (beforeSend) => {
                  const [sub] = await escrow.markDelivered(contractId, [{ index: m.index, evidence: postLink(s) }], beforeSend);
                  if (!sub) throw new AppError("ESCROW", "provider returned no transaction");
                  return sub;
                },
                verify: async () => deliveredWith(await readMilestone(escrow, contractId, s), s),
              },
              escrow,
              conn,
            );
          }
          await advancePayout(conn, payoutId, "delivered");
        } catch (error) {
          failures.push({ shortId: s.shortId, error: halfApproved(error, s.shortId) });
          continue;
        }

        if (stopHere()) {
          remaining.push(s.id);
          continue;
        }
        await renew();
        try {
          if (!m.approved) {
            await recordServerOp(
              {
                campaignId,
                kind: "approve",
                keyParts: approveKeyParts(campaignId, s.id),
                run: async (beforeSend) => {
                  const [sub] = await escrow.approveMilestones(contractId, [m.index], beforeSend);
                  if (!sub) throw new AppError("ESCROW", "provider returned no transaction");
                  return sub;
                },
                verify: async () => (await readMilestone(escrow, contractId, s))?.approved === true,
              },
              escrow,
              conn,
            );
          }
          await advancePayout(conn, payoutId, "approved");
          finished.push(s.id);
        } catch (error) {
          failures.push({ shortId: s.shortId, error: halfApproved(error, s.shortId) });
        }
      }
    } catch (e) {
      // A lost lease or a failed write aborts the loop; what landed before it is reported with it.
      throw withFinished(e, finished);
    } finally {
      // Logged on every exit, including a lost lease that aborts the loop.
      for (const f of failures) {
        log.error("payout step failed", { campaignId, shortId: f.shortId, err: f.error instanceof Error ? f.error.message : String(f.error) });
      }
    }
    const first = failures[0];
    if (first) throw withFinished(first.error, finished);
    if (remaining.length > 0) log.warn("approve run stopped at its time budget", { campaignId, done: finished.length, remaining: remaining.length });
    log.info("payouts approved", { campaignId, count: finished.length, appended: missing.length, appendTx: txHash });
    // The resumed picks are finished; the new ones were left out for this.
    if (refusal) throw withFinished(refusal, finished);
    return { appended: missing.length, txHash, remaining };
  });
}

/** A release is visible once the milestone reads back as released. */
function releaseVisible(escrow: EscrowPort, contractId: string, idx: number): Verify {
  return async () => (await escrow.readOnChain(contractId)).milestones[idx]?.released === true;
}

async function closeOnChain(escrow: EscrowPort, contractId: string): Promise<boolean> {
  return showsClose(await escrow.readOnChain(contractId));
}

/**
 * What the escrow holds once it shows the close, or null when it cannot be
 * read, or only by a node that is behind the last payment on record. Every
 * prize is settled by then and only the return takes money out after it, so
 * this is what goes back to the funder: money that was never part of the
 * budget too. The close stands without it.
 *
 * An escrow that holds less than its prizes left of the budget was emptied, or
 * begun to be, before the close was recorded here. What they left is then what
 * went back.
 */
async function heldAtClose(escrow: EscrowPort, contractId: string, c: Campaign, conn: Db): Promise<string | null> {
  try {
    const state = await escrow.readOnChain(contractId);
    const over = state.milestones.filter((m) => m.index !== 0 && (m.released || m.resolved));
    const recorded = (await submissionsForFunder(c.id, conn)).flatMap(({ payout: p }) => (p && SETTLED.includes(p.status) ? [p.milestoneIndex] : []));
    if (!showsClose(state) || recorded.some((i) => i !== null && !over.some((m) => m.index === i))) return null;
    // What the prizes took: what the records say, and all of one whose end they do not know.
    const { paidAmount, escrow: facts } = (await countSubmissionsByCampaign([c.id], conn)).get(c.id) ?? NO_SUBMISSIONS;
    const taken = [paidAmount, facts.elsewhere, ...over.filter((m) => !recorded.includes(m.index)).map((m) => m.amount)].reduce(addAmounts, "0");
    const left = c.fundedAt === null ? 0n : toStroops(c.budget) - toStroops(taken);
    return left > toStroops(state.balance) ? fromStroops(left) : state.balance;
  } catch (e) {
    log.warn("escrow not readable right after its close; its balance is not kept", { contractId, err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** Mark the released milestone's payout (still `approved`) released with the op's tx hash, and its submission paid. */
function releaseConfirmed(campaignId: string, conn: Db): OnConfirmed {
  return (op: EscrowOp) =>
    conn.transaction(async (tx) => {
      const idx = (op.payload as { milestoneIndex?: number | null }).milestoneIndex;
      if (idx === null || idx === undefined) throw new AppError("INTERNAL", "operation has no milestone index");
      const row = (
        await tx
          .select({ p: payouts })
          .from(payouts)
          .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
          .where(and(eq(submissions.campaignId, campaignId), eq(payouts.milestoneIndex, idx)))
          .limit(1)
      )[0];
      if (!row) throw AppError.notFound("payout");
      const moved = await tx
        .update(payouts)
        .set({ status: "released", releaseTxHash: op.txHash, releasedAt: new Date() })
        .where(and(eq(payouts.id, row.p.id), eq(payouts.status, "approved")))
        .returning({ id: payouts.id });
      if (moved.length === 1 || row.p.status === "released") {
        await tx.update(submissions).set({ status: "paid" }).where(eq(submissions.id, row.p.submissionId));
      }
    });
}

/**
 * Close the campaign and reject whatever is still open. The rejection is a
 * fallback, not a review outcome: createSubmission and requestAppeal refuse
 * while closeInFlight, and prepareClose/confirmClose refuse while any
 * submission is pending or appealed (R1b2).
 */
async function writeClose(campaignId: string, tx: Db): Promise<void> {
  await tx.update(campaigns).set({ closedAt: new Date() }).where(and(eq(campaigns.id, campaignId), isNull(campaigns.closedAt)));
  await tx
    .update(submissions)
    .set({ status: "rejected" })
    .where(and(eq(submissions.campaignId, campaignId), inArray(submissions.status, ["pending", "appealed"])));
}

/**
 * Close the campaign and keep on the close what the escrow held then
 * (`escrowFacts`), once. Under the lock a post and a re-review are stored
 * under: one of them is rejected here or finds the campaign closed.
 */
function closeConfirmed(c: Campaign, contractId: string, escrow: EscrowPort, conn: Db): OnConfirmed {
  return async (op) => {
    const held = await heldAtClose(escrow, contractId, c, conn);
    await withAdvisoryLock(conn, campaignIntakeLock(c.id), async (tx) => {
      await writeClose(c.id, tx);
      if (held === null) return;
      await tx
        .update(escrowOps)
        .set({ payload: sql`${escrowOps.payload} || ${JSON.stringify({ held })}::jsonb` })
        .where(and(eq(escrowOps.id, op.id), sql`${escrowOps.payload}->'held' is null`));
    });
  };
}

/**
 * Why `s`'s contributor cannot be paid `amount` now, or null. The wallet was
 * checked when the post was submitted, but it can drop its trustline, fill it
 * up or be merged away since: its release would fail on chain, and a milestone
 * that cannot be released keeps the campaign from closing. A read that fails
 * refuses too, with nothing changed.
 */
async function receiverRefusal(escrow: EscrowPort, s: Submission, amount: string): Promise<AppError | null> {
  let ready: boolean;
  try {
    ready = await escrow.canReceive(s.contributorPubkey, amount);
  } catch (e) {
    log.warn("receiver check failed", { shortId: s.shortId, err: e instanceof Error ? e.message : String(e) });
    return new AppError("LEDGER", `${s.shortId}: couldn't check the contributor's wallet on Stellar, try again`, undefined, { cause: e });
  }
  return ready ? null : AppError.conflict(`${s.shortId}: the contributor's wallet cannot take this payout now: it has no USDC trustline, or the trustline has no room for it`);
}

/**
 * A release goes by milestone index, so before one is built the escrow is
 * read on chain and the milestone at that index must be this submission's:
 * its description starts `<shortId> `, it pays the submission's contributor
 * and exactly the payout's amount, and it can still be released. Anything
 * else is refused and nothing is built.
 */
async function assertReleaseTarget(escrow: EscrowPort, contractId: string, idx: number, s: Submission, amount: string, unlessOurs: () => void): Promise<EscrowMilestone> {
  const m = (await escrow.readOnChain(contractId)).milestones[idx];
  // No milestone is ever taken off an escrow, and the approval saw this one.
  if (!m) throw notApprovedYet(s.shortId);
  const wrong =
    m.receiver !== s.contributorPubkey
      ? "receiver"
      : !isTwAmount(toStroops(m.amount), amount)
        ? "amount"
        : !m.description.startsWith(`${s.shortId} `)
          ? "description"
          : null;
  if (wrong) {
    log.error("release refused: milestone on chain is not the payout's", { contractId, milestoneIndex: idx, shortId: s.shortId, check: wrong });
    throw new AppError("ESCROW", `milestone ${idx} on chain is not the payout for ${s.shortId}; nothing was built`);
  }
  if (m.released) unlessOurs();
  const settled = offTheTable(m, s.shortId);
  if (settled) throw AppError.conflict(settled);
  return m;
}

/** `e` with the post it is about in front: the provider names neither the post nor the milestone. */
function aboutPost(e: unknown, shortId: string): unknown {
  return isAppError(e) ? new AppError(e.code, `${shortId}: ${e.message}`, e.details, { cause: e }) : e;
}

/**
 * Build the funder's next release transaction among the selected
 * submissions. One at a time on purpose: every envelope carries the funder
 * account's sequence number, so two prepared together cannot both be
 * submitted. The client loops prepare → sign → submit with the same
 * selection until nothing is returned. A selected submission that is not
 * approved, not in this campaign or already released is never built, so the
 * selection is enforced here and not only in the page.
 */
export async function prepareReleaseOp(
  campaignId: string,
  submissionIds: string[],
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<PreparedOp[]> {
  const selected = [...new Set(submissionIds)];
  if (selected.length === 0) throw AppError.validation("no submissions selected");
  const c = await campaignForRewardAuthority(campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("campaign is not funded");
  const kind = "release" as const;
  const wanted: Payout["status"] = "approved";
  const rows = await conn
    .select({ p: payouts, s: submissions })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(and(eq(submissions.campaignId, campaignId), inArray(submissions.id, selected), eq(payouts.status, wanted)))
    .orderBy(asc(payouts.milestoneIndex))
    .limit(1);
  const contractId = c.escrowContractId;
  const out: PreparedOp[] = [];
  for (const { p, s } of rows) {
    if (p.milestoneIndex === null) continue;
    const idx = p.milestoneIndex;
    out.push(
      await prepareOp(
        {
          campaignId,
          kind,
          keyParts: releaseKeyParts(campaignId, idx),
          build: async (unlessOurs) => {
            let m: EscrowMilestone;
            try {
              m = await assertReleaseTarget(escrow, contractId, idx, s, p.amount, unlessOurs);
              // A release to a wallet that cannot take it fails on chain: refuse before the funder signs it.
              const cannotPay = await receiverRefusal(escrow, s, netOfFee(p.amount));
              if (cannotPay) throw cannotPay;
            } catch (e) {
              // One payout that cannot be made holds up the others of the selection. One that only waits does not need to be left out.
              throw selected.length > 1 && isAppError(e) && e.code === "CONFLICT" && !(e instanceof OpUnresolved) ? AppError.conflict(`${e.message}; untick it to release the others`) : e;
            }
            const built = await escrow.buildRelease(contractId, c.releaseSignerPubkey ?? c.funderPubkey, [idx]).catch((e: unknown) => {
              throw m.approved ? aboutPost(e, s.shortId) : notApprovedYet(s.shortId);
            });
            const u = built[0];
            if (!u) throw new AppError("ESCROW", "provider returned no transaction");
            return { unsignedXdr: u.unsignedXdr, milestoneIndex: idx };
          },
          verify: releaseVisible(escrow, contractId, idx),
          onConfirmed: releaseConfirmed(campaignId, conn),
        },
        escrow,
        conn,
      ),
    );
  }
  return out;
}

export async function confirmReleaseOp(
  input: { campaignId: string; opId: string; signedXdr: string },
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<{ txHash: string; milestoneIndex: number }> {
  const c = await campaignForRewardAuthority(input.campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("campaign is not funded");
  const op = await findOp(input.opId, input.campaignId, conn);
  if (op.kind !== "release") throw AppError.validation(`operation is a ${op.kind}, not a release`);
  const idx = (op.payload as { milestoneIndex?: number | null }).milestoneIndex;
  if (idx === null || idx === undefined) throw new AppError("INTERNAL", "operation has no milestone index");
  const res = await submitOp({ ...input, expectedKind: "release", verify: releaseVisible(escrow, c.escrowContractId, idx) }, escrow, conn);
  await releaseConfirmed(input.campaignId, conn)(res.op);
  return { txHash: res.txHash, milestoneIndex: idx };
}

/** The posts the pages count as in review: a sealed one that can no longer be reviewed holds nothing up. */
async function countInReview(campaignId: string, conn: Db): Promise<number> {
  return (await countSubmissionsByCampaign([campaignId], conn)).get(campaignId)?.inReview ?? 0;
}

/**
 * Why a close cannot start yet, or null. An approve run between its append and
 * its payout upsert leaves reward milestones on chain that no payout row shows
 * yet; its lease covers that gap. Unselected PASS submissions (`decided`, no
 * payout) do not block: the remainder comes back to the funder.
 */
async function closeBlocker(c: Campaign, conn: Db): Promise<string | null> {
  if (leaseLive(c)) return "payout run in progress";
  const inReview = await countInReview(c.id, conn);
  return inReview > 0 ? `${inReview} submission(s) still in review; decide them first` : null;
}

async function closeLanded(escrow: EscrowPort, contractId: string): Promise<boolean> {
  try {
    return await closeOnChain(escrow, contractId);
  } catch (e) {
    log.warn("close state not readable", { contractId, err: e instanceof Error ? e.message : String(e) });
    throw AppError.conflict("could not read chain state; retry");
  }
}

function leaseLive(c: Campaign): boolean {
  return c.payoutLockUntil !== null && c.payoutLockUntil.getTime() > Date.now();
}

/**
 * Refuses while a payout is still to be made. Where the records say one is,
 * the escrow decides: a milestone released or settled by the resolver outside
 * the app has nothing left to release, and must not hold the close up until
 * its transaction is recorded (`recordSettled`). A release of the app's own
 * whose answer was lost is recorded here: once the campaign is closed no page
 * offers Release any more. A prize in dispute does hold the close up: the
 * remainder's sweep would take it along.
 */
async function assertPayoutsSettled(c: Campaign, contractId: string, escrow: EscrowPort, conn: Db): Promise<void> {
  const recorded = await conn
    .select({ s: submissions, status: payouts.status, idx: payouts.milestoneIndex })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(and(eq(submissions.campaignId, c.id), notInArray(payouts.status, SETTLED)))
    .orderBy(asc(payouts.milestoneIndex));
  if (recorded.length === 0) return;
  const { milestones } = await escrow.readOnChain(contractId);
  const own = recorded.map(({ s, status, idx }) => ({ shortId: s.shortId, status, idx, m: milestoneOf(milestones, s) }));
  const open = own.filter(({ m }) => !m?.released && !m?.resolved);
  const disputed = open.filter(({ m }) => m?.disputed).map((o) => o.shortId);
  if (disputed.length > 0) {
    throw AppError.conflict(`${disputed.join(", ")} ${disputed.length === 1 ? "is" : "are"} in dispute on the escrow contract; the campaign can close once that is settled`);
  }
  // Its approval stopped half way: nothing can be released yet.
  const started = open.filter((o) => o.status !== "approved").map((o) => o.shortId);
  if (started.length > 0) {
    const [are, them] = started.length === 1 ? ["is", "it"] : ["are", "them"];
    throw AppError.conflict(`${started.join(", ")} ${are} on the escrow and not approved yet; approve ${them} again and release ${them}, then close`);
  }
  if (open.length > 0) throw AppError.conflict(`${open.length} approved payout(s) still unreleased; release them first`);
  const outside: string[] = [];
  for (const { shortId, idx, m } of own) {
    const ours =
      idx !== null &&
      m?.released === true &&
      (await recordOwnStep({ keyParts: releaseKeyParts(c.id, idx), verify: releaseVisible(escrow, contractId, idx), onConfirmed: releaseConfirmed(c.id, conn) }, escrow, conn).catch((e: unknown) => {
        throw aboutPost(e, shortId);
      }));
    if (!ours) outside.push(shortId);
  }
  if (outside.length > 0) log.warn("payouts settled outside the app are not recorded", { campaignId: c.id, shortIds: outside });
}

/**
 * The payout row of a reward milestone that is on chain without one: an
 * approve run died between its append and its rows. The prize was won and is
 * owed, even when its post was removed since.
 */
async function addMissingPayout(c: Campaign, m: EscrowMilestone, s: Submission, tx: Db): Promise<void> {
  const place = placeOf(m)?.place ?? null;
  const asked = c.prizes === null ? c.rewardAmount : place === null ? null : prizeFor(c.prizes, place);
  const added = await tx
    .insert(payouts)
    .values({
      id: newId("pay"),
      submissionId: s.id,
      milestoneIndex: m.index,
      place: c.prizes === null ? null : place,
      amount: asked !== null && isTwAmount(toStroops(m.amount), asked) ? asked : m.amount,
      status: "milestone_added",
    })
    .onConflictDoNothing()
    .returning({ id: payouts.id });
  if (added.length === 0) return;
  // As a row that had its payout when the post was removed: the removal is recorded, the pass stands.
  await tx.update(submissions).set({ status: "decided" }).where(and(eq(submissions.id, s.id), eq(submissions.status, "rejected")));
  log.warn("reward milestone on chain had no payout; recorded", { campaignId: c.id, shortId: s.shortId, milestoneIndex: m.index });
}

/** The submission a reward milestone belongs to: one that passed, or already has its payout. */
function rewardedBy(m: EscrowMilestone, rows: readonly FunderSubmissionRow[]): FunderSubmissionRow | undefined {
  const row = rows.find((r) => milestoneOf([m], r.submission));
  return row && (row.payout || row.latest?.outcome === "PASS") ? row : undefined;
}

/**
 * Refuses while a reward milestone is open on chain, whatever the records
 * say: a close would leave the escrow with a milestone nobody can release and
 * a remainder nobody can return. A milestone without its payout row gets one
 * here, so the funder's page shows it as started and approving it again
 * finishes it.
 */
async function assertRewardsSettled(c: Campaign, contractId: string, escrow: EscrowPort, conn: Db): Promise<void> {
  const { milestones } = await escrow.readOnChain(contractId);
  await assertAppendsSettled(c.id, milestones.length, escrow, conn);
  const open = milestones.filter((m, i) => i !== 0 && !m.released && !m.resolved);
  if (open.length === 0) return;
  const rows = await submissionsForFunder(c.id, conn);
  const unknown: number[] = [];
  for (const m of open) {
    const row = rewardedBy(m, rows);
    // A second line for a post whose payout is settled at another one: no button here reaches it, however long one waits.
    const second = row?.payout && SETTLED.includes(row.payout.status) && row.payout.milestoneIndex !== m.index;
    if (!row || second) unknown.push(m.index);
    else if (!row.payout) await conn.transaction((tx) => addMissingPayout(c, m, row.submission, tx));
  }
  await assertPayoutsSettled(c, contractId, escrow, conn);
  if (unknown.length > 0) throw AppError.conflict(`milestone(s) ${unknown.join(", ")} still open in the escrow and not paid; contact the operator`);
  // Each of them is settled by the records: the node that answered is behind the last payment.
  throw new OpUnresolved("the escrow does not show the last payment yet. Reload the page in a minute and press again; nothing is signed until then");
}

/**
 * A funded winner campaign's prize pool is public and fixed: it stays in
 * escrow until the deadline, when the funder can give places. Until someone
 * has submitted, nobody is owed a chance at it, so a winner campaign with no
 * submission at all may close early and its budget come back as usual.
 * Per-post campaigns, and an escrow never funded, may close at any time.
 * A submission arriving while the close is prepared is refused
 * (`closeInFlight`), and the confirm checks again under the campaign's intake
 * lock, together with the claim that sends the close.
 */
async function assertWinnerDeadline(c: Campaign, conn: Db): Promise<void> {
  if (c.prizes === null || c.fundedAt === null || deadlinePassed(c, new Date())) return;
  const any = await conn.select({ id: submissions.id }).from(submissions).where(eq(submissions.campaignId, c.id)).limit(1);
  if (any.length > 0) throw AppError.conflict("a winner campaign with submissions closes after its deadline");
}

const closeKeyParts = (campaignId: string) => ["dispute-close", campaignId];

/**
 * The funder closed the campaign with another client: the close milestone is
 * in dispute on the escrow, and a second dispute of it would be refused there.
 * Nothing is signed; the campaign is closed here under the lock a close is
 * sent under. Which transaction did it is not known.
 */
async function recordOutsideClose(c: Campaign, held: string | null, conn: Db): Promise<void> {
  await withAdvisoryLock(conn, campaignIntakeLock(c.id), async (tx) => {
    await assertWinnerDeadline(c, tx);
    const late = await closeBlocker(await campaignOwnedBy(c.id, c.funderPubkey, tx), tx);
    if (late) throw AppError.conflict(late);
    await recordOutsideStep({ campaignId: c.id, kind: "dispute", keyParts: closeKeyParts(c.id), payload: { milestoneIndex: 0, ...(held === null ? {} : { held }) } }, tx);
    await writeClose(c.id, tx);
  });
  log.warn("campaign closed on the escrow outside the app; recorded", { campaignId: c.id });
}

/** Funder closes the campaign: disputes the close milestone so the resolver can sweep the remainder. */
export async function prepareClose(campaignId: string, actor: { pubkey: string }, escrow: EscrowPort, conn: Db = db): Promise<PreparedOp> {
  const c = await campaignOwnedBy(campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("campaign is not funded");
  if (c.closedAt) throw AppError.conflict("campaign already closed");
  const contractId = c.escrowContractId;
  // A close the escrow shows already is only recorded. The app's own is, whatever came in or was reopened since: it
  // rejects what is still open. One made with another client has to meet these rules too (`recordOutsideClose`).
  if (!(await closeLanded(escrow, contractId))) {
    await assertWinnerDeadline(c, conn);
    const blocker = await closeBlocker(c, conn);
    if (blocker) throw AppError.conflict(blocker);
  }
  await assertPayoutsSettled(c, contractId, escrow, conn);
  const prepared = await prepareOp(
    {
      campaignId,
      kind: "dispute",
      keyParts: closeKeyParts(campaignId),
      build: async (unlessOurs) => {
        // Here, after a close already sent was reconciled: that one is recorded whatever is open.
        await assertRewardsSettled(c, contractId, escrow, conn);
        if (await closeLanded(escrow, contractId)) {
          unlessOurs();
          await recordOutsideClose(c, await heldAtClose(escrow, contractId, c, conn), conn);
          throw stepConflict("confirmed", "the campaign was already closed on the escrow contract, outside Proofwork; it is recorded here now");
        }
        const u = (await escrow.buildDispute(contractId, c.funderPubkey, [0]))[0];
        if (!u) throw new AppError("ESCROW", "provider returned no transaction");
        return { unsignedXdr: u.unsignedXdr, milestoneIndex: 0 };
      },
      verify: () => closeOnChain(escrow, contractId),
      onConfirmed: closeConfirmed(c, contractId, escrow, conn),
    },
    escrow,
    conn,
  );
  // A post, a re-review or an approval that began while this was built looks for the row written just now, under this
  // lock or after its own claim, so one of the two sees the other. A wallet that sends what it signs would close over it.
  await withAdvisoryLock(conn, campaignIntakeLock(campaignId), async (tx) => {
    const late = await closeBlocker(await campaignOwnedBy(campaignId, actor.pubkey, tx), tx);
    if (late) throw AppError.conflict(late);
  });
  return prepared;
}

export async function confirmClose(
  input: { campaignId: string; opId: string; signedXdr: string },
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<{ txHash: string }> {
  const c = await campaignOwnedBy(input.campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("campaign is not funded");
  const contractId = c.escrowContractId;
  const op = await findOp(input.opId, input.campaignId, conn);
  if (op.kind !== "dispute") throw AppError.validation(`operation is a ${op.kind}, not a dispute`);
  await beforeSending(op, async () => {
    await assertWinnerDeadline(c, conn);
    // An approve run or a submission may have started after the close was prepared.
    const blocker = await closeBlocker(c, conn);
    if (blocker) throw AppError.conflict(blocker);
    await assertPayoutsSettled(c, contractId, escrow, conn);
    if (op.status === "intent") await assertRewardsSettled(c, contractId, escrow, conn);
  });
  // Checked again with the claim, under the intake lock createSubmission and requestAppeal take: nothing to review lands between.
  const claimGuard = {
    lock: campaignIntakeLock(c.id),
    check: async (tx: Db) => {
      await assertWinnerDeadline(c, tx);
      const late = await closeBlocker(await campaignOwnedBy(c.id, actor.pubkey, tx), tx);
      if (late) throw AppError.conflict(late);
    },
  };
  const res = await submitOp({ ...input, expectedKind: "dispute", verify: () => closeOnChain(escrow, contractId), claimGuard }, escrow, conn);
  await closeConfirmed(c, contractId, escrow, conn)(res.op);
  return { txHash: res.txHash };
}

/** A settlement as `recordSettled` takes it: the call a transaction made on the escrow, its hash and its ledger's time. */
export type Settlement = Extract<LandedCall, { kind: "release" | "resolve" }> & { txHash: string };

/** What `recordSettled` found or wrote. `paid` is what the contributor got, before the escrow's fee. */
export interface SettledPayout {
  shortId: string;
  paid: string;
  /** False when the payout already carried this outcome. */
  written: boolean;
}

/**
 * Record a payout that was settled on the escrow outside the app, from the
 * transaction that did it: a release sent by another client, or the dispute
 * resolver's resolution of a disputed milestone. The caller has read `call`
 * from the network, so nothing here rests on somebody's word; the escrow has
 * to show the outcome too.
 *
 * What the contributor received is what was paid: the whole prize, a part of
 * it after a dispute, or nothing. A payout that brought them nothing becomes
 * `failed`, which is final: its milestone cannot be paid any more. What went
 * to anybody else is kept on the op (`escrowFacts`): it left the escrow too.
 * A settlement may give out less than the prize; the rest stays in the escrow.
 */
export async function recordSettled(c: Campaign, call: Settlement, escrow: EscrowPort, conn: Db = db): Promise<SettledPayout> {
  if (!c.escrowContractId) throw AppError.conflict("campaign has no escrow");
  if (call.index === 0) throw AppError.conflict("milestone 0 is the campaign's close, not a payout; there is nothing to record for it");
  const m = (await escrow.readOnChain(c.escrowContractId)).milestones[call.index];
  if (!m || !(call.kind === "release" ? m.released : m.resolved)) throw AppError.conflict(`the escrow does not show it yet: milestone ${call.index} is not ${call.kind}d there; try again in a minute`);
  const row = rewardedBy(m, await submissionsForFunder(c.id, conn));
  if (!row) throw AppError.conflict(`milestone ${call.index} belongs to no submission of this campaign that won a payout`);
  const s = row.submission;
  const sum = (ds: ReadonlyArray<{ amount: string }>) => ds.reduce((total, d) => addAmounts(total, d.amount), "0");
  const share = call.kind === "release" ? m.amount : sum(call.distributions.filter((d) => d.address === s.contributorPubkey));
  const elsewhere = call.kind === "release" ? "0" : sum(call.distributions.filter((d) => d.address !== s.contributorPubkey));
  const nothing = toStroops(share) === 0n;

  return conn.transaction(async (tx) => {
    if (!row.payout) await addMissingPayout(c, m, s, tx);
    const p = (await tx.select().from(payouts).where(eq(payouts.submissionId, s.id)).for("update"))[0];
    if (!p) throw AppError.notFound("payout");
    if (p.status === "released" && p.releaseTxHash !== call.txHash) {
      throw AppError.conflict(`${s.shortId} is already recorded as paid with another transaction (${p.releaseTxHash ?? "no hash"})`);
    }
    if (p.status === "released" || p.status === "failed") return { shortId: s.shortId, paid: p.status === "released" ? p.amount : "0", written: false };
    // The prize as the campaign names it, unless less than the whole of it went out.
    const amount = isTwAmount(toStroops(share), p.amount) ? p.amount : share;
    if (nothing) {
      await tx.update(payouts).set({ status: "failed" }).where(eq(payouts.id, p.id));
    } else {
      await tx.update(payouts).set({ status: "released", amount, releaseTxHash: call.txHash, releasedAt: call.at }).where(eq(payouts.id, p.id));
      await tx.update(submissions).set({ status: "paid" }).where(eq(submissions.id, s.id));
    }
    await recordOutsideOp({ campaignId: c.id, kind: call.kind, txHash: call.txHash, payload: { milestoneIndex: call.index, ...(toStroops(elsewhere) === 0n ? {} : { elsewhere }) } }, tx);
    log.warn("payout settled outside the app recorded", { campaignId: c.id, shortId: s.shortId, kind: call.kind, txHash: call.txHash, paid: nothing ? "0" : amount });
    return { shortId: s.shortId, paid: nothing ? "0" : amount, written: true };
  });
}

/**
 * The campaign whose escrow is `contractId`. `pnpm escrow:close` asks before
 * it signs anything: a sweep cannot be repeated, so a database that does not
 * know the escrow has to be noticed while nothing has moved yet.
 */
export async function campaignForEscrow(contractId: string, conn: Db = db): Promise<Campaign> {
  const row = (await conn.select().from(campaigns).where(eq(campaigns.escrowContractId, contractId)).limit(1))[0];
  if (!row) throw AppError.notFound("campaign");
  return row;
}

/** A transaction hash as Stellar writes it. */
export const TX_HASH = /^[0-9a-f]{64}$/;

/**
 * Record the resolver's remainder sweep on its campaign. The sweep is done
 * outside the app with the resolver key (`pnpm escrow:close`), which calls
 * this only after the escrow has read back empty. Recording the same hash
 * again changes nothing; a campaign that already carries another remainder
 * hash keeps it and the call is refused.
 */
export async function recordRemainder(campaignId: string, txHash: string, conn: Db = db): Promise<Campaign> {
  if (!TX_HASH.test(txHash)) throw AppError.validation("remainder transaction hash must be 64 lowercase hex characters");
  const [row] = await conn
    .update(campaigns)
    .set({ remainderTxHash: txHash })
    .where(and(eq(campaigns.id, campaignId), or(isNull(campaigns.remainderTxHash), eq(campaigns.remainderTxHash, txHash))))
    .returning();
  if (row) return row;
  const known = await conn.select({ id: campaigns.id }).from(campaigns).where(eq(campaigns.id, campaignId)).limit(1);
  if (known.length === 0) throw AppError.notFound("campaign");
  throw AppError.conflict("another remainder transaction is already recorded for this campaign");
}
