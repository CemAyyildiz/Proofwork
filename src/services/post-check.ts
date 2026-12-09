import "server-only";
import { and, eq, inArray, isNull, notExists } from "drizzle-orm";
import { db, type Db } from "@/db/client";
import { payouts, submissions } from "@/db/schema";
import { nextPostState, postStateOf, type PostState } from "@/domain/post-state";
import { AppError, isAppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import type { PostAuthor } from "@/x/port";
import { xPostAuthorReader, type PostAuthorReader } from "./submission";

const named = (shortId: string | undefined, message: string) => (shortId ? `${shortId}: ${message}` : message);

/** The refusal for a removed post. `shortId` names the submission when several are checked. */
export function postDeleted(shortId?: string): AppError {
  return AppError.conflict(named(shortId, "Post deleted on X"));
}

/** Why an action on a post in this state is refused, or null when the post is live. */
export function postRefusal(state: PostState, shortId?: string): AppError | null {
  if (state === "missing") return AppError.conflict(named(shortId, "Post not found on X. Try again after 10 minutes."));
  return state === "removed" ? postDeleted(shortId) : null;
}

/** The post ID a row was submitted with: the stored one, or the ID that ends its link on rows the backfill skipped. */
function postIdOf(row: { postId: string | null; workUrl: string }): string {
  if (row.postId) return row.postId;
  const tail = /\/status\/([0-9]+)$/.exec(row.workUrl)?.[1];
  if (!tail) throw new AppError("INTERNAL", "submission has no post id");
  return tail;
}

/**
 * Asks X whether a submission's post still exists and records the answer
 * (domain/post-state.ts). Only existence is read from the answer.
 *
 * An X error changes nothing and is thrown as a retryable X error. A removed
 * row is not asked about again. When the post becomes removed on an in-flight
 * row (in review, in re-review or passed, with no payout), the row is rejected
 * and withdrawn, which frees the wallet's place in the campaign. A row with a
 * payout, or one already rejected by a FAIL, only records the removal and
 * keeps its place, so removal never opens a second payout or a retry after a FAIL.
 *
 * The write is guarded on the columns read: when another check got there
 * first, its result stands and is returned.
 */
export async function checkSubmissionPost(
  submissionId: string,
  reader: PostAuthorReader = xPostAuthorReader,
  conn: Db = db,
  now: Date = new Date(),
): Promise<PostState> {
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

  const next = nextPostState(row, answer.found ? "found" : "not_found", now);
  const state = postStateOf(next);
  const unchangedSinceRead = and(
    eq(submissions.id, row.id),
    isNull(submissions.postRemovedAt),
    row.postMissingAt === null ? isNull(submissions.postMissingAt) : eq(submissions.postMissingAt, row.postMissingAt),
    row.postCheckedAt === null ? isNull(submissions.postCheckedAt) : eq(submissions.postCheckedAt, row.postCheckedAt),
  );

  const written = await conn.transaction(async (tx) => {
    const moved = await tx.update(submissions).set(next).where(unchangedSinceRead).returning({ id: submissions.id });
    if (moved.length !== 1) return false;
    if (state === "removed") {
      await tx
        .update(submissions)
        .set({ status: "rejected", withdrawnAt: now })
        .where(
          and(
            eq(submissions.id, row.id),
            // In flight: pending has no decision, decided is a PASS, appealed is a FAIL under re-review. A plain FAIL is `rejected` and stays.
            inArray(submissions.status, ["pending", "appealed", "decided"]),
            notExists(tx.select({ id: payouts.id }).from(payouts).where(eq(payouts.submissionId, submissions.id))),
          ),
        );
    }
    return true;
  });

  if (!written) {
    const fresh = (await conn.select().from(submissions).where(eq(submissions.id, row.id)).limit(1))[0];
    if (!fresh) throw AppError.notFound("submission");
    return postStateOf(fresh);
  }
  if (state !== "live") log.info("post not found on X", { submission: row.shortId, state });
  return state;
}
