import "server-only";
import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { isAllowedHost } from "@/config/env";
import { publicEnv } from "@/config/public-env";
import { db, type Db } from "@/db/client";
import { accounts, authNonces, profiles, roleGrants } from "@/db/schema";
import { challengeMessage, challengeTransaction, pubkeySchema, verifySignedMessage, verifySignedTransaction, type ChallengeFields } from "@/domain/wallet-auth";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import { revokeSessionsIn, sessionRevoked } from "./sessions";

/**
 * Wallet authentication (AD-7): single-use nonce challenge, see
 * domain/wallet-auth.ts. It is issued twice, as a message and as a transaction
 * that can never be submitted, and the wallet signs the one it is able to.
 * Both name the host the request reached, the network and the nonce's validity
 * window; verification rebuilds them from the stored nonce row and the
 * verifying request's host, so nothing the caller sends at verify time shapes
 * what is checked.
 */
const NONCE_TTL_MS = 5 * 60 * 1000;

/** The stored row holds the expiry only; issue time is always expiry minus the fixed TTL. */
function challengeFor(row: { nonce: string; pubkey: string; expiresAt: Date }, host: string): ChallengeFields {
  return {
    host,
    pubkey: row.pubkey,
    network: publicEnv.networkName,
    nonce: row.nonce,
    issuedAt: new Date(row.expiresAt.getTime() - NONCE_TTL_MS),
    expiresAt: row.expiresAt,
  };
}

/**
 * The host goes into the message the wallet signs, so only this deployment's
 * own hosts are accepted (`allowedOrigins`): a request that reached it under
 * another Host header gets no challenge and no session.
 */
function assertLoginHost(host: string): void {
  if (!isAllowedHost(host)) throw AppError.validation("sign-in is not available on this host");
}

/** An unused challenge is deleted once it has been expired this long. */
export const NONCE_PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;
/** Most rows one prune deletes, so it stays one short statement however far behind it is. */
export const NONCE_PRUNE_BATCH = 500;

/**
 * Deletes up to `limit` challenges that were never used and expired more than
 * NONCE_PRUNE_AFTER_MS ago. Used ones are kept: sign-in metrics and the
 * account backfill read them. Returns how many rows went.
 */
export async function pruneNonces(conn: Db = db, now: Date = new Date(), limit = NONCE_PRUNE_BATCH): Promise<number> {
  const stale = conn
    .select({ nonce: authNonces.nonce })
    .from(authNonces)
    .where(and(isNull(authNonces.usedAt), lt(authNonces.expiresAt, new Date(now.getTime() - NONCE_PRUNE_AFTER_MS))))
    .limit(limit)
    // Two prunes at once (a challenge and the cron) take different rows instead of waiting on each other.
    .for("update", { skipLocked: true });
  const gone = await conn.delete(authNonces).where(inArray(authNonces.nonce, stale)).returning({ nonce: authNonces.nonce });
  return gone.length;
}

export async function issueChallenge(pubkey: string, host: string, conn: Db = db): Promise<{ nonce: string; message: string; transaction: string }> {
  assertLoginHost(host);
  const pk = pubkeySchema.parse(pubkey);
  const nonce = randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + NONCE_TTL_MS);
  await conn.insert(authNonces).values({ nonce, pubkey: pk, expiresAt });
  // Opportunistic and bounded; a failed prune never fails the sign-in.
  try {
    await pruneNonces(conn);
  } catch (e) {
    log.warn("nonce prune failed", { err: e instanceof Error ? e.message : String(e) });
  }
  const challenge = challengeFor({ nonce, pubkey: pk, expiresAt }, host);
  return { nonce, message: challengeMessage(challenge), transaction: challengeTransaction(challenge, publicEnv.networkPassphrase).toXDR() };
}

/** Why a sign-in is refused, as the wallet button shows it: what happened, and what to do now. */
const USED = "This sign-in request was already used. Press Connect wallet again.";
const LATE = `This sign-in request ran out: a wallet has ${NONCE_TTL_MS / 60_000} minutes to approve it. Press Connect wallet again.`;
const UNPROVEN =
  "Proofwork could not verify this signature. Check that the account you picked is the one open in your wallet and try again, or connect another wallet.";

