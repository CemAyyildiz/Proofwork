import { z } from "zod";
import { postIdSchema } from "@/domain/submission-url";
import { xUserIdSchema } from "@/domain/x-connect";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { POSTS_PER_LOOKUP, type PostAuthor, type XPort } from "./port";

/**
 * X over plain fetch: Sign in with X and the post-author lookups.
 *
 * Sign in with X, read from docs.x.com (OAuth 2.0 authorization code with
 * PKCE, GET /2/users/me) on 2026-10-13:
 *   - authorize: https://x.com/i/oauth2/authorize, PKCE with S256
 *   - token: POST https://api.x.com/2/oauth2/token, form-encoded; a
 *     confidential client authenticates with HTTP Basic and sends no client_id
 *   - identity: GET https://api.x.com/2/users/me with the bearer token, which
 *     needs the scopes users.read and tweet.read
 *   - the authorization code is valid for 30 seconds
 *
 * No offline.access, so X issues no refresh token. The access token lives in
 * one local variable for the length of `identify` and is never returned,
 * stored or logged.
 *
 * Post-author lookup, read from https://api.x.com/2/openapi.json v2.170 and
 * docs.x.com (response codes and errors, rate limits) on 2026-10-13:
 *   - GET https://api.x.com/2/tweets/{id}, id `^[0-9]{1,19}$`, accepts the
 *     app-only bearer token
 *   - the author is `data.author_id`, returned only with `expansions=author_id`;
 *     `post.fields` has no such value
 *   - the reply always carries the post's `text`, and the expansion adds the
 *     author's handle and name under `includes`: none of it is parsed
 *   - a missing or deleted post is a problem of type `.../resource-not-found`
 *     and one whose author is protected `.../not-authorized-for-resource`
 *     (a suspended author's post too, where X answers the same), in `errors`
 *     on a 200 or as the body of a 4xx; the second is answered as hidden,
 *     never as not found
 *   - 429 carries `x-rate-limit-reset`, a Unix timestamp
 * Used against X since the live run of 2026-10-29. The repost reference below
 * is newer and has not met a real repost yet (`pnpm x:check`).
 *
 * Reposts: a repost is a post of its own, with its own ID and the account that
 * reposted as `author_id`. What tells it apart is a reference of type
 * `retweeted` to the post it repeats; a reply (`replied_to`) and a quote
 * (`quoted`) refer to a post too, but are the author's own work. X's current
 * documentation asks for the references with `expansions=referenced_posts`, the
 * one before it with `tweet.fields=referenced_tweets`, and live replies still
 * use older field names elsewhere, so both spellings are asked and read. X
 * answers 400 to a name it does not take: the lookup then asks with the next
 * spelling and at last without one, so a renamed parameter can cost the repost
 * check but never every submission. Only the reference's type is parsed. Not
 * exercised against X yet: `pnpm x:check` on a repost confirms it.
 *
 * Batch lookup, read from docs.x.com (Get Posts by IDs) on 2026-12-10:
 *   - GET https://api.x.com/2/tweets?ids=<1 to 100 IDs, comma-separated>,
 *     each `^[0-9]{1,19}$`, with `expansions=author_id`; accepts the app token
 *   - a 200 carries the posts found under `data[]` (`id`, `author_id`) and
 *     problems under `errors[]`, each with a `type` and an optional
 *     `resource_id`
 *   - only `data[].id`, `data[].author_id`, `errors[].resource_id` and
 *     `errors[].type` are parsed; a not-found problem naming an asked ID is
 *     "not found", a not-authorized one "hidden", and an ID in neither list
 *     stays unknown (`resource-unavailable` included: it is not an answer)
 * Confirmed live on 2026-12-10 with one read-only call.
 *
 * Edit history, read from docs.x.com (edit posts) on 2026-12-10 and seen in
 * the live reply above: every post carries `edit_history_tweet_ids` by
 * default, the IDs of all its versions, oldest first. A lookup by a version's
 * own ID returns that version. The docs conflict on that last point, so a
 * returned post whose `id` was not asked but whose history holds an asked ID
 * answers for that asked ID. Only the IDs are parsed: the newest one is
 * checked as a post ID and becomes `latestId` when it is not the asked ID; a
 * history that is malformed, leaves out the asked ID or ends in an ID that is
 * not canonical is ignored and logged, never fatal to the lookup.
 *
 * Errors carry the step, the HTTP status and, on a 429, the reset time only:
 * X's bodies and the request parameters stay out of them.
 */
const AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
const TOKEN_URL = "https://api.x.com/2/oauth2/token";
const ME_URL = "https://api.x.com/2/users/me";
const POST_URL = "https://api.x.com/2/tweets";

/** The least X accepts for GET /2/users/me. The contributor's token reads no posts. */
const SCOPE = "users.read tweet.read";

const DEFAULT_TIMEOUT_MS = 10_000;

const tokenSchema = z.object({ access_token: z.string().min(1) });
/** `name` and `username` are in the reply too; they are not parsed, so they cannot leave. */
const meSchema = z.object({ data: z.object({ id: xUserIdSchema }) });
/** The edit history is taken as it comes and checked in `editChain`, so a bad one costs the flag, not the lookup. */
const editHistory = z.unknown().optional();
/** The posts a post refers to, checked in `isRepost`: a list X sent in another shape says nothing. */
const references = z.unknown().optional();
/** `text`, `includes` and every other field of the reply are stripped here. */
const postSchema = z.object({
  data: z.object({ author_id: xUserIdSchema, edit_history_tweet_ids: editHistory, referenced_posts: references, referenced_tweets: references }),
});

/** How the single lookup asks for the referenced posts, in the order tried. The last asks for the author alone. */
const LOOKUP_QUERIES = ["expansions=author_id,referenced_posts", "expansions=author_id&tweet.fields=referenced_tweets", "expansions=author_id"] as const;

const repostReference = z.object({ type: z.enum(["retweeted", "reposted"]) });

/** True only when a reference X sent says this post repeats another one. */
function isRepost(...lists: readonly unknown[]): boolean {
  return lists.some((list) => Array.isArray(list) && list.some((r) => repostReference.safeParse(r).success));
}

/** X saying the post is not there: missing or deleted. Older replies name the twitter.com host. */
const NOT_FOUND = /^https:\/\/api\.(?:x|twitter)\.com\/2\/problems\/resource-not-found$/;
/** X saying the post is there but not for the app to read: its author is protected (or suspended, where X answers the same). Not a deletion. */
const NOT_AUTHORIZED = /^https:\/\/api\.(?:x|twitter)\.com\/2\/problems\/not-authorized-for-resource$/;

/** What a problem type answers about a post, or undefined when it is not an answer. A not-authorized problem wins, so a mixed answer is never a deletion. */
function noPostAnswer(types: readonly string[]): PostAuthor | undefined {
  if (types.some((t) => NOT_AUTHORIZED.test(t))) return { found: false, hidden: true };
  if (types.some((t) => NOT_FOUND.test(t))) return { found: false, hidden: false };
  return undefined;
}

const problem = z.object({ type: z.string() });
/** A reply with no post in it and a problem, either as the body itself or under `errors`. Only `type` is read. */
const noPostSchema = z.union([
  z.object({ data: z.undefined().optional(), errors: z.array(problem).min(1) }).transform((v) => v.errors),
  problem.transform((v) => [v]),
]);
/** The batch reply: found posts and per-ID problems. Every other field, `text` included, is stripped here. */
const postsSchema = z.object({
  data: z.array(z.object({ id: postIdSchema, author_id: xUserIdSchema, edit_history_tweet_ids: editHistory })).optional(),
  errors: z.array(z.object({ resource_id: z.string().optional(), type: z.string() })).optional(),
});

/** Statuses whose body can say "no such post"; any other non-200 is X failing to answer. */
const NO_POST_STATUSES: ReadonlySet<number> = new Set([200, 403, 404]);

type Step = "token" | "identity" | "post" | "posts";
type Reason = "unreachable" | "status" | "body" | "id";

function failed(step: Step, details: { reason: Reason; status?: number; resetAt?: number }): AppError {
  return new AppError("X", `x ${step} request failed`, { step, ...details });
}

/** An edit history as a list of strings, or undefined when X sent none or one that is not such a list (logged). */
function editChain(raw: unknown, step: Step): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw) && raw.every((id): id is string => typeof id === "string")) return raw;
  log.warn("x edit history ignored", { step, reason: "shape" });
  return undefined;
}

