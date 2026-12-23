import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { isAllowedOrigin } from "@/config/env";
import { AppError, httpStatus, isAppError, type ErrorCode } from "./errors";
import { describeError, log } from "./logger";
import { enforce, limiters } from "./ratelimit";

/** `application/json`, with a charset parameter or without. */
const JSON_CONTENT_TYPE = /^application\/json\s*(?:;\s*charset=[A-Za-z0-9._-]+\s*)?$/i;

/**
 * Refuses a write that a page on another site could have sent with the
 * session cookie (FORBIDDEN, 403). Every method but GET and HEAD must carry
 * a JSON content type, which a cross-site form cannot send without a CORS
 * preflight, and an `Origin` that is one of this deployment's origins
 * (`allowedOrigins` in config/env.ts). Browsers send `Origin` on every such
 * request, same-site ones included, so a missing header is refused too.
 *
 * `jsonRoute` runs this before anything else. A write route that does not use
 * `jsonRoute` calls it itself. The only routes without it are the ones no
 * browser calls: POST /api/cron/posts, which takes a bearer secret.
 */
export async function assertSameSiteWrite(req: Request): Promise<void> {
  if (req.method === "GET" || req.method === "HEAD") return;
  const type = req.headers.get("content-type");
  const origin = req.headers.get("origin");
  if (type !== null && JSON_CONTENT_TYPE.test(type.trim()) && origin !== null && isAllowedOrigin(origin)) return;
  // Refusals are logged at most at the login rate per address, so a flood cannot fill the logs.
  // Past the limit, or with the limiter down, the answer is the same 403, unlogged.
  try {
    await enforce(limiters.authIp, `csrf:ip:${clientIp(req)}`);
  } catch {
    throw AppError.forbidden("cross-site request refused");
  }
  log.warn("cross-site request refused", { method: req.method, path: new URL(req.url).pathname, origin: origin?.slice(0, 200) ?? null, contentType: type?.slice(0, 100) ?? null });
  throw AppError.forbidden("cross-site request refused");
}

/** Postgres stores no NUL character in text, so a body holding one is refused here rather than failing in a query. */
function refuseNul(_key: string, value: unknown): unknown {
  if (typeof value === "string" && value.includes("\0")) throw new SyntaxError("NUL character");
  return value;
}

/**
 * Route-handler wrapper: refuses cross-site writes, parses the JSON body with
 * a zod schema, maps AppError to a status code, and never leaks internals on 500.
 */
type Handler<I> = (input: I, req: Request) => Promise<Response | object>;

export function jsonRoute<S extends z.ZodTypeAny>(schema: S, handler: Handler<z.infer<S>>): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      await assertSameSiteWrite(req);
      let raw: unknown = {};
      if (req.method !== "GET") {
        const text = await req.text();
        try {
          raw = text ? JSON.parse(text, refuseNul) : {};
        } catch {
          // Only the body parse maps to 400; a SyntaxError from the handler is a server fault.
          return NextResponse.json({ error: "VALIDATION", message: "malformed JSON" }, { status: 400 });
        }
      }
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        throw AppError.validation("invalid request", { issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) });
      }
      const out = await handler(parsed.data, req);
      return out instanceof Response ? out : NextResponse.json(out);
    } catch (e) {
      return errorResponse(e);
    }
  };
}

/** A campaign or submission id from the URL path: the shape `newId` produces, bounded. */
export const routeIdSchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/);

/** Validates an `[id]` path segment; called inside `jsonRoute` so a bad id answers 400 like a bad body. */
export function parseRouteId(raw: string): string {
  const parsed = routeIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw AppError.validation("invalid request", { issues: parsed.error.issues.map((i) => ({ path: ["id", ...i.path], message: i.message })) });
  }
  return parsed.data;
}

/**
 * The detail keys a client may see, per error code. Everything else an error
 * carries (a provider's status, body or sample, raw schema issues, account and
 * contract ids) stays on the server: it is logged by `errorResponse` and never
 * sent. The components read `details.issues` of a VALIDATION answer only.
 */
const CLIENT_DETAILS: Partial<Record<ErrorCode, readonly string[]>> = {
  VALIDATION: ["issues"],
  RATE_LIMITED: ["retryAfter", "resetAt"],
  // Funder caps, missing wallet items, and which side of an X binding is taken: the 409 copy names these.
  CONFLICT: ["caps", "missing", "reason"],
  // "blocked".
  FORBIDDEN: ["reason"],
};

/** Detail keys any error may show: `finished`, the submission ids an approve request finished on chain before it failed. */
const ANY_CODE_DETAILS: readonly string[] = ["finished"];

const issueSchema = z.object({ path: z.array(z.unknown()), message: z.string() });

/** A field path and its message, nothing else: a zod issue also carries what was received. Path keys that are not indexes become strings. */
function clientIssues(value: unknown): unknown {
  if (!Array.isArray(value)) return undefined;
  return value.flatMap((i) => {
    const parsed = issueSchema.safeParse(i);
    return parsed.success ? [{ path: parsed.data.path.map((p) => (typeof p === "number" ? p : String(p))), message: parsed.data.message }] : [];
  });
}

/** The client-safe part of an error's details, or null; whatever is held back is logged. */
function clientDetails(e: AppError): Record<string, unknown> | null {
  if (!e.details) return null;
  const allowed = [...(CLIENT_DETAILS[e.code] ?? []), ...ANY_CODE_DETAILS];
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    const value = key === "issues" ? clientIssues(e.details[key]) : e.details[key];
    if (value !== undefined) out[key] = value;
  }
  const held = Object.keys(e.details).filter((k) => !allowed.includes(k));
  if (held.length > 0) log.warn("error details kept server-side", { code: e.code, message: e.message, details: e.details });
  return Object.keys(out).length > 0 ? out : null;
}

/** Maps a thrown error to a JSON error response; never leaks internals on 500, nor details outside `CLIENT_DETAILS`. */
export function errorResponse(e: unknown): Response {
  if (isAppError(e)) {
    return NextResponse.json({ error: e.code, message: e.message, details: clientDetails(e) }, { status: httpStatus(e.code) });
  }
  log.error("unhandled route error", { err: describeError(e) });
  return NextResponse.json({ error: "INTERNAL", message: "internal error" }, { status: 500 });
}

/**
 * Redirect answer for GET routes reached by navigation. `location` is a path
 * on this site or a fixed external URL built by the server, never caller
 * input. Not cacheable: such a URL can carry a one-time code.
 */
export function redirectTo(location: string): Response {
  return new Response(null, { status: 307, headers: { location, "cache-control": "no-store" } });
}

/**
 * Host the request reached, for the login message. Read from the request URL,
 * which the runtime builds from the Host header; never from the body.
 */
export function requestHost(req: Request): string {
  return new URL(req.url).host;
}

/**
 * Client IP for rate-limit keys. Safe on Vercel only: the platform overwrites
 * x-forwarded-for with the connecting IP and sets x-real-ip to the same value,
 * so a client cannot spoof it. Behind another proxy or bare `next start`,
 * key on a header that proxy sets instead (see README, Deployment).
 */
export function clientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  return (xff ? xff.split(",")[0]?.trim() : undefined) || req.headers.get("x-real-ip") || "unknown";
}
