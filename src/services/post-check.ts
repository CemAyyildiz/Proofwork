import "server-only";
import { and, asc, eq, exists, gt, gte, inArray, isNotNull, isNull, lt, lte, notExists, notInArray, or, sql } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import { campaigns, decisionIntents, decisions, payouts, submissions, type Submission } from "@/db/schema";
import { nextPostState, POST_HIDDEN, postStateOf, type PostState } from "@/domain/post-state";
import { postIdSchema } from "@/domain/submission-url";
import { AppError, isAppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { getX } from "@/x";
import { POSTS_PER_LOOKUP, type PostAuthor } from "@/x/port";
import { xPostAuthorReader, type PostAuthorReader } from "./submission";
import { recorded } from "./x-lookup";

const named = (shortId: string | undefined, message: string) => (shortId ? `${shortId}: ${message}` : message);

/** The refusal for a removed post. `shortId` names the submission when several are checked. */
export function postDeleted(shortId?: string): AppError {
  return AppError.conflict(named(shortId, "Post deleted on X"));
}

/** What a decision point learns about a post: its state on X, or that it is a repost of another one. */
export type PostCheck = PostState | "repost";

/** Why an action on a post in this state is refused, or null when the post is live. */
export function postRefusal(state: PostCheck, shortId?: string): AppError | null {
  if (state === "repost") return AppError.conflict(named(shortId, "This is a repost of another post, so it cannot pass or win a prize"));
  if (state === "missing") return AppError.conflict(named(shortId, "Post not found on X. Try again after 10 minutes."));
  if (state === "hidden") return AppError.conflict(named(shortId, POST_HIDDEN));
  return state === "removed" ? postDeleted(shortId) : null;
}

/** The post ID a row was submitted with: the stored one, or the ID that ends its link on rows the backfill skipped. */
function postIdOf(row: { postId: string | null; workUrl: string }): string {
  const id = postIdOrTail(row);
  if (!id) throw new AppError("INTERNAL", "submission has no post id");
  return id;
}

/** Same as `postIdOf`, without throwing: undefined when the row has neither. */
function postIdOrTail(row: { postId: string | null; workUrl: string }): string | undefined {
  return row.postId || /\/status\/([0-9]+)$/.exec(row.workUrl)?.[1];
}

/**
 * Asks X whether a submission's post still exists and records the answer
 * (domain/post-state.ts). Existence and the newest version's ID are read from the answer.
 *
 * A repost is recorded as found, since its post is there, and answered as
 * "repost": rows stored before submissions refused them must not pass or win.
 *
 * An X error changes nothing and is thrown as a retryable X error. A removed
 * row is not asked about again. The answer is recorded by `applyPostAnswer`,
 * which also withdraws an in-flight row whose post became removed.
 */
export async function checkSubmissionPost(
  submissionId: string,
  reader: PostAuthorReader = xPostAuthorReader,
  conn: Db = db,
  now: Date = new Date(),
): Promise<PostCheck> {
  const row = (await conn.select().from(submissions).where(eq(submissions.id, submissionId)).limit(1))[0];
  if (!row) throw AppError.notFound("submission");
  if (row.postRemovedAt !== null) return "removed";

  let answer: PostAuthor;
  try {
    answer = await reader(postIdOf(row));
  } catch (e) {
    // Named fields of the adapter's own error only: nothing X sent and no credential is written down.
    const failure = isAppError(e) && e.code === "X" ? e.details : undefined;
    log.warn("post re-check failed", {
      submission: row.shortId,
      step: failure?.["step"],
      reason: failure?.["reason"] ?? "unexpected",
      status: failure?.["status"],
      resetAt: failure?.["resetAt"],
    });
    throw new AppError("X", "couldn't check the post with X, try again");
  }

  const state = await applyPostAnswer(row, answer, conn, now);
  if (state !== "live") log.info("post not found on X", { submission: row.shortId, state });
  if (state === "live" && answer.found && answer.repost) {
    log.warn("submitted post is a repost", { submission: row.shortId });
    return "repost";
  }
  return state;
}

/** The columns `applyPostAnswer` reads from a submission row. */
export type PostAnswerRow = Pick<Submission, "id" | "postCheckedAt" | "postMissingAt" | "postHiddenAt" | "postRemovedAt">;

/** Statuses a removal takes out of the campaign: in review, in re-review, passed. */
const IN_FLIGHT = ["pending", "appealed", "decided"] as const;

export interface ApplyPostAnswerOptions {
  /**
   * Write nothing to an in-flight row while its campaign's payout lease is
   * live at `now`: an approval run may be appending its milestone. The sweep
   * sets this; a decision point, which may hold that lease itself, does not.
   */
  skipWhilePayoutRuns?: boolean;
}

/**
 * Records X's answer about a row's post (domain/post-state.ts) and returns
 * the resulting state. Writes nothing for a removed row. A found answer also
 * records the post's newest version (`post_latest_id`), null when it was not
 * edited after the submitted one; a not-found or hidden answer leaves it as
 * it was. A hidden answer (protected or suspended author) never removes or
 * withdraws anything.
 * When the post becomes removed on an in-flight row (in review, in re-review or passed,
 * with no payout), the row is rejected and withdrawn, which frees the
 * wallet's place in the campaign. A re-review counts as in flight, so deleting
 * the post then frees the place although the row has a FAIL; its decisions stay
 * on record. A row with a payout, or one a FAIL left rejected with no re-review
 * asked, only records the removal and keeps its place, so removal never opens a
 * second payout.
 *
 * A row whose decision is being recorded on chain is not removed until that is
 * finished; the next check removes it then.
 *
 * The write is guarded on the post columns of `row`: when another check got
 * there first, or the lease guard holds, nothing is written and the row's
 * current state is returned.
 */
export async function applyPostAnswer(row: PostAnswerRow, answer: PostAuthor, conn: Db, now: Date, options: ApplyPostAnswerOptions = {}): Promise<PostState> {
  if (row.postRemovedAt !== null) return "removed";
  const next = nextPostState(row, answer.found ? "found" : answer.hidden ? "not_visible" : "not_found", now);
  const state = postStateOf(next);
  // An in-flight row of a campaign whose payout lease is live: an approval run may be appending its milestone.
  const noPayoutRun = options.skipWhilePayoutRuns
    ? or(
        notInArray(submissions.status, [...IN_FLIGHT]),
        notExists(conn.select({ id: campaigns.id }).from(campaigns).where(and(eq(campaigns.id, submissions.campaignId), gt(campaigns.payoutLockUntil, now)))),
      )
    : undefined;
  const unchangedSinceRead = and(
    eq(submissions.id, row.id),
    isNull(submissions.postRemovedAt),
    row.postMissingAt === null ? isNull(submissions.postMissingAt) : eq(submissions.postMissingAt, row.postMissingAt),
    row.postHiddenAt === null ? isNull(submissions.postHiddenAt) : eq(submissions.postHiddenAt, row.postHiddenAt),
    row.postCheckedAt === null ? isNull(submissions.postCheckedAt) : eq(submissions.postCheckedAt, row.postCheckedAt),
    noPayoutRun,
    // A decision on its way to the chain is finished first: rejecting the row under it would leave a decision on chain the app cannot record.
    state === "removed" ? notExists(conn.select({ id: decisionIntents.submissionId }).from(decisionIntents).where(eq(decisionIntents.submissionId, submissions.id))) : undefined,
  );

  // In flight: pending has no decision, decided is a PASS, appealed is a FAIL under re-review. A plain FAIL is `rejected` and stays.
  const withdraws = and(
    inArray(submissions.status, [...IN_FLIGHT]),
    notExists(conn.select({ id: payouts.id }).from(payouts).where(eq(payouts.submissionId, submissions.id))),
  );
  // One statement for the removal and the withdrawal: a payout lease that starts
  // between two would leave a removed post in review, hidden from the reviewer
  // and still holding up new places and the close.
  const written = await conn
    .update(submissions)
    .set({
      ...next,
      ...(answer.found ? { postLatestId: answer.latestId } : {}),
      ...(state === "removed"
        ? {
            status: sql`case when ${withdraws} then 'rejected' else ${submissions.status} end`,
            withdrawnAt: sql`case when ${withdraws} then ${now.toISOString()}::timestamptz else ${submissions.withdrawnAt} end`,
          }
        : {}),
    })
    .where(unchangedSinceRead)
    .returning({ id: submissions.id });
  if (written.length === 1) return state;

  const fresh = (await conn.select().from(submissions).where(eq(submissions.id, row.id)).limit(1))[0];
  if (!fresh) throw AppError.notFound("submission");
  return postStateOf(fresh);
}

/** Asks X about up to 100 posts in one request. Injected like `PostAuthorReader`. */
export type PostsStatusReader = (ids: readonly string[]) => Promise<Map<string, PostAuthor>>;

/** Default batch reader: one call to X with the app's own token. No X credentials is a failed lookup. */
export const xPostsStatusReader: PostsStatusReader = async (ids) => {
  const x = getX();
  if (!x) throw new AppError("X", "x is not configured", { step: "posts", reason: "not_configured" });
  // Not in the day's count: X charges for a post once a day, and the sweep asks about the same ones all day.
  return recorded(db, () => x.postsStatus(ids), () => ({ answer: "posts", reads: 0 }));
};

/** The most batch lookups one sweep makes, so at most 1000 posts a run. */
export const SWEEP_MAX_BATCHES = 10;
/**
 * The sweep's circuit breaker. A removal rejects and withdraws an in-flight
 * row for good, so it must not follow from X answering wrongly: when at least
 * this many rows of one lookup would be removed by this answer (not found for
 * the second time) and they are more than half of the rows X answered for,
 * the answer is taken as X's fault: those rows are left exactly as they were,
 * counted missing, and logged as an error. Only for a day from a row's first
 * not-found answer, though: live posts are not due again before that, so many
 * posts that were really deleted together would else be held for good.
 * Posts X still finds are recorded as usual. A decision point (review,
 * approval) still asks X about its own post, so nothing is paid on a held row.
 */
export const SWEEP_BREAKER_MIN_GONE = 5;
/** No batch starts once this long has passed since the run began, so the run ends well inside the route's 60 s. */
export const SWEEP_BUDGET_MS = 45_000;

export interface SweepOptions {
  /** Time since the run began after which no new batch starts. */
  budgetMs?: number;
  /** Wall clock in ms for the budget; `now` stays the time written to rows. */
  clock?: () => number;
}
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** An in-flight row is due once its last check is older than this. */
export const SWEEP_IN_FLIGHT_AFTER_MS = 60 * MINUTE;
/** A decided row is due daily while its latest decision is at most 30 days old, weekly after that. */
export const SWEEP_RECENT_DECISION_MS = 30 * DAY;
export const SWEEP_RECENT_AFTER_MS = DAY;
export const SWEEP_OLD_AFTER_MS = 7 * DAY;

/**
 * What one sweep did, in rows. `checked` rows got an answer from X and are
 * split into the state they are in now (`hidden`: the author is protected or
 * suspended, which is never a removal); `failed` rows got none (X failed the
 * batch, named the ID in neither list, or the run stopped on a rate limit)
 * and are unchanged. Rows of batches the time budget left unstarted are in
 * neither count: they wait for the next run.
 */
export interface SweepCounts {
  checked: number;
  live: number;
  missing: number;
  hidden: number;
  removed: number;
  failed: number;
}

type DueRow = PostAnswerRow & Pick<Submission, "shortId" | "postId" | "workUrl">;

/**
 * The rows due for a look-up at `now`, least recently checked first, at most
 * one sweep's worth. Removed rows never are; a hidden row keeps the cadence
 * of a live one. In-flight rows of a campaign whose payout lease is live wait for
 * the next run: an approval run may be appending their milestones.
 */
async function duePosts(conn: Db, now: Date): Promise<DueRow[]> {
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const checkedBefore = (t: Date) => or(isNull(submissions.postCheckedAt), lt(submissions.postCheckedAt, t));
  const decided = (since?: Date) =>
    exists(
      conn
        .select({ id: decisions.id })
        .from(decisions)
        .where(and(eq(decisions.submissionId, submissions.id), since ? gte(decisions.decidedAt, since) : undefined)),
    );
  return conn
    .select({
      id: submissions.id,
      shortId: submissions.shortId,
      postId: submissions.postId,
      workUrl: submissions.workUrl,
      postCheckedAt: submissions.postCheckedAt,
      postMissingAt: submissions.postMissingAt,
      postHiddenAt: submissions.postHiddenAt,
      postRemovedAt: submissions.postRemovedAt,
    })
    .from(submissions)
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(
      and(
        isNull(submissions.postRemovedAt),
        or(notInArray(submissions.status, [...IN_FLIGHT]), isNull(campaigns.payoutLockUntil), lte(campaigns.payoutLockUntil, now)),
        or(
          // In flight on a campaign still open, hidden ones included: at least hourly.
          and(
            inArray(submissions.status, [...IN_FLIGHT]),
            isNull(campaigns.closedAt),
            or(isNull(submissions.postMissingAt), isNotNull(submissions.postHiddenAt)),
            checkedBefore(ago(SWEEP_IN_FLIGHT_AFTER_MS)),
          ),
          // Not found once and not hidden since: every run, so the second answer comes 10 to 25 minutes later.
          and(isNotNull(submissions.postMissingAt), isNull(submissions.postHiddenAt)),
          // Shown publicly with a decision: daily for 30 days after the latest one, weekly after that.
          and(decided(ago(SWEEP_RECENT_DECISION_MS)), checkedBefore(ago(SWEEP_RECENT_AFTER_MS))),
          and(decided(), checkedBefore(ago(SWEEP_OLD_AFTER_MS))),
        ),
      ),
    )
    .orderBy(sql`${submissions.postCheckedAt} asc nulls first`, asc(submissions.id))
    .limit(SWEEP_MAX_BATCHES * POSTS_PER_LOOKUP);
}

function rateLimited(e: unknown): boolean {
  return isAppError(e) && e.code === "X" && e.details?.["status"] === 429;
}

/**
 * One sweep: looks up every due post in batches of up to 100 IDs and records
 * each answer with `applyPostAnswer`, the same rules as a decision point. A
 * batch X fails changes nothing; later batches still run, except after a 429,
 * which ends the run, and no batch starts once the time budget is spent.
 * Nothing is retried within a run: the next run asks again. A row whose
 * write throws is counted failed and the run goes on. The run's counts are
 * logged and returned; per row, only the short ID of a removal or a failed
 * write is logged.
 */
export async function sweepPosts(
  reader: PostsStatusReader = xPostsStatusReader,
  conn: Db = db,
  now: Date = new Date(),
  { budgetMs = SWEEP_BUDGET_MS, clock = Date.now }: SweepOptions = {},
): Promise<SweepCounts> {
  const began = clock();
  const counts: SweepCounts = { checked: 0, live: 0, missing: 0, hidden: 0, removed: 0, failed: 0 };
  const byPost = new Map<string, DueRow[]>();
  for (const row of await duePosts(conn, now)) {
    const postId = postIdOrTail(row);
    // No post ID X would take (none on the row, or a legacy link tail that is not canonical): sent, it would fail its whole batch.
    if (postId === undefined || !postIdSchema.safeParse(postId).success) {
      counts.failed += 1;
      continue;
    }
    byPost.set(postId, [...(byPost.get(postId) ?? []), row]);
  }

  const ids = [...byPost.keys()];
  const batches: string[][] = [];
  for (let i = 0; i < ids.length && batches.length < SWEEP_MAX_BATCHES; i += POSTS_PER_LOOKUP) batches.push(ids.slice(i, i + POSTS_PER_LOOKUP));
  const rowsOf = (batch: readonly string[]) => batch.reduce((n, id) => n + (byPost.get(id)?.length ?? 0), 0);

  let failedBatches = 0;
  let stopped = false;
  let deferred = 0;
  let held = 0;
  for (const [i, batch] of batches.entries()) {
    if (clock() - began >= budgetMs) {
      deferred = batches.slice(i).reduce((n, rest) => n + rowsOf(rest), 0);
      break;
    }
    let answers: Map<string, PostAuthor>;
    try {
      answers = await reader(batch);
    } catch (e) {
      failedBatches += 1;
      counts.failed += rowsOf(batch);
      if (rateLimited(e)) {
        stopped = true;
        counts.failed += batches.slice(i + 1).reduce((n, rest) => n + rowsOf(rest), 0);
        break;
      }
      continue;
    }
    // Only a second not-found answer removes; a first one just marks the row missing and is recorded as usual.
    const gone = (answer: PostAuthor | undefined, row: DueRow) => answer !== undefined && !answer.found && !answer.hidden && row.postMissingAt !== null;
    const answeredRows = batch.reduce((n, id) => n + (answers.has(id) ? (byPost.get(id)?.length ?? 0) : 0), 0);
    const goneRows = batch.reduce((n, id) => n + (byPost.get(id) ?? []).filter((row) => gone(answers.get(id), row)).length, 0);
    const tripped = goneRows >= SWEEP_BREAKER_MIN_GONE && goneRows * 2 > answeredRows;
    // A bad hour of X removes nothing. A post X has not found for a day is gone, however many went with it.
    const holds = (row: DueRow) => tripped && row.postMissingAt !== null && now.getTime() - row.postMissingAt.getTime() < SWEEP_RECENT_AFTER_MS;
    if (tripped) log.error("post sweep held back removals: X reported most of a lookup not found", { batch: i, gone: goneRows, answered: answeredRows });
    for (const id of batch) {
      const answer = answers.get(id);
      for (const row of byPost.get(id) ?? []) {
        if (!answer) {
          counts.failed += 1;
          continue;
        }
        if (gone(answer, row) && holds(row)) {
          counts.checked += 1;
          counts.missing += 1;
          held += 1;
          continue;
        }
        let state: PostState;
        let withdrawn = false;
        try {
          state = await applyPostAnswer(row, answer, conn, now, { skipWhilePayoutRuns: true });
          if (state === "removed") {
            const after = (await conn.select({ withdrawnAt: submissions.withdrawnAt }).from(submissions).where(eq(submissions.id, row.id)).limit(1))[0];
            withdrawn = after?.withdrawnAt != null;
          }
        } catch (e) {
          counts.failed += 1;
          log.warn("post sweep row failed", { submission: row.shortId, kind: isAppError(e) ? e.code : e instanceof Error ? e.name : "unknown" });
          continue;
        }
        counts.checked += 1;
        counts[state] += 1;
        if (state === "removed") log.info("post removed by sweep", { submission: row.shortId, withdrawn });
      }
    }
  }

  const summary = { ...counts, batches: batches.length, failedBatches, deferred, held };
  if (stopped) log.warn("post sweep stopped on an X rate limit", summary);
  else log.info("post sweep", summary);
  return counts;
}