/**
 * The newest version of `asked` when it was edited after it: the last ID of
 * the chain, when the chain holds `asked` and does not end with it. A newest
 * ID that is not canonical is ignored and logged, so the post counts as unedited.
 */
function latestOf(asked: string, chain: readonly string[] | undefined, step: Step): string | null {
  if (chain === undefined || chain.length === 0) return null;
  if (!chain.includes(asked)) {
    log.warn("x edit history ignored", { step, reason: "unrelated" });
    return null;
  }
  const newest = chain[chain.length - 1];
  if (newest === undefined || newest === asked) return null;
  if (!postIdSchema.safeParse(newest).success) {
    log.warn("x edit history ignored", { step, reason: "id" });
    return null;
  }
  return newest;
}

/** Every version of `asked` when it was edited, or undefined. A chain that leaves out `asked` is another post's. */
function versionsOf(asked: string, chain: readonly string[] | undefined): readonly string[] | undefined {
  if (!chain?.includes(asked)) return undefined;
  const ids = chain.filter((id) => postIdSchema.safeParse(id).success);
  return ids.length > 1 ? ids : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export interface XApiConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** app-only token, used for the post-author lookup alone */
  bearerToken: string;
}

export class XApi implements XPort {
  /** Index into LOOKUP_QUERIES of the first spelling X has not refused. */
  private lookupQuery = 0;

