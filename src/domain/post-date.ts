import { postIdSchema } from "./submission-url";

/** 4 Nov 2010, when X began to put the time in its post IDs: the bits above the lowest 22 are milliseconds since then. */
export const POST_DATE_EPOCH_MS = 1_288_834_974_657;

/**
 * When a post was written, read from its ID without asking X. An ID from
 * before the epoch carries no time and is dated to the epoch itself, so an old
 * post never reads as newer than it can be. Null for what is not a post ID.
 */
export function postWrittenAt(postId: string): Date | null {
  if (!postIdSchema.safeParse(postId).success) return null;
  return new Date(Number(BigInt(postId) >> 22n) + POST_DATE_EPOCH_MS);
}

/** A submission's post date, from its stored ID or, on an older row without one, from the ID that ends its link. */
export function submissionWrittenAt(s: { postId: string | null; workUrl: string }): Date | null {
  const id = s.postId ?? /\/status\/([0-9]+)$/.exec(s.workUrl)?.[1];
  return id === undefined ? null : postWrittenAt(id);
}
