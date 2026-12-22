import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { accessLog, accounts } from "@/db/schema";
import { PLAIN, PLAIN_LINES, plainLines } from "@/domain/plain-text";
import { pubkeySchema } from "@/domain/wallet-auth";
import { AppError } from "@/lib/errors";
import { newId } from "@/lib/ids";
import { requireOps } from "./access";
import { revokeSessionsIn } from "./sessions";

/**
 * Ops blocking a wallet. A blocked wallet can still sign in and read. A block
 * stops new actions, through `assertNotBlocked`: submitting, connecting X,
 * requesting funder access, appealing, deciding (sealed rounds included),
 * creating a campaign, building a new deploy, fund or remainder-return
 * transaction, sending a deploy or remainder return still unsent, approving
 * a pick that needs a new milestone, and ops work (role changes,
 * funder-request decisions, blocks). A role grant and a funder-request
 * approval refuse a blocked target wallet too, and an approval refuses a new
 * pick whose contributor is blocked.
 *
 * It never stops what is already on chain or owed: a transaction already sent
 * is still reconciled, a resumed approval still finishes its milestones, and
 * confirming a fund, closing a campaign and releasing approved milestones are
 * not checked, so escrowed money is never stranded. Its past decisions and
 * payouts stay as they are, and its roles are left to the access tools. Every
 * block and unblock writes an access-log entry in the same transaction, and a
 * block also ends the wallet's sessions there.
 *
 * `services/access.ts` calls `assertNotBlocked` and runs in scripts too, so
 * this module does not import "server-only" and every function takes its
 * connection.
 */

export const blockSchema = z.object({
  pubkey: pubkeySchema,
  reason: plainLines(z.string().trim().min(3).max(500).regex(PLAIN_LINES, PLAIN)),
});
export const unblockSchema = z.object({ pubkey: pubkeySchema });

export type BlockInput = z.infer<typeof blockSchema>;

function parse<S extends z.ZodTypeAny>(schema: S, input: unknown): z.infer<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw AppError.validation("invalid request", { issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) });
  }
  return parsed.data;
}

export interface BlockState {
  blockedAt: Date;
  reason: string;
}

/** The wallet's block, or null when it is not blocked. */
export async function blockState(pubkey: string, conn: Db): Promise<BlockState | null> {
  const [row] = await conn
    .select({ blockedAt: accounts.blockedAt, reason: accounts.blockedReason })
    .from(accounts)
    .where(eq(accounts.pubkey, pubkey))
    .limit(1);
  return row?.blockedAt ? { blockedAt: row.blockedAt, reason: row.reason ?? "" } : null;
}

/** The refusal of a blocked wallet's own action. */
export function walletBlocked(): AppError {
  return new AppError("FORBIDDEN", "this wallet is blocked", { reason: "blocked" });
}

/** Refuses (FORBIDDEN, `details.reason` "blocked") a blocked wallet. The one check every refused action goes through. */
export async function assertNotBlocked(pubkey: string, conn: Db): Promise<void> {
  if (await blockState(pubkey, conn)) throw walletBlocked();
}

/** The refusal of an approval pick whose contributor is blocked, naming the submission. */
export function blockedContributor(shortId: string): AppError {
  return AppError.conflict(`${shortId}: this contributor's wallet is blocked`);
}

/** True for the error `assertNotBlocked` throws. */
export function isBlockedError(e: unknown): boolean {
  return e instanceof AppError && e.code === "FORBIDDEN" && e.details?.["reason"] === "blocked";
}

/**
 * Blocks a wallet with a reason. Ops only, never the ops wallet itself, and
 * not by an ops wallet that is blocked. A wallet that never signed in gets
 * its account row here, with no seen times, so it does not count as
 * registered. Blocking a wallet already blocked is refused and changes nothing.
 * Every session the wallet holds ends with the block, as on logout.
 */
export async function blockWallet(input: BlockInput, actor: { pubkey: string }, conn: Db, now: Date = new Date()): Promise<void> {
  const { pubkey, reason } = parse(blockSchema, input);
  await conn.transaction(async (tx) => {
    await requireOps(actor.pubkey, tx);
    await assertNotBlocked(actor.pubkey, tx);
    if (pubkey === actor.pubkey) throw AppError.conflict("you cannot block your own wallet");
    const block = { blockedAt: now, blockedReason: reason, blockedBy: actor.pubkey };
    const changed = await tx
      .insert(accounts)
      .values({ pubkey, ...block })
      .onConflictDoUpdate({ target: accounts.pubkey, set: block, setWhere: sql`${accounts.blockedAt} is null` })
      .returning({ pubkey: accounts.pubkey });
    if (changed.length === 0) throw AppError.conflict("this wallet is already blocked");
    await tx.insert(accessLog).values({ id: newId("acl"), pubkey, role: null, action: "block", actorPubkey: actor.pubkey, via: "admin", reason, at: now });
    await revokeSessionsIn(pubkey, tx);
  });
}

/** Lifts a wallet's block. Ops only, not by an ops wallet that is blocked. A wallet that is not blocked is refused and nothing is logged. */
export async function unblockWallet(input: { pubkey: string }, actor: { pubkey: string }, conn: Db, now: Date = new Date()): Promise<void> {
  const { pubkey } = parse(unblockSchema, input);
  await conn.transaction(async (tx) => {
    await requireOps(actor.pubkey, tx);
    await assertNotBlocked(actor.pubkey, tx);
    const changed = await tx
      .update(accounts)
      .set({ blockedAt: null, blockedReason: null, blockedBy: null })
      .where(and(eq(accounts.pubkey, pubkey), isNotNull(accounts.blockedAt)))
      .returning({ pubkey: accounts.pubkey });
    if (changed.length === 0) throw AppError.conflict("this wallet is not blocked");
    await tx.insert(accessLog).values({ id: newId("acl"), pubkey, role: null, action: "unblock", actorPubkey: actor.pubkey, via: "admin", at: now });
  });
}

export interface BlockedWallet {
  pubkey: string;
  blockedAt: Date;
  reason: string;
  blockedBy: string | null;
}

/** The admin page reads at most this many blocked wallets, newest block first. */
export const BLOCKED_LIMIT = 200;

/** Blocked wallets, newest block first, at most BLOCKED_LIMIT; `cut` when more exist. Ops only. */
export async function blockedWallets(actor: { pubkey: string }, conn: Db): Promise<{ wallets: BlockedWallet[]; cut: boolean }> {
  await requireOps(actor.pubkey, conn);
  // One row past the limit tells whether the list was cut.
  const rows = await conn
    .select({ pubkey: accounts.pubkey, blockedAt: accounts.blockedAt, reason: accounts.blockedReason, blockedBy: accounts.blockedBy })
    .from(accounts)
    .where(isNotNull(accounts.blockedAt))
    .orderBy(desc(accounts.blockedAt), desc(accounts.pubkey))
    .limit(BLOCKED_LIMIT + 1);
  const wallets = rows.flatMap((r) => (r.blockedAt ? [{ pubkey: r.pubkey, blockedAt: r.blockedAt, reason: r.reason ?? "", blockedBy: r.blockedBy }] : []));
  return { wallets: wallets.slice(0, BLOCKED_LIMIT), cut: wallets.length > BLOCKED_LIMIT };
}
