import "server-only";
import { createHmac, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import { env } from "@/config/env";

/**
 * HMAC-signed session cookie. Payload is public-key + expiry only; roles are
 * always re-read from the database so a revoked grant takes effect at once.
 */
const COOKIE = "pw_session";
const TTL_SECONDS = 60 * 60 * 24;

/**
 * `exp` is in seconds. `iat` is in milliseconds since 2026-12-10; tokens
 * issued before then carry it in seconds. A seconds value is below 10^12 until
 * the year 33658 and a milliseconds one above it since 2001, so the size tells
 * the two apart (`issuedAt`).
 */
const payloadSchema = z.object({
  pk: z.string().regex(/^G[A-Z2-7]{55}$/),
  exp: z.number().int(),
  iat: z.number().int(),
});
export type Session = z.infer<typeof payloadSchema>;

const MS_THRESHOLD = 1e12;

/**
 * When the token was issued, and whether that is known to the millisecond.
 * A token written to the second only is compared with a logout at second
 * granularity (`isRevoked`): its true issue time can be up to a second later
 * than the value it carries.
 */
export function issuedAt(s: Session): { at: Date; toTheSecond: boolean } {
  return s.iat >= MS_THRESHOLD ? { at: new Date(s.iat), toTheSecond: false } : { at: new Date(s.iat * 1000), toTheSecond: true };
}

function sign(data: string): string {
  return createHmac("sha256", env.SESSION_SECRET).update(data).digest("base64url");
}

export function encodeSession(pk: string, now = Date.now()): string {
  // Milliseconds: a sign-in in the same second as a logout must not count as revoked by it.
  const payload: Session = { pk, iat: Math.floor(now), exp: Math.floor(now / 1000) + TTL_SECONDS };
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
  jar.delete(COOKIE);
}

export async function readSession(): Promise<Session | null> {
  const jar = await cookies();
  return decodeSession(jar.get(COOKIE)?.value);
}
