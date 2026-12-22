import "server-only";
import { and, asc, desc, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { campaignIntakeLock } from "@/db/advisory-lock";
import { db, type Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, sealedReviews, submissions, type Campaign, type Decision, type EscrowOp, type Payout, type Submission } from "@/db/schema";
import { deadlinePassed } from "@/domain/campaign-status";
import { prizeFor } from "@/domain/prizes";
import { addAmounts, isTwAmount, toStroops } from "@/escrow/amount";
import type { EscrowMilestone, EscrowPort } from "@/escrow/port";
import { AppError, isAppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { APPROVE_TIME_BUDGET_MS } from "@/lib/duration";
import { log } from "@/lib/logger";
import { blockedContributor, blockState, walletBlocked } from "./moderation";
import { approveKeyParts, deliverKeyParts } from "./op-keys";
import { checkSubmissionPost, postDeleted, postRefusal } from "./post-check";
import { xPostAuthorReader, type PostAuthorReader } from "./submission";
import { campaignOwnedBy, campaignRoles, closeInFlight, findOp, prepareOp, recordServerOp, submitOp, type OnConfirmed, type PreparedOp, type Verify } from "./escrow-ops";

/**
 * Payout pipeline (architecture §3.1), per approved submission:
 *
 *   funder selects in UI  →  platform appends milestone   (server key)
 *                         →  platform marks delivered     (server key)
 *                         →  platform approves milestone  (server key)
 *                         →  funder signs release-milestone-funds  (one wallet signature)
 *
 * Money only moves on the funder's signature; the release is the funder's
 * final approval. The DB mirrors chain state.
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

async function readMilestone(escrow: EscrowPort, contractId: string, s: Submission): Promise<EscrowMilestone | undefined> {
  return milestoneOf((await escrow.readOnChain(contractId)).milestones, s);
}

/** Pipeline order; `failed` ranks below every step so any confirmed step supersedes it. */
const STEP_RANK: Record<Payout["status"], number> = { failed: -1, milestone_added: 0, delivered: 1, approved: 2, released: 3 };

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
  if (await closeInFlight(campaignId, conn)) throw AppError.conflict("campaign is closing");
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
    return place === null ? `${s.shortId} ${s.workUrl}` : `${s.shortId} #${place} ${s.workUrl}`;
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

  // X before any chain write: a post deleted since its PASS cannot win or be paid. An X error refuses with nothing changed.
  // A pick with a payout row or its milestone on chain is resumed as it is: refusing it would strand that milestone.
  // A refused new pick, or a blocked funder with new picks, leaves the new picks out; the resumed ones finish first.
  const isNew = (r: FunderSubmissionRow) => !r.payout && !milestoneOf(state.milestones, r.submission);
  let refusal: AppError | null = chosen.some(isNew) && (await blockState(actor.pubkey, conn)) ? walletBlocked() : null;
  // A place given now is gone for a submission still waiting for its review or re-review, so new places wait for those.
  if (!refusal && winners && chosen.some(isNew)) {
    const inReview = await countInReview(campaignId, conn);
    if (inReview > 0) refusal = AppError.conflict(`${inReview} submission(s) still in review; give places once they are decided`);
  }
  for (const r of chosen) {
    if (refusal) break;
    if (!isNew(r)) continue;
    refusal = (await blockState(r.submission.contributorPubkey, conn))
      ? blockedContributor(r.submission.shortId)
      : (postRefusal(await checkSubmissionPost(r.submission.id, postAuthor, conn), r.submission.shortId) ??
        (await receiverRefusal(escrow, r.submission)));
  }
  const run = refusal ? chosen.filter((r) => !isNew(r)) : chosen;
  const missing = run.filter((r) => !milestoneOf(state.milestones, r.submission));

  if (winners) {
    // One place per submission and one submission per place, by the records and by the chain.
    const held = heldPlaces(rows, state.milestones);
    const shortIdOf = new Map(rows.map((r) => [r.submission.id, r.submission.shortId]));
    for (const r of run) {
      const place = placeOfPick.get(r.submission.id) ?? null;
      const own = milestoneOf(state.milestones, r.submission);
      const ownPlace = r.payout ? r.payout.place : own ? (placeOf(own)?.place ?? null) : undefined;
      if (ownPlace !== undefined && ownPlace !== place) {
        throw AppError.conflict(`${r.submission.shortId} already holds ${ownPlace === null ? "a payout without a place" : `place ${ownPlace}`}`);
      }
      const holder = place === null ? undefined : held.get(place);
      if (holder !== undefined && holder !== r.submission.id) {
        throw AppError.conflict(`place ${place} is already given to ${shortIdOf.get(holder) ?? "another submission"}`);
      }
      if (own && !isTwAmount(toStroops(own.amount), amountFor(r.submission.id))) {
        throw AppError.conflict(`the milestone for ${r.submission.shortId} on chain pays ${own.amount}, not the prize for place ${place}`);
      }
    }
  }

  if (missing.length > 0) {
    // Budget check against what is actually still in escrow, for the new rewards only.
    // Milestone 0 is the campaign-close milestone (AD-2): it is never released,
    // only disputed at close, so its stroop is not owed to anyone. Counting it
    // left the last reward unpayable whenever the budget was an exact multiple.
    const committed = state.milestones
      .filter((m, i) => i !== 0 && !m.released && !m.resolved)
      .reduce((acc, m) => addAmounts(acc, m.amount), "0");
    const needed = missing.reduce((acc, r) => addAmounts(acc, amountFor(r.submission.id)), "0");
    // A budget TW floored by a stroop when it funded (`twStroops`) still pays its last prize: TW floors that milestone the same way.
    const total = addAmounts(committed, needed);
    if (toStroops(total) > toStroops(state.balance) && !isTwAmount(toStroops(state.balance), total)) {
      throw AppError.conflict(`escrow balance ${state.balance} cannot cover ${needed} more in rewards`);
    }
  }
  return { c, contractId, run, missing, refusal, amountFor, descriptionFor };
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
 * refused when the funder or its contributor is blocked. A refused new pick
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
    const { c, contractId, run, missing, refusal, amountFor, descriptionFor } = plan;
    const placeOfPick = new Map(picks.map((p) => [p.submissionId, p.place]));

    let txHash = "";
    if (missing.length > 0) {
      await renew();
      const res = await recordServerOp(
        {
          campaignId,
          kind: "append_milestones",
          keyParts: ["append", campaignId, ...missing.map((r) => r.submission.id).sort()],
          run: () =>
            escrow.appendMilestones(
              contractId,
              missing.map((r) => ({
                description: descriptionFor(r.submission),
                amount: amountFor(r.submission.id),
                receiver: r.submission.contributorPubkey,
              })),
              campaignRoles(c),
            ),
          // Each milestone landed as asked: this submission's, paying its contributor (milestoneOf) exactly its amount.
          verify: async () => {
            const { milestones } = await escrow.readOnChain(contractId);
            return missing.every((r) => {
              const m = milestoneOf(milestones, r.submission);
              return m !== undefined && m.receiver === r.submission.contributorPubkey && isTwAmount(toStroops(m.amount), amountFor(r.submission.id));
            });
          },
        },
        conn,
      );
      txHash = res.txHash;
    }

    // Every payout points at its own milestone as the chain reports it now.
    await renew();
    const after = await escrow.readOnChain(contractId);
    const plans: Array<{ row: FunderSubmissionRow; milestone: EscrowMilestone; payoutId: string }> = [];
    for (const r of run) {
      const m = milestoneOf(after.milestones, r.submission);
      if (!m) throw new AppError("ESCROW", `milestone for ${r.submission.shortId} not visible on chain`);
      // A payout is recorded only against a milestone that pays exactly its amount.
      if (!isTwAmount(toStroops(m.amount), amountFor(r.submission.id))) {
        throw new AppError("ESCROW", `the milestone for ${r.submission.shortId} on chain pays ${m.amount}, not ${amountFor(r.submission.id)}`);
      }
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
        .onConflictDoUpdate({ target: payouts.submissionId, set: { milestoneIndex: m.index }, setWhere: ne(payouts.status, "released") })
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
          if (!m.approved && m.evidence !== s.workUrl) {
            await recordServerOp(
              {
                campaignId,
                kind: "mark_delivered",
                keyParts: deliverKeyParts(campaignId, s.id),
                run: async () => {
                  const [sub] = await escrow.markDelivered(contractId, [{ index: m.index, evidence: s.workUrl }]);
                  if (!sub) throw new AppError("ESCROW", "provider returned no transaction");
                  return sub;
                },
                verify: async () => (await readMilestone(escrow, contractId, s))?.evidence === s.workUrl,
              },
              conn,
            );
          }
          await advancePayout(conn, payoutId, "delivered");
        } catch (error) {
          failures.push({ shortId: s.shortId, error });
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
                run: async () => {
                  const [sub] = await escrow.approveMilestones(contractId, [m.index]);
                  if (!sub) throw new AppError("ESCROW", "provider returned no transaction");
                  return sub;
                },
                verify: async () => (await readMilestone(escrow, contractId, s))?.approved === true,
              },
              conn,
            );
          }
          await advancePayout(conn, payoutId, "approved");
          finished.push(s.id);
        } catch (error) {
          failures.push({ shortId: s.shortId, error });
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

/** A release is visible once the milestone reads back as released and the op's own transaction landed. */
function releaseVisible(escrow: EscrowPort, contractId: string, idx: number): Verify {
  return async (res) => (await escrow.readOnChain(contractId)).milestones[idx]?.released === true && (await escrow.txSucceeded(res.txHash));
}

/** A close is visible once the close milestone (index 0) reads back as disputed. */
async function closeOnChain(escrow: EscrowPort, contractId: string): Promise<boolean> {
  return (await escrow.readOnChain(contractId)).milestones[0]?.disputed === true;
}

/** A close is confirmed only under the hash of its own transaction, once that landed. */
function closeVisible(escrow: EscrowPort, contractId: string): Verify {
  return async (res) => (await closeOnChain(escrow, contractId)) && (await escrow.txSucceeded(res.txHash));
}

/** Mark the released milestone's payout (still `approved`) released with the op's tx hash. */
function releaseConfirmed(campaignId: string, conn: Db): OnConfirmed {
  return async (op: EscrowOp) => {
    const idx = (op.payload as { milestoneIndex?: number | null }).milestoneIndex;
    if (idx === null || idx === undefined) throw new AppError("INTERNAL", "operation has no milestone index");
    const row = (
      await conn
        .select({ p: payouts })
        .from(payouts)
        .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
        .where(and(eq(submissions.campaignId, campaignId), eq(payouts.milestoneIndex, idx)))
        .limit(1)
    )[0];
    if (!row) throw AppError.notFound("payout");
    const moved = await conn
      .update(payouts)
      .set({ status: "released", releaseTxHash: op.txHash, releasedAt: new Date() })
      .where(and(eq(payouts.id, row.p.id), eq(payouts.status, "approved")))
      .returning({ id: payouts.id });
    if (moved.length === 1 || row.p.status === "released") {
      await conn.update(submissions).set({ status: "paid" }).where(eq(submissions.id, row.p.submissionId));
    }
  };
}

/**
 * Close the campaign and reject whatever is still open. The rejection is a
 * fallback, not a review outcome: createSubmission and requestAppeal refuse
 * while closeInFlight, and prepareClose/confirmClose refuse while any
 * submission is pending or appealed (R1b2).
 */
function closeConfirmed(campaignId: string, conn: Db): OnConfirmed {
  return async () => {
    await conn.update(campaigns).set({ closedAt: new Date() }).where(and(eq(campaigns.id, campaignId), isNull(campaigns.closedAt)));
    await conn
      .update(submissions)
      .set({ status: "rejected" })
      .where(and(eq(submissions.campaignId, campaignId), inArray(submissions.status, ["pending", "appealed"])));
  };
}

/**
 * Why `s`'s contributor cannot be paid now, or null. The trustline was checked
 * when the post was submitted, but a wallet can drop it or be merged away
 * since: its release would fail on chain, and a milestone that cannot be
 * released keeps the campaign from closing. A read that fails refuses too,
 * with nothing changed.
 */
async function receiverRefusal(escrow: EscrowPort, s: Submission): Promise<AppError | null> {
  let ready: boolean;
  try {
    ready = await escrow.canReceive(s.contributorPubkey);
  } catch (e) {
    log.warn("receiver check failed", { shortId: s.shortId, err: e instanceof Error ? e.message : String(e) });
    return new AppError("LEDGER", `${s.shortId}: couldn't check the contributor's wallet on Stellar, try again`, undefined, { cause: e });
  }
  return ready ? null : AppError.conflict(`${s.shortId}: the contributor's wallet has no USDC trustline now, so it cannot be paid`);
}

/**
 * A release goes by milestone index, so before one is built the escrow is
 * read on chain and the milestone at that index must be this submission's:
 * its description starts `<shortId> `, it pays the submission's contributor
 * and exactly the payout's amount. Anything else is refused and nothing is
 * built.
 */
async function assertReleaseTarget(escrow: EscrowPort, contractId: string, idx: number, s: Submission, amount: string): Promise<void> {
  const m = (await escrow.readOnChain(contractId)).milestones[idx];
  const wrong = !m
    ? "missing"
    : m.receiver !== s.contributorPubkey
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
          keyParts: [kind, campaignId, idx],
          build: async () => {
            await assertReleaseTarget(escrow, contractId, idx, s, p.amount);
            // A release to a wallet that lost its trustline fails on chain: refuse before the funder signs it.
            const cannotPay = await receiverRefusal(escrow, s);
            if (cannotPay) throw cannotPay;
            const built = await escrow.buildRelease(contractId, c.releaseSignerPubkey ?? c.funderPubkey, [idx]);
            const u = built[0];
            if (!u) throw new AppError("ESCROW", "provider returned no transaction");
            return { unsignedXdr: u.unsignedXdr, milestoneIndex: idx };
          },
          verify: releaseVisible(escrow, contractId, idx),
          onConfirmed: releaseConfirmed(campaignId, conn),
        },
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

/**
 * Why a close cannot start yet, or null. An approve run between its append and
 * its payout upsert leaves reward milestones on chain that no payout row shows
 * yet; its lease covers that gap. Unselected PASS submissions (`decided`, no
 * payout) do not block: the remainder comes back to the funder.
 */
async function countInReview(campaignId: string, conn: Db): Promise<number> {
  return (
    (
      await conn
        .select({ n: sql<number>`count(*)::int` })
        .from(submissions)
        .where(and(eq(submissions.campaignId, campaignId), inArray(submissions.status, ["pending", "appealed"])))
    )[0]?.n ?? 0
  );
}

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

/** Refuses while unreleased payouts exist. */
async function assertPayoutsSettled(c: Campaign, conn: Db): Promise<void> {
  const open = await conn
    .select({ id: payouts.id })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .where(and(eq(submissions.campaignId, c.id), inArray(payouts.status, ["milestone_added", "delivered", "approved"])));
  if (open.length > 0) throw AppError.conflict(`${open.length} payout(s) still unreleased; release or resolve them first`);
}

/**
 * Refuses while a reward milestone is open on chain, whatever the records
 * say: a close would leave the escrow with a milestone nobody can release and
 * a remainder nobody can return. An approve run that died between its append
 * and its payout rows leaves such a milestone. Its payout row is written here,
 * so the funder's page shows it as started and approving it again finishes it,
 * even when its post was removed since: it was won and is owed.
 */
async function assertRewardsSettled(c: Campaign, contractId: string, escrow: EscrowPort, conn: Db): Promise<void> {
  const open = (await escrow.readOnChain(contractId)).milestones.filter((m, i) => i !== 0 && !m.released && !m.resolved && !m.disputed);
  if (open.length === 0) return;
  const rows = await submissionsForFunder(c.id, conn);
  const unknown: number[] = [];
  for (const m of open) {
    const row = rows.find((r) => milestoneOf([m], r.submission));
    if (!row || (!row.payout && row.latest?.outcome !== "PASS")) {
      unknown.push(m.index);
      continue;
    }
    if (row.payout) continue;
    const place = placeOf(m)?.place ?? null;
    const asked = c.prizes === null ? c.rewardAmount : place === null ? null : prizeFor(c.prizes, place);
    await conn.transaction(async (tx) => {
      const added = await tx
        .insert(payouts)
        .values({
          id: newId("pay"),
          submissionId: row.submission.id,
          milestoneIndex: m.index,
          place: c.prizes === null ? null : place,
          amount: asked !== null && isTwAmount(toStroops(m.amount), asked) ? asked : m.amount,
          status: "milestone_added",
        })
        .onConflictDoNothing()
        .returning({ id: payouts.id });
      // As a row that had its payout when the post was removed: the removal is recorded, the pass stands.
      if (added.length === 1) await tx.update(submissions).set({ status: "decided" }).where(and(eq(submissions.id, row.submission.id), eq(submissions.status, "rejected")));
    });
    log.warn("reward milestone on chain had no payout; recorded", { campaignId: c.id, shortId: row.submission.shortId, milestoneIndex: m.index });
  }
  await assertPayoutsSettled(c, conn);
  const which = unknown.length > 0 ? unknown : open.map((m) => m.index);
  throw AppError.conflict(`milestone(s) ${which.join(", ")} still open in the escrow and not paid; contact the operator`);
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

/** A close dispute that may have reached the chain. */
async function priorClose(campaignId: string, conn: Db): Promise<boolean> {
  const rows = await conn
    .select({ id: escrowOps.id })
    .from(escrowOps)
    .where(and(eq(escrowOps.campaignId, campaignId), eq(escrowOps.kind, "dispute"), inArray(escrowOps.status, ["submitted", "failed", "confirmed"])))
    .limit(1);
  return rows.length > 0;
}

/** Funder closes the campaign: disputes the close milestone so the resolver can sweep the remainder. */
export async function prepareClose(campaignId: string, actor: { pubkey: string }, escrow: EscrowPort, conn: Db = db): Promise<PreparedOp> {
  const c = await campaignOwnedBy(campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("campaign is not funded");
  if (c.closedAt) throw AppError.conflict("campaign already closed");
  await assertWinnerDeadline(c, conn);
  const contractId = c.escrowContractId;
  const blocker = await closeBlocker(c, conn);
  // A close already on chain must still reconcile, even if review reopened
  // while it was in flight; the confirmed close rejects what is still open.
  if (blocker && !((await priorClose(campaignId, conn)) && (await closeLanded(escrow, contractId)))) {
    throw AppError.conflict(blocker);
  }
  await assertPayoutsSettled(c, conn);
  return prepareOp(
    {
      campaignId,
      kind: "dispute",
      keyParts: ["dispute-close", campaignId],
      build: async () => {
        // Here, after a close already sent was reconciled: that one is recorded whatever is open.
        await assertRewardsSettled(c, contractId, escrow, conn);
        const u = (await escrow.buildDispute(contractId, c.funderPubkey, [0]))[0];
        if (!u) throw new AppError("ESCROW", "provider returned no transaction");
        return { unsignedXdr: u.unsignedXdr, milestoneIndex: 0 };
      },
      verify: closeVisible(escrow, contractId),
      onConfirmed: closeConfirmed(campaignId, conn),
    },
    conn,
  );
}

export async function confirmClose(
  input: { campaignId: string; opId: string; signedXdr: string },
  actor: { pubkey: string },
  escrow: EscrowPort,
  conn: Db = db,
): Promise<{ txHash: string }> {
  const c = await campaignOwnedBy(input.campaignId, actor.pubkey, conn);
  if (!c.escrowContractId) throw AppError.conflict("campaign is not funded");
  const op = await findOp(input.opId, input.campaignId, conn);
  if (op.kind !== "dispute") throw AppError.validation(`operation is a ${op.kind}, not a dispute`);
  await assertWinnerDeadline(c, conn);
  // An approve run or a submission may have started after the close was prepared.
  const blocker = await closeBlocker(c, conn);
  if (blocker) throw AppError.conflict(blocker);
  await assertPayoutsSettled(c, conn);
  if (op.status === "intent") await assertRewardsSettled(c, c.escrowContractId, escrow, conn);
  // Checked again with the claim, under the intake lock createSubmission and requestAppeal take: nothing to review lands between.
  const claimGuard = {
    lock: campaignIntakeLock(c.id),
    check: async (tx: Db) => {
      await assertWinnerDeadline(c, tx);
      const late = await closeBlocker(await campaignOwnedBy(c.id, actor.pubkey, tx), tx);
      if (late) throw AppError.conflict(late);
    },
  };
  const res = await submitOp({ ...input, expectedKind: "dispute", verify: closeVisible(escrow, c.escrowContractId), claimGuard }, escrow, conn);
  await closeConfirmed(input.campaignId, conn)(res.op);
  return { txHash: res.txHash };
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

const TX_HASH = /^[0-9a-f]{64}$/;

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
