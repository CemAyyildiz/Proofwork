import "server-only";
import { count, desc, eq } from "drizzle-orm";
import type { Db } from "@/db/client";
import { accounts, profiles, xAccounts } from "@/db/schema";
import { toCsv } from "@/lib/csv";
import { requireOps } from "@/services/access";

/** The admin page shows at most this many connected X accounts, newest connection first. */
export const X_CONNECTED_LIMIT = 200;
/** The CSV download holds at most this many. */
export const X_CONNECTED_EXPORT_LIMIT = 5000;

export interface XConnectedRow {
  pubkey: string;
  xUserId: string;
  connectedAt: Date;
  /** The wallet's public display name, when it set one. */
  displayName: string | null;
  /** The Telegram username the wallet gave to be reached about its bounties: operator only. */
  telegram: string | null;
  blocked: boolean;
}

/**
 * X stores no handle here, only the account's numeric ID. This address opens
 * that account's profile whatever its handle is now.
 */
export const xProfileUrl = (xUserId: string) => `https://x.com/i/user/${encodeURIComponent(xUserId)}`;

/**
 * The wallets with a connected X account, newest connection first, so the
 * operator can reach them on X. Ops only. `total` counts every connection;
 * `cut` says the list stops at `limit`.
 */
export async function xConnected(
  actor: { pubkey: string },
  conn: Db,
  limit: number = X_CONNECTED_LIMIT,
): Promise<{ rows: XConnectedRow[]; total: number; cut: boolean }> {
  await requireOps(actor.pubkey, conn);
  const rows = await conn
    .select({
      pubkey: xAccounts.pubkey,
      xUserId: xAccounts.xUserId,
      connectedAt: xAccounts.connectedAt,
      displayName: profiles.displayName,
      telegram: profiles.telegram,
      blockedAt: accounts.blockedAt,
    })
    .from(xAccounts)
    .leftJoin(profiles, eq(profiles.pubkey, xAccounts.pubkey))
    .leftJoin(accounts, eq(accounts.pubkey, xAccounts.pubkey))
    .orderBy(desc(xAccounts.connectedAt), desc(xAccounts.pubkey))
    .limit(limit);
  const [n] = await conn.select({ n: count() }).from(xAccounts);
  const total = n?.n ?? 0;
  return {
    rows: rows.map(({ blockedAt, ...r }) => ({ ...r, blocked: blockedAt !== null && blockedAt !== undefined })),
    total,
    cut: total > rows.length,
  };
}

export const X_CONNECTED_COLUMNS = ["x_profile", "x_user_id", "wallet", "display_name", "telegram", "connected_at", "blocked"] as const;

/** The list as CSV, one row per connected wallet. */
export function xConnectedCsv(rows: readonly XConnectedRow[]): string {
  return toCsv(
    X_CONNECTED_COLUMNS,
    rows.map((r) => ({
      x_profile: xProfileUrl(r.xUserId),
      x_user_id: r.xUserId,
      wallet: r.pubkey,
      display_name: r.displayName,
      telegram: r.telegram,
      connected_at: r.connectedAt.toISOString(),
      blocked: r.blocked,
    })),
  );
}
