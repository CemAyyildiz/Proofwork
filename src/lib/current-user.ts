import "server-only";
import { cache } from "react";
import { AppError } from "./errors";
import { log } from "./logger";
import { issuedAt, readSession } from "./session";
import { within } from "./within";
import { isRevoked, rolesFor, type Role } from "@/services/auth";

export interface CurrentUser {
  pubkey: string;
  roles: Set<Role>;
}

/** Session + roles, memoised per request. Roles always come from the database. */
export const currentUser = cache(async (campaignId: string | null = null): Promise<CurrentUser | null> => {
  const s = await readSession();
  if (!s) return null;
  if (await isRevoked(s.pk, issuedAt(s))) return null;
  return { pubkey: s.pk, roles: await rolesFor(s.pk, campaignId) };
});

/** The longest a public page waits for what only its header shows. A stalled database connection is silent for far longer (DB_SILENCE_MS). */
const VIEWER_TIMEOUT_MS = 3_000;

/**
 * Who is looking, for a public page that must render whatever happens: when
 * the session cannot be checked against the database, or not in time, the
 * visitor counts as signed out, and the failure is logged. Display only: whatever a wallet is
 * allowed to do is decided by `currentUser` and `requireUser`, which fail instead.
 */
export const viewer = cache(async (): Promise<CurrentUser | null> => {
  // Outside the try: this read of the cookie is also what makes a page depend on the visitor.
  if (!(await readSession())) return null;
  try {
    return await within(currentUser(), VIEWER_TIMEOUT_MS);
  } catch (e) {
    log.warn("session not read; page shown as signed out", { err: e instanceof Error ? e.message : String(e) });
    return null;
  }
});

export async function requireUser(campaignId: string | null = null): Promise<CurrentUser> {
  const u = await currentUser(campaignId);
  if (!u) throw AppError.unauthenticated();
  return u;
}

export async function requireUserRole(role: Role, campaignId: string | null = null): Promise<CurrentUser> {
  const u = await requireUser(campaignId);
  if (!u.roles.has(role)) throw AppError.forbidden(`requires ${role} role`);
  return u;
}
