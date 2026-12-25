import "server-only";
import { unstable_cache } from "next/cache";
import { cache } from "react";
import type { Db } from "@/db/client";
import type { Campaign, EscrowOp, Payout } from "@/db/schema";
import { getEscrow } from "@/escrow";
import type { OnChainEscrow } from "@/escrow/port";
import { log } from "@/lib/logger";
import { within } from "@/lib/within";
import { landedHash, opMayLand, ownCloseShown, showsClose } from "./escrow-ops";

/**
 * What pages show of an escrow itself, its balance first, read from the
 * ledger through Soroban RPC (`readOnChain`): never a Trustless Work request,
 * so a page view neither spends the provider quota the money operations share
 * nor waits in their request queue.
 */

/** Longest, in seconds, that views of the public campaign page share one balance read of an escrow. */
export const ESCROW_BALANCE_TTL_S = 60;

/**
 * The escrow as the ledger holds it now. A page view asks for it once, however
 * many of its parts need it (`cache`): they all tell of the same moment, and
 * while the RPC is slow they wait for one request, not for one after another.
 */
const onLedger = cache((contractId: string): Promise<OnChainEscrow> => getEscrow().readOnChain(contractId));

/** The escrow's USDC balance as the ledger holds it now. */
export async function ledgerBalance(contractId: string): Promise<string> {
  return (await onLedger(contractId)).balance;
}

/** `ledgerBalance` reads only the contract id; the other two arguments are here because arguments are part of the cache key. */
const readCached: (contractId: string, recorded: string | null, minute: number) => Promise<string> = unstable_cache(ledgerBalance, ["escrow-balance"], {
  revalidate: ESCROW_BALANCE_TTL_S,
});

/**
 * `ledgerBalance`, shared across requests and instances (Next's data cache)
 * by the views of one clock minute that expect the same `recorded` figure.
 * Next answers with an entry of any age once more after it ran out, so the
 * minute is in the key and an older one is never found. The recorded figure
 * is there too: after a fund, a release or a return the ledger is read again
 * at once, not compared with the balance from before. A read that throws is
 * not cached.
 */
export function cachedEscrowBalance(contractId: string, recorded: string | null, now = Date.now()): Promise<string> {
  return readCached(contractId, recorded, Math.floor(now / (ESCROW_BALANCE_TTL_S * 1000)));
}

/** Payouts that are over on their escrow without the app, and what it holds after them. */
export interface SettledOutside {
  payouts: Payout[];
  balance: string;
}

/**
 * Of these payouts, open in the records, the ones that are over on the escrow
 * and that no press on a page can record: the funder released the milestone
 * with another client, or the dispute resolver settled it. Where the app has
 * prepared a release of its own, that one is taken for it while it can still
 * turn up and once it landed: another press of Release records it
 * (`prepareOp`). Null when there is none.
 */
export async function settledOutside(contractId: string, open: readonly Payout[], ops: readonly EscrowOp[]): Promise<SettledOutside | null> {
  const escrow = getEscrow();
  const { milestones, balance } = await onLedger(contractId);
  const payouts: Payout[] = [];
  for (const p of open) {
    const m = milestones.find((x) => x.index === p.milestoneIndex);
    if (!m?.released && !m?.resolved) continue;
    const own = ops.find((op) => op.kind === "release" && (op.payload as { milestoneIndex?: number | null }).milestoneIndex === p.milestoneIndex);
    if (own && (opMayLand(own, true) || (await landedHash(own, escrow)) !== null)) continue;
    payouts.push(p);
  }
  return payouts.length > 0 ? { payouts, balance } : null;
}

/** The longest a page or a new post waits for the escrow to say whether the campaign was closed on it. */
const CLOSE_READ_MS = 4_000;

/**
 * Whether the app's own close is on the escrow of a campaign the records have
 * open (`ownCloseShown`): the next press of Close records it, and that turns
 * down every post nobody has decided. False also when nobody can say in time:
 * then the records count.
 */
export async function closeShown(c: Pick<Campaign, "id" | "slug" | "closedAt" | "escrowContractId">, conn: Db): Promise<boolean> {
  const contractId = c.escrowContractId;
  if (c.closedAt !== null || contractId === null) return false;
  try {
    return await within(ownCloseShown(c.id, async () => showsClose(await onLedger(contractId)), getEscrow, conn), CLOSE_READ_MS);
  } catch (e) {
    log.warn("close not looked up on the escrow", { slug: c.slug, err: e instanceof Error ? e.message : String(e) });
    return false;
  }
}

/** A read that loses this race still finishes in the background and fills the cache above for the next view. */
export { ReadTimeout, within } from "@/lib/within";
