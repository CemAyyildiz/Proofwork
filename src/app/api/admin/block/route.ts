import { db } from "@/db/client";
import { requireUser } from "@/lib/current-user";
import { jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { blockSchema, blockWallet, unblockSchema, unblockWallet } from "@/services/moderation";

export const runtime = "nodejs";

/**
 * Ops block a wallet with a reason (POST) or lift its block (DELETE). The
 * `ops` role and the self-block refusal are checked in the service against
 * the session wallet; nothing here trusts the caller.
 */
export const POST = jsonRoute(blockSchema, async (input) => {
  const user = await requireUser();
  await enforce(limiters.admin, `admin:${user.pubkey}`);
  await blockWallet(input, user, db);
  return { ok: true };
});

export const DELETE = jsonRoute(unblockSchema, async (input) => {
  const user = await requireUser();
  await enforce(limiters.admin, `admin:${user.pubkey}`);
  await unblockWallet(input, user, db);
  return { ok: true };
});
