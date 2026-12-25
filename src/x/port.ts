/**
 * Boundary to X: Sign in with X (OAuth 2.0 authorization code with PKCE) and
 * the post-author lookups, one post or a batch. Services depend on this
 * interface; only `api.ts` knows X's endpoints.
 *
 * Only numeric IDs cross it: an X account ID and, for a post, the IDs of its
 * versions, with a yes when it is a repost. The access token, the handle, the display name and the text
 * of a post stay inside the adapter and are dropped before a method returns.
 */
export interface XPort {
  /** Where the contributor's browser goes to approve the connection. */
  authorizeUrl(input: { state: string; codeChallenge: string }): string;
  /** Trades the authorization code for the ID of the account that approved. */
  identify(input: { code: string; codeVerifier: string }): Promise<{ xUserId: string }>;
  /**
   * Who wrote a post, by its numeric ID, asked with the app's own token.
   * `found: false` is X saying the post does not exist or was deleted, or,
   * with `hidden: true`, that it exists but is not visible because its author
   * is protected or suspended. Throws when X gives no usable answer.
   */
  postAuthor(postId: string): Promise<PostAuthor>;
  /**
   * The same answer for up to 100 posts in one request, keyed by post ID. An
   * ID missing from the map is one X gave no usable answer for: unknown, not
   * deleted. Throws when the request as a whole gets no usable answer.
   */
  postsStatus(ids: readonly string[]): Promise<Map<string, PostAuthor>>;
}

/** The most post IDs one `postsStatus` call takes: X's own limit for a lookup by IDs. */
export const POSTS_PER_LOOKUP = 100;

/**
 * `latestId` is the newest version of the post when it was edited after the
 * asked version: the last ID of X's edit history, when that is not the asked
 * ID. Null when the post was never edited or the asked ID is the newest.
 *
 * `hidden` tells X's two "cannot read it" answers apart: false is
 * `resource-not-found` (missing or deleted), true is
 * `not-authorized-for-resource` (protected or suspended author). Only the
 * first can ever make a post count as removed.
 *
 * `versions` and `repost` come from `postAuthor` alone. `versions` holds the
 * IDs of all versions of an edited post, oldest first; absent when it was never
 * edited or X did not say. `repost` is true only when X says the post repeats
 * another one; absent means "not one" or "X did not say", so it is never read
 * as proof that a post is original.
 */
export type PostAuthor = { found: true; authorId: string; latestId: string | null; versions?: readonly string[]; repost?: true } | { found: false; hidden: boolean };