  constructor(
    private readonly config: XApiConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  authorizeUrl({ state, codeChallenge }: { state: string; codeChallenge: string }): string {
    const params: Array<[string, string]> = [
      ["response_type", "code"],
      ["client_id", this.config.clientId],
      ["redirect_uri", this.config.redirectUri],
      ["scope", SCOPE],
      ["state", state],
      ["code_challenge", codeChallenge],
      ["code_challenge_method", "S256"],
    ];
    // Percent-encoded by hand: X documents the scope list with %20, and URLSearchParams would write "+".
    return `${AUTHORIZE_URL}?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
  }

  async identify({ code, codeVerifier }: { code: string; codeVerifier: string }): Promise<{ xUserId: string }> {
    const basic = Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64");
    const token = await this.call(
      "token",
      TOKEN_URL,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${basic}` },
        body: new URLSearchParams({
          code,
          grant_type: "authorization_code",
          redirect_uri: this.config.redirectUri,
          code_verifier: codeVerifier,
        }).toString(),
      },
      tokenSchema,
    );
    const me = await this.call("identity", ME_URL, { method: "GET", headers: { authorization: `Bearer ${token.access_token}` } }, meSchema);
    return { xUserId: me.data.id };
  }

  async postAuthor(postId: string): Promise<PostAuthor> {
    // The ID becomes part of the path, so it is checked here whatever the caller did.
    if (!postIdSchema.safeParse(postId).success) throw failed("post", { reason: "id" });
    const { status, text, resetAt } = await this.lookup(postId);
    if (!NO_POST_STATUSES.has(status)) throw failed("post", { reason: "status", status, ...(resetAt === undefined ? {} : { resetAt }) });
    const json = parseJson(text);
    if (status === 200) {
      const post = postSchema.safeParse(json);
      if (post.success) {
        const { author_id, edit_history_tweet_ids, referenced_posts, referenced_tweets } = post.data.data;
        const chain = editChain(edit_history_tweet_ids, "post");
        const versions = versionsOf(postId, chain);
        return {
          found: true,
          authorId: author_id,
          latestId: latestOf(postId, chain, "post"),
          ...(versions ? { versions } : {}),
          ...(isRepost(referenced_posts, referenced_tweets) ? { repost: true } : {}),
        };
      }
    }
    const problems = noPostSchema.safeParse(json);
    const answer = problems.success ? noPostAnswer(problems.data.map((p) => p.type)) : undefined;
    if (answer) return answer;
    throw failed("post", { reason: status === 200 ? "body" : "status", status });
  }

  /**
   * The request behind `postAuthor`, asking for the referenced posts too. A
   * spelling X refused with a 400 is not tried again by this instance, unless
   * no spelling worked: then the 400 was about something else, or both names
   * are gone, and the next lookup starts over.
   */
  private async lookup(postId: string): Promise<{ status: number; text: string; resetAt?: number }> {
    const first = this.lookupQuery;
    for (let i = first; ; i++) {
      const last = i === LOOKUP_QUERIES.length - 1;
      const res = await this.send("post", `${POST_URL}/${postId}?${LOOKUP_QUERIES[i]}`, {
        method: "GET",
        headers: { authorization: `Bearer ${this.config.bearerToken}` },
      });
      if (res.status === 400 && !last) continue;
      if (last && res.status !== 400) log.warn("x repost check unavailable", { step: "post", status: 400 });
      if (!last && i > first) this.lookupQuery = i;
      return res;
    }
  }

  async postsStatus(ids: readonly string[]): Promise<Map<string, PostAuthor>> {
    const asked = new Set(ids);
    // The IDs become part of the query, so each is checked here whatever the caller did.
    if (asked.size === 0 || asked.size > POSTS_PER_LOOKUP || ids.some((id) => !postIdSchema.safeParse(id).success)) {
      throw failed("posts", { reason: "id" });
    }
    const { status, text, resetAt } = await this.send("posts", `${POST_URL}?ids=${[...asked].join(",")}&expansions=author_id`, {
      method: "GET",
      headers: { authorization: `Bearer ${this.config.bearerToken}` },
    });
    if (status !== 200) throw failed("posts", { reason: "status", status, ...(resetAt === undefined ? {} : { resetAt }) });
    const body = postsSchema.safeParse(parseJson(text));
    if (!body.success) throw failed("posts", { reason: "body", status });

    const out = new Map<string, PostAuthor>();
    // A problem first, so a post X lists as found wins over any problem naming the same ID.
    const problemsOf = new Map<string, string[]>();
    for (const p of body.data.errors ?? []) {
      if (p.resource_id !== undefined && asked.has(p.resource_id)) problemsOf.set(p.resource_id, [...(problemsOf.get(p.resource_id) ?? []), p.type]);
    }
    for (const [id, types] of problemsOf) {
      const answer = noPostAnswer(types);
      if (answer) out.set(id, answer);
    }
    const posts = (body.data.data ?? []).map((p) => ({ id: p.id, authorId: p.author_id, chain: editChain(p.edit_history_tweet_ids, "posts") }));
    // A newer version returned for an asked ID still answers for it (the docs conflict on which version comes back).
    for (const post of posts) {
      if (asked.has(post.id)) continue;
      for (const id of post.chain ?? []) {
        if (asked.has(id)) out.set(id, { found: true, authorId: post.authorId, latestId: latestOf(id, post.chain, "posts") });
      }
    }
    // Last, so a post returned under its own asked ID wins over any other answer for it.
    for (const post of posts) {
      if (asked.has(post.id)) out.set(post.id, { found: true, authorId: post.authorId, latestId: latestOf(post.id, post.chain, "posts") });
    }
    return out;
  }

  /** One request that must answer 200 with a body the schema accepts. */
  private async call<T>(step: Step, url: string, init: RequestInit, schema: z.ZodType<T>): Promise<T> {
    const { status, text } = await this.send(step, url, init);
    if (status !== 200) throw failed(step, { reason: "status", status });
    const parsed = schema.safeParse(parseJson(text));
    if (!parsed.success) throw failed(step, { reason: "body", status });
    return parsed.data;
  }

  /** The one place a request leaves for X. Answers with the status, the raw body and, on a 429, when the limit resets. */
  private async send(step: Step, url: string, init: RequestInit): Promise<{ status: number; text: string; resetAt?: number }> {
    try {
      // A redirect would leave the fixed host, so it is an error, not followed.
      const res = await this.fetchImpl(url, { ...init, redirect: "error", signal: AbortSignal.timeout(this.timeoutMs) });
      // The body read can time out too: same failure as the connect.
      const text = await res.text();
      const reset = res.status === 429 ? res.headers.get("x-rate-limit-reset") : null;
      return { status: res.status, text, ...(reset !== null && /^[0-9]{1,12}$/.test(reset) ? { resetAt: Number(reset) } : {}) };
    } catch {
      // The cause is dropped on purpose: nothing from the request may ride along.
      throw failed(step, { reason: "unreachable" });
    }
  }
}
