import { eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { sessionRevocations } from "@/db/schema";

/**
 * Session revocation: every session token of a wallet issued before
 * `revoked_before` is refused. Logout and a block both end sessions here.
 * The block runs in scripts too, so this module does not import
 * "server-only" and every function takes its connection.
 */

/** Invalidate every session token issued for this key up to now. Runs inside the caller's transaction when given one. */
export async function revokeSessionsIn(pubkey: string, conn: Db): Promise<void> {
  const now = new Date();
  await conn
    .insert(sessionRevocations)
    .values({ pubkey, revokedBefore: now })
    .onConflictDoUpdate({ target: sessionRevocations.pubkey, set: { revokedBefore: now } });
}

/** True when a token issued at `issuedAt` has been revoked by a later logout or block. */
export async function sessionRevoked(pubkey: string, issuedAt: Date, conn: Db): Promise<boolean> {
  const rows = await conn.select().from(sessionRevocations).where(eq(sessionRevocations.pubkey, pubkey)).limit(1);
  const r = rows[0];
  return r !== undefined && issuedAt.getTime() < r.revokedBefore.getTime();
}
