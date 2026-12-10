/**
 * Whether a submitted post is still on X (state-machines.md). The workflow
 * status is separate: this is the post's availability on top of it.
 *
 *   live ──not found──▶ missing ──found──▶ live
 *     │                    └──not found ≥ POST_RECHECK_MS later──▶ removed (final)
 *     └──not visible──▶ hidden ──found──▶ live
 *                          └──not found──▶ missing, or removed when the first not-found is ≥ POST_RECHECK_MS old
 *
 * "Not visible" is X refusing to show the post because its author is
 * protected (or, where X answers the same, suspended). It is not a deletion:
 * from any state but removed it leads to hidden, and only not-found answers
 * lead to removed. It keeps the time of a first not-found, so X alternating
 * between the two answers still completes a deletion. An X error is not an
 * answer and never reaches this function.
 */

/** What reviewers and funders read, and the refusal says, while X answers that the post's author is protected or suspended. */
export const POST_HIDDEN = "Post not visible on X (protected or suspended account)";

/** How long after the first not-found a second one makes the removal final. */
export const POST_RECHECK_MS = 10 * 60_000;

/** The post columns of a submission row. */
export interface PostColumns {
  postCheckedAt: Date | null;
  postMissingAt: Date | null;
  postHiddenAt: Date | null;
  postRemovedAt: Date | null;
}

/** What X answered about the post. */
export type PostAnswer = "found" | "not_found" | "not_visible";

export type PostState = "live" | "missing" | "hidden" | "removed";

export function postStateOf(row: PostColumns): PostState {
  if (row.postRemovedAt !== null) return "removed";
  if (row.postHiddenAt !== null) return "hidden";
  return row.postMissingAt !== null ? "missing" : "live";
}

/**
 * The row's post columns after X answered at `now`. A removed row never
 * changes: removal is final, even if the post shows up again.
 */
export function nextPostState(row: PostColumns, answer: PostAnswer, now: Date): PostColumns {
  if (row.postRemovedAt !== null) return row;
  if (answer === "found") return { postCheckedAt: now, postMissingAt: null, postHiddenAt: null, postRemovedAt: null };
  // Hidden since the first such answer; a not-found before it still counts toward a removal.
  if (answer === "not_visible") return { postCheckedAt: now, postMissingAt: row.postMissingAt, postHiddenAt: row.postHiddenAt ?? now, postRemovedAt: null };
  if (row.postMissingAt === null) return { postCheckedAt: now, postMissingAt: now, postHiddenAt: null, postRemovedAt: null };
  if (now.getTime() - row.postMissingAt.getTime() >= POST_RECHECK_MS) {
    return { postCheckedAt: now, postMissingAt: row.postMissingAt, postHiddenAt: null, postRemovedAt: now };
  }
  // Too soon after the first not-found: still missing, since the same time.
  return { postCheckedAt: now, postMissingAt: row.postMissingAt, postHiddenAt: null, postRemovedAt: null };
}