/** How a wallet answers a challenge: its signature over the message, or the challenge transaction with its signature on it. */
export type ChallengeProof = { signature: string } | { transaction: string };

export async function consumeChallenge(
  input: { pubkey: string; nonce: string } & ChallengeProof,
  host: string,
  conn: Db = db,
): Promise<{ pubkey: string }> {
  assertLoginHost(host);
  const pk = pubkeySchema.parse(input.pubkey);
  const rows = await conn
    .select()
    .from(authNonces)
    .where(and(eq(authNonces.nonce, input.nonce), eq(authNonces.pubkey, pk), isNull(authNonces.usedAt)))
    .limit(1);
  const row = rows[0];
  if (!row) throw AppError.unauthenticated(USED);
  if (row.expiresAt.getTime() < Date.now()) throw AppError.unauthenticated(LATE);
  const challenge = challengeFor(row, host);
  const proven =
    "transaction" in input
      ? verifySignedTransaction(pk, challengeTransaction(challenge, publicEnv.networkPassphrase), input.transaction)
      : verifySignedMessage(pk, challengeMessage(challenge), input.signature);
  if (!proven) throw AppError.unauthenticated(UNPROVEN);
  const updated = await conn
    .update(authNonces)
    .set({ usedAt: new Date() })
    .where(and(eq(authNonces.nonce, input.nonce), isNull(authNonces.usedAt)))
    .returning({ nonce: authNonces.nonce });
  if (updated.length !== 1) throw AppError.unauthenticated(USED);
  return { pubkey: pk };
}

/**
 * Registers the wallet as an account, or moves its last-seen time on a repeat
 * sign-in. A row a block created before any sign-in gets its first-seen time
 * here. Called only after the challenge is consumed; a failure here must
 * fail the sign-in, so it is never caught on the way.
 */
export async function recordSignIn(pubkey: string, conn: Db = db, now: Date = new Date()): Promise<void> {
  const pk = pubkeySchema.parse(pubkey);
  await conn
    .insert(accounts)
    .values({ pubkey: pk, firstSeenAt: now, lastSeenAt: now })
    .onConflictDoUpdate({ target: accounts.pubkey, set: { firstSeenAt: sql`coalesce(${accounts.firstSeenAt}, ${now.toISOString()}::timestamptz)`, lastSeenAt: now } });
}

/** True when the wallet has no profile row yet: it was never asked for a profile, so the client sends it to the prompt once. */
export async function needsProfile(pubkey: string, conn: Db = db): Promise<boolean> {
  const rows = await conn.select({ pubkey: profiles.pubkey }).from(profiles).where(eq(profiles.pubkey, pubkey)).limit(1);
  return rows.length === 0;
}

export type Role = "funder" | "reviewer" | "ops";

export async function rolesFor(pubkey: string, campaignId: string | null, conn: Db = db): Promise<Set<Role>> {
  const rows = await conn.select().from(roleGrants).where(eq(roleGrants.pubkey, pubkey));
  const out = new Set<Role>();
  for (const r of rows) {
    if (r.campaignId === null || r.campaignId === campaignId) out.add(r.role);
  }
  return out;
}

/** True when the wallet holds `role` globally or for at least one campaign. */
export async function holdsRoleAnywhere(pubkey: string, role: Role, conn: Db = db): Promise<boolean> {
  const rows = await conn
    .select({ pubkey: roleGrants.pubkey })
    .from(roleGrants)
    .where(and(eq(roleGrants.pubkey, pubkey), eq(roleGrants.role, role)))
    .limit(1);
  return rows.length > 0;
}

/** Invalidate every session token issued for this key up to now. */
export async function revokeSessions(pubkey: string, conn: Db = db): Promise<void> {
  await revokeSessionsIn(pubkey, conn);
}

/** True when a token issued at `issuedAt` has been revoked by a later logout. */
export async function isRevoked(pubkey: string, issuedAt: Date, conn: Db = db): Promise<boolean> {
  return sessionRevoked(pubkey, issuedAt, conn);
}
