import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import { env } from "@/config/env";

/**
 * HMAC-signed session cookie. Payload is public-key + expiry only; roles are
 * always re-read from the database so a revoked grant takes effect at once.
 */
/**
 * `__Host-` in production: the browser then accepts the cookie only from this
 * exact host over HTTPS, with no Domain. Without it a page on another
 * proofwork.online subdomain (the testnet site) could set a cookie of the same
 * name for the parent domain and have it sent here. The prefix needs HTTPS, so
 * local development keeps the plain name.
 */
// Read from process.env, not `env`: importing this module must not validate the environment (build safety).
const COOKIE = process.env.NODE_ENV === "production" ? "__Host-pw_session" : "pw_session";
const TTL_SECONDS = 60 * 60 * 24;

/**
 * `exp` and `iat` are in whole seconds, as they always were, so a build from
 * before 2026-12-10 (an Instant Rollback) still reads every token right.
 * `iatMs` repeats the issue time to the millisecond; tokens issued before it
 * existed have none (`issuedAt`).
 */
const payloadSchema = z.object({
  pk: z.string().regex(/^G[A-Z2-7]{55}$/),
  exp: z.number().int(),
  iat: z.number().int(),
  iatMs: z.number().int().optional(),
  /** The network the token was issued for: a testnet session is not a mainnet one, whatever secret signed it. */
  net: z.enum(["testnet", "mainnet"]),
});
export type Session = z.infer<typeof payloadSchema>;

/** When the token was issued: to the millisecond when it carries `iatMs`, else the start of its `iat` second. */
export function issuedAt(s: Session): Date {
  return new Date(s.iatMs ?? s.iat * 1000);
}

function sign(data: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(data).digest("base64url");
}

export function encodeSession(pk: string, now = Date.now()): string {
  // `iatMs`: a sign-in in the same second as a logout must not count as revoked by it.
  const payload: Session = { pk, iat: Math.floor(now / 1000), iatMs: Math.floor(now), exp: Math.floor(now / 1000) + TTL_SECONDS, net: env.STELLAR_NETWORK };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body)}`;
}

export function decodeSession(token: string | undefined, now = Date.now()): Session | null {
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = sign(body);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const parsed = payloadSchema.safeParse(JSON.parse(Buffer.from(body, "base64url").toString("utf8")));
  if (!parsed.success) return null;
  if (parsed.data.exp * 1000 < now) return null;
  if (parsed.data.net !== env.STELLAR_NETWORK) return null;
  return parsed.data;
}

export async function setSessionCookie(pk: string): Promise<void> {
  const jar = await cookies();
  jar.set(COOKIE, encodeSession(pk), {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: TTL_SECONDS,
  });
}

export async function clearSessionCookie(): Promise<void> {
  const jar = await cookies();
  // Not `jar.delete`: it sends no Secure, and a browser ignores a `__Host-` cookie without it, so the token would stay.
  jar.set(COOKIE, "", { httpOnly: true, secure: env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 0 });
}

export async function readSession(): Promise<Session | null> {
  const jar = await cookies();
  return decodeSession(jar.get(COOKIE)?.value);
}
