/**
 * Whether a submitted post is still on X (state-machines.md). The workflow
 * status is separate: this is the post's availability on top of it.
 *
 *   live ──not found──▶ missing ──found──▶ live
 *                          └──not found ≥ POST_RECHECK_MS later──▶ removed (final)
 *
 * An X error is not an answer and never reaches this function.
 */

/** How long after the first not-found a second one makes the removal final. */
export const POST_RECHECK_MS = 10 * 60_000;

/** The post columns of a submission row. */
export interface PostColumns {
  postCheckedAt: Date | null;
  postMissingAt: Date | null;
  postRemovedAt: Date | null;
}

/** What X answered about the post. */
export type PostAnswer = "found" | "not_found";

export type PostState = "live" | "missing" | "removed";

export function postStateOf(row: PostColumns): PostState {
  if (row.postRemovedAt !== null) return "removed";
  return row.postMissingAt !== null ? "missing" : "live";
}

/**
 * The row's post columns after X answered at `now`. A removed row never
 * changes: removal is final, even if the post shows up again.
 */
export function nextPostState(row: PostColumns, answer: PostAnswer, now: Date): PostColumns {
  if (row.postRemovedAt !== null) return row;
  if (answer === "found") return { postCheckedAt: now, postMissingAt: null, postRemovedAt: null };
  if (row.postMissingAt === null) return { postCheckedAt: now, postMissingAt: now, postRemovedAt: null };
  if (now.getTime() - row.postMissingAt.getTime() >= POST_RECHECK_MS) {
    return { postCheckedAt: now, postMissingAt: row.postMissingAt, postRemovedAt: now };
  }
  // Too soon after the first not-found: still missing, since the same time.
  return { postCheckedAt: now, postMissingAt: row.postMissingAt, postRemovedAt: null };
}
