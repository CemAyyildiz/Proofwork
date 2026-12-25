import { z } from "zod";
import { AppError } from "@/lib/errors";

export interface LandedOptions {
  /** Ask one time, for a transaction sent a while ago. By default the answer waits for the next few ledgers. */
  once?: boolean;
}

/** Whether a transaction is on chain and successful. Injected so unit tests need no network. */
export type TxLandedReader = (txHash: string, o?: LandedOptions) => Promise<boolean>;

/** A transaction as Horizon holds it: whether it succeeded, its envelope, and when its ledger closed. */
export interface TxRecord {
  successful: boolean;
  envelopeXdr: string;
  at: Date;
}

/** The record of a transaction some ledger holds, null for one Horizon does not know. */
export type TxReader = (txHash: string) => Promise<TxRecord | null>;

/** The transaction that took a sequence number of an account: its hash, with the outer one of a fee bump, and whether it succeeded. */
export interface UsedNumber {
  hashes: string[];
  successful: boolean;
}

/** The transaction of `account` under this sequence number, null while Horizon shows none. */
export type NumberReader = (account: string, sequence: string) => Promise<UsedNumber | null>;

/** Horizon's JSON body of an account, for the caller to read what it needs of it. */
export type AccountReader = (address: string) => Promise<unknown>;

const TX_HASH = /^[0-9a-f]{64}$/;
const horizonTx = z.object({ successful: z.boolean() });
const horizonTxRecord = z.object({ successful: z.boolean(), envelope_xdr: z.string().min(1), created_at: z.coerce.date() });
const horizonAccountTxs = z.object({
  _embedded: z.object({
    records: z.array(
      z.object({
        hash: z.string(),
        successful: z.boolean(),
        source_account: z.string(),
        source_account_sequence: z.string(),
        inner_transaction: z.object({ hash: z.string() }).optional(),
      }),
    ),
  }),
});
const horizonRoot = z.object({ history_latest_ledger_closed_at: z.coerce.date() });

const TIMEOUT_MS = 5_000;
/** Past this no new request is started, so a Horizon that hangs holds the caller for under half a minute. */
const WAIT_MS = 15_000;
/** Stellar closes a ledger about every 6 seconds. Asked `once`, a Horizon whose newest is older than this is behind. */
const MAX_LEDGER_AGE_MS = 60_000;

