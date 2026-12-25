import { FeeBumpTransaction, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import { publicEnv } from "@/config/public-env";
import { AppError } from "./errors";

function parse(xdr: string, passphrase: string): Transaction | FeeBumpTransaction {
  try {
    return TransactionBuilder.fromXDR(xdr, passphrase);
  } catch (cause) {
    throw new AppError("VALIDATION", "invalid transaction envelope", undefined, { cause });
  }
}

/** Hash of a transaction envelope. Signing does not change it, so the hash of the
 *  unsigned XDR we prepared must equal the hash of the signed XDR we are asked to submit. */
export function txHashOf(xdr: string, passphrase: string = publicEnv.networkPassphrase): string {
  return parse(xdr, passphrase).hash().toString("hex");
}

/**
 * The envelope's own `timeBounds.maxTime` in unix seconds, or null when it has
 * no upper bound (absent or 0). Trustless Work builds every escrow transaction
 * with one about 2 minutes after it is built.
 */
export function txMaxTime(xdr: string, passphrase: string = publicEnv.networkPassphrase): number | null {
  const parsed = parse(xdr, passphrase);
  const tx = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  const max = Number(tx.timeBounds?.maxTime ?? 0);
  return Number.isFinite(max) && max > 0 ? max : null;
}

/** Whose sequence number the envelope carries, and which. The network takes at most one transaction of an account with the same number. */
export function txNumber(xdr: string, passphrase: string = publicEnv.networkPassphrase): { source: string; sequence: string } {
  const parsed = parse(xdr, passphrase);
  const { source, sequence } = parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : parsed;
  return { source, sequence };
}

/** True when the envelope's maxTime has passed at `nowMs`: the network would refuse it, so it is never sent. */
export function isExpired(xdr: string, nowMs: number = Date.now(), passphrase: string = publicEnv.networkPassphrase): boolean {
  const max = txMaxTime(xdr, passphrase);
  return max !== null && max * 1000 <= nowMs;
}
