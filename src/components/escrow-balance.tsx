import { publicEnv } from "@/config/public-env";
import { formatUsdc } from "@/lib/format";
import { log } from "@/lib/logger";
import { ledgerBalance, within } from "@/services/escrow-balance";

/** Longest the funder page waits on the live escrow balance. */
export const BALANCE_TIMEOUT_MS = 10_000;

/**
 * The escrow balance read from the ledger, uncached (the funder checks it
 * right after moving money), or null when the read fails or is too slow:
 * never a database figure. No Trustless Work request: the page does not
 * wait in the money operations' queue.
 */
async function liveBalance(slug: string, contractId: string): Promise<string | null> {
  try {
    return await within(ledgerBalance(contractId), BALANCE_TIMEOUT_MS);
  } catch (e) {
    log.warn("escrow balance read failed", { slug, err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

const line = "inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-full px-3.5 py-1.5 text-[13px]";

/** Shown while the balance streams in after the rest of the page. */
export function EscrowBalanceLoading() {
  return (
    <p className={`${line} bg-white/[0.05] text-white/55`}>
      <span aria-hidden="true" className="size-1.5 animate-ping rounded-full bg-white/60 text-white/60" />
      Reading balance from Stellar…
    </p>
  );
}

/** The funder page's balance line; rendered inside <Suspense> so the page never waits on the chain read. */
export async function EscrowBalance({ slug, contractId }: { slug: string; contractId: string }) {
  const balance = await liveBalance(slug, contractId);
  if (balance === null) {
    return (
      // A slow or failed read says nothing about the money: a neutral line and where to check, not an alarm.
      <p className={`${line} bg-white/[0.05] text-white/60`}>
        <span aria-hidden="true" className="size-1.5 rounded-full bg-white/40" />
        Balance unavailable, check on-chain:{" "}
        <a className="font-semibold text-white underline decoration-white/30 underline-offset-4 hover:decoration-white" href={publicEnv.explorerContractUrl(contractId)} target="_blank" rel="noreferrer">
          escrow on stellar.expert ↗
        </a>
      </p>
    );
  }
  return (
    <p className={`${line} bg-accent/10 text-white/70 [&_strong]:font-semibold [&_strong]:text-accent`}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-accent" />
      Balance <strong>{formatUsdc(balance)}</strong> <span className="font-mono text-[11px] uppercase tracking-[0.12em] text-white/60">read from Stellar</span>
    </p>
  );
}