/** One GET on Horizon, under the time limit. No answer at all throws; what the answer means is the caller's question. */
function horizonGet(horizonUrl: string, fetchImpl: typeof fetch): (path: string) => Promise<Response> {
  const base = horizonUrl.replace(/\/+$/, "");
  return async (path) => {
    try {
      return await fetchImpl(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (cause) {
      throw new AppError("ESCROW", "could not reach Horizon", undefined, { cause });
    }
  };
}

/** Asked once: a transaction somebody names by its hash is on chain already. */
export function horizonTxRead(horizonUrl: string, fetchImpl: typeof fetch = fetch): TxReader {
  const get = horizonGet(horizonUrl, fetchImpl);
  return async (txHash) => {
    if (!TX_HASH.test(txHash)) return null;
    const res = await get(`/transactions/${txHash}`);
    if (res.status === 404) return null;
    const parsed = horizonTxRecord.safeParse(res.ok ? await res.json().catch(() => null) : null);
    if (!parsed.success) throw new AppError("ESCROW", `Horizon gave no readable answer about transaction ${txHash.slice(0, 12)}…`);
    return { successful: parsed.data.successful, envelopeXdr: parsed.data.envelope_xdr, at: parsed.data.created_at };
  };
}

/** How far back a used number is looked for: it was free minutes ago. */
const RECENT_TXS = 20;

/**
 * Read from one answer on purpose. A public Horizon is several servers, and
 * two answers can come from two different moments; one that names the
 * transaction a number was used by is proof by itself, whatever ledger that
 * server is at.
 */
export function horizonNumberRead(horizonUrl: string, fetchImpl: typeof fetch = fetch): NumberReader {
  const get = horizonGet(horizonUrl, fetchImpl);
  return async (account, sequence) => {
    const res = await get(`/accounts/${account}/transactions?order=desc&limit=${RECENT_TXS}&include_failed=true`);
    if (res.status === 404) return null;
    const parsed = horizonAccountTxs.safeParse(res.ok ? await res.json().catch(() => null) : null);
    if (!parsed.success) throw new AppError("ESCROW", "Horizon gave no readable answer about an account's transactions");
    // The list holds what others sent to the account too.
    const tx = parsed.data._embedded.records.find((r) => r.source_account === account && r.source_account_sequence === sequence);
    return tx ? { hashes: [tx.hash, ...(tx.inner_transaction ? [tx.inner_transaction.hash] : [])], successful: tx.successful } : null;
  };
}

export function horizonAccount(horizonUrl: string, fetchImpl: typeof fetch = fetch): AccountReader {
  const get = horizonGet(horizonUrl, fetchImpl);
  return async (address) => {
    const res = await get(`/accounts/${address}`);
    if (!res.ok) throw new AppError("ESCROW", `Horizon answered ${res.status} about an account`);
    return res.json();
  };
}

export interface HorizonTxOptions {
  fetchImpl?: typeof fetch;
  /** How often a transaction Horizon does not know yet is asked for: about 15 s, several ledgers of Horizon lag. */
  tries?: number;
  retryMs?: number;
}

/**
 * Horizon's record of a transaction: true only for one it reports as
 * successful, false for one that failed or that it does not know although it
 * has the ledgers that could hold it: a ledger closed since the question when
 * the answer was waited for, a recent one when it was asked `once`. Anything
 * else throws (no answer, an answer it cannot read, a Horizon that is behind),
 * so a caller never takes "could not ask" for "did not land".
 */
export function horizonTxLanded(horizonUrl: string, o: HorizonTxOptions = {}): TxLandedReader {
  const tries = o.tries ?? 10;
  const retryMs = o.retryMs ?? 1_500;
  const get = horizonGet(horizonUrl, o.fetchImpl ?? fetch);
  /** What Horizon says of the transaction, null while it does not know it. */
  const ask = async (txHash: string): Promise<boolean | null> => {
    const res = await get(`/transactions/${txHash}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new AppError("ESCROW", `Horizon answered ${res.status} for transaction ${txHash.slice(0, 12)}…`);
    const parsed = horizonTx.safeParse(await res.json().catch(() => null));
    if (!parsed.success) throw new AppError("ESCROW", "unexpected transaction response from Horizon");
    return parsed.data.successful;
  };
  /** Refuses the answer "not known" from a Horizon that has no ledger closed at `since` or later. */
  const assertCurrent = async (since: number): Promise<void> => {
    const res = await get("/");
    const parsed = horizonRoot.safeParse(res.ok ? await res.json().catch(() => null) : null);
    if (!parsed.success) throw new AppError("ESCROW", "Horizon did not say which ledger it is at");
    if (parsed.data.history_latest_ledger_closed_at.getTime() < since) {
      throw new AppError("ESCROW", "Horizon is behind the network, so it cannot say whether the transaction landed");
    }
  };

  return async (txHash, { once = false } = {}) => {
    if (!TX_HASH.test(txHash)) return false;
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      const last = once || attempt >= tries || Date.now() - startedAt >= WAIT_MS;
      try {
        const answer = await ask(txHash);
        if (answer !== null) return answer;
        if (last) {
          // Ledgers close on full seconds.
          await assertCurrent(once ? Date.now() - MAX_LEDGER_AGE_MS : Math.floor(startedAt / 1000) * 1000);
          return false;
        }
      } catch (e) {
        if (last) throw e;
      }
      await new Promise((r) => setTimeout(r, retryMs));
    }
  };
}
