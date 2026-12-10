import "server-only";
import { unstable_cache } from "next/cache";
import { getEscrow } from "@/escrow";

/**
 * The escrow balance pages show, read from the ledger through Soroban RPC
 * (`readOnChain`): never a Trustless Work request, so a page view neither
 * spends the provider quota the money operations share nor waits in their
 * request queue.
 */

/** Seconds the public campaign page reuses a balance read for the same escrow. */
export const ESCROW_BALANCE_TTL_S = 60;

/** The escrow's USDC balance as the ledger holds it now. */
export async function ledgerBalance(contractId: string): Promise<string> {
  return (await getEscrow().readOnChain(contractId)).balance;
}

/**
 * `ledgerBalance`, cached per contract id for ESCROW_BALANCE_TTL_S across
 * requests and instances (Next's data cache; the contract id is part of the
 * key as the argument). A read that throws is not cached.
 */
export const cachedEscrowBalance: (contractId: string) => Promise<string> = unstable_cache(ledgerBalance, ["escrow-balance"], {
  revalidate: ESCROW_BALANCE_TTL_S,
});

/** Thrown by `within` when the read took longer than allowed. */
export class ReadTimeout extends Error {
  constructor(ms: number) {
    super(`balance read timed out after ${ms} ms`);
    this.name = "ReadTimeout";
  }
}

/**
 * `read`, or a ReadTimeout after `ms`. The timer is cleared whichever ends
 * first, so a fast read leaves nothing pending. A read that loses the race
 * still finishes in the background and fills the cache for the next view.
 */
export async function within<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadTimeout(ms)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
