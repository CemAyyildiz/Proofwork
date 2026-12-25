import { postIdSchema } from "@/domain/submission-url";
import { AppError } from "@/lib/errors";
import { POSTS_PER_LOOKUP, type PostAuthor, type XPort } from "./port";

/**
 * In-memory XPort for unit tests. `identify` answers with the account set by
 * `approveAs`, or fails the way the adapter does when X does not answer.
 * `postAuthor` and `postsStatus` answer from the posts added with `addPost`;
 * a post that was never added is one X cannot find. `editPost` adds a newer
 * version, which every older version then names as its latest. `addRepost` adds
 * a post that repeats another one. `hidePost`
 * makes a post answer as hidden (protected or suspended author) until
 * `showPost`.
 */
export class FakeX implements XPort {
  /** every `identify` call that reached "X" */
  readonly identified: Array<{ code: string; codeVerifier: string }> = [];
  /** every post ID `postAuthor` was asked about */
  readonly lookedUp: string[] = [];
  /** the IDs of every `postsStatus` call, one entry per call */
  readonly batches: string[][] = [];
  private account: string | null = null;
  private readonly posts = new Map<string, string>();
  /** Every version's edit chain, oldest first; a post never edited has none. */
  private readonly chains = new Map<string, string[]>();
  private postsDown = false;
  /** Posts whose author is protected or suspended: X answers not-authorized. */
  private readonly hidden = new Set<string>();
  private readonly reposts = new Set<string>();

  /** The X account that approves the next connections. */
  approveAs(xUserId: string): void {
    this.account = xUserId;
  }

  /** X stops answering: the next `identify` calls throw. */
  failNext(): void {
    this.account = null;
  }

  /** A public post and the account that wrote it. */
  addPost(postId: string, authorId: string): void {
    this.posts.set(postId, authorId);
  }

  /** The account reposted somebody's post: a post of its own on X, whose author is the account that reposted. */
  addRepost(postId: string, authorId: string): void {
    this.posts.set(postId, authorId);
    this.reposts.add(postId);
  }

  /** The post is edited on X: `newId` is its newest version, by the same author. */
  editPost(postId: string, newId: string): void {
    const authorId = this.posts.get(postId);
    if (authorId === undefined) throw new Error(`no post ${postId} to edit`);
    const chain = [...(this.chains.get(postId) ?? [postId]), newId];
    for (const id of chain) this.chains.set(id, chain);
    this.posts.set(newId, authorId);
  }

  /** The post is deleted on X, with every version of it: the next lookups answer not found. */
  removePost(postId: string): void {
    for (const id of this.chains.get(postId) ?? [postId]) {
      this.posts.delete(id);
      this.chains.delete(id);
    }
  }

  /** The post's author turns protected or is suspended: lookups answer hidden, not deleted. */
  hidePost(postId: string): void {
    this.hidden.add(postId);
  }

  /** The author is public again: lookups answer as before. */
  showPost(postId: string): void {
    this.hidden.delete(postId);
  }

  /** `single`: the lookup of one post, the only one that names its versions and says it is a repost. */
  private answer(postId: string, single = false): PostAuthor {
    if (this.hidden.has(postId)) return { found: false, hidden: true };
    const authorId = this.posts.get(postId);
    if (authorId === undefined) return { found: false, hidden: false };
    const chain = this.chains.get(postId);
    const newest = chain?.at(-1);
    return {
      found: true,
      authorId,
      latestId: newest === undefined || newest === postId ? null : newest,
      ...(single && chain ? { versions: [...chain] } : {}),
      ...(single && this.reposts.has(postId) ? { repost: true } : {}),
    };
  }

  /** X stops answering post lookups: the next `postAuthor` and `postsStatus` calls throw. */
  failPosts(): void {
    this.postsDown = true;
  }

  authorizeUrl({ state, codeChallenge }: { state: string; codeChallenge: string }): string {
    return `https://x.test/authorize?state=${encodeURIComponent(state)}&code_challenge=${encodeURIComponent(codeChallenge)}`;
  }

  async identify(input: { code: string; codeVerifier: string }): Promise<{ xUserId: string }> {
    this.identified.push(input);
    if (this.account === null) throw new AppError("X", "x token request failed", { step: "token", reason: "unreachable" });
    return { xUserId: this.account };
  }

  async postAuthor(postId: string): Promise<PostAuthor> {
    this.lookedUp.push(postId);
    if (this.postsDown) throw new AppError("X", "x post request failed", { step: "post", reason: "status", status: 503 });
    return this.answer(postId, true);
  }

  async postsStatus(ids: readonly string[]): Promise<Map<string, PostAuthor>> {
    this.batches.push([...ids]);
    // Refused like the adapter does: one ID X would not take fails the whole request.
    if (ids.length === 0 || ids.length > POSTS_PER_LOOKUP || ids.some((id) => !postIdSchema.safeParse(id).success)) throw new AppError("X", "x posts request failed", { step: "posts", reason: "id" });
    if (this.postsDown) throw new AppError("X", "x posts request failed", { step: "posts", reason: "status", status: 503 });
    return new Map(ids.map((id): [string, PostAuthor] => [id, this.answer(id)]));
  }
}
