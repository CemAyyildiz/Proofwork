import { sql } from "drizzle-orm";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";
import type { Db } from "./client";

/** Longest a request waits for an advisory lock another instance holds before it is answered "busy". */
export const ADVISORY_LOCK_TIMEOUT = "20s";

/** Runs `fn` while holding a lock; calls of one lock run one at a time. */
export type Serialize = <T>(fn: () => Promise<T>) => Promise<T>;

/** One call at a time within this process, in arrival order. A call that throws frees the next. */
export function oneAtATime(): Serialize {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}

/** This process's queue per lock name; an entry goes once its queue is empty. */
const queues = new Map<string, { tail: Promise<unknown>; waiting: number }>();

function queued<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const q = queues.get(name) ?? { tail: Promise.resolve(), waiting: 0 };
  queues.set(name, q);
  q.waiting++;
  const run = q.tail.then(fn, fn);
  q.tail = run.catch(() => undefined);
  void q.tail.then(() => {
    q.waiting--;
    if (q.waiting === 0 && queues.get(name) === q) queues.delete(name);
  });
  return run;
}

/** SQLSTATE 55P03 (lock_not_available): `lock_timeout` ran out. Drizzle wraps driver errors, so the cause chain is walked. */
function isLockTimeout(e: unknown): boolean {
  let cur: unknown = e;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth++) {
    if ((cur as { code?: unknown }).code === "55P03") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

/** How often a lock held across network calls speaks on its connection; well under DB_SILENCE_MS. */
export const LOCK_HEARTBEAT_MS = 10_000;

/** Waits for `work` while a small query every LOCK_HEARTBEAT_MS keeps the transaction's connection from being cut as silent. */
async function whileAwake<T>(tx: Db, work: Promise<T>): Promise<T> {
  let beat: Promise<unknown> = Promise.resolve();
  const timer = setInterval(() => {
    // A failed beat means the connection is gone; the commit reports that.
    beat = beat.then(() => tx.execute(sql`select 1`)).catch(() => undefined);
  }, LOCK_HEARTBEAT_MS);
  try {
    return await work;
  } finally {
    clearInterval(timer);
    await beat;
  }
}

export interface LockOptions {
  /**
   * `fn` did its lasting work outside the transaction (a chain write, writes
   * through the pool): if the transaction then fails, even while `fn` runs,
   * that work still happens, so its own outcome is waited for and returned and
   * the failure logged. The lock's connection is also kept from falling silent
   * meanwhile (DB_SILENCE_MS). Leave false when `fn` writes through `tx`:
   * those writes are undone with it.
   */
  keepResultIfCommitFails?: boolean;
}

/**
 * Runs `fn` holding the Postgres advisory lock named `name`
 * (`pg_advisory_xact_lock(hashtext(name))`), taken in a transaction that ends
 * when `fn` does. Callers of one name run one at a time across every server
 * instance, and a crashed holder frees the lock with its connection.
 *
 * Callers in this process queue in memory first, so at most one of them holds
 * a pooled connection while it waits for the lock: waiters can never take
 * every connection from the holder, whose own writes may need one. Waiting
 * for a holder elsewhere is bounded by ADVISORY_LOCK_TIMEOUT, then the caller
 * gets UNAVAILABLE.
 *
 * `fn` gets the transaction; its writes through `tx` commit as the lock is
 * released.
 */
export async function withAdvisoryLock<T>(conn: Db, name: string, fn: (tx: Db) => Promise<T>, opts: LockOptions = {}): Promise<T> {
  return queued(name, async () => {
    let work: Promise<T> | undefined;
    try {
      return await conn.transaction(async (tx) => {
        await tx.execute(sql.raw(`set local lock_timeout = '${ADVISORY_LOCK_TIMEOUT}'`));
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${name}))`);
        work = fn(tx);
        return opts.keepResultIfCommitFails ? await whileAwake(tx, work) : await work;
      });
    } catch (e) {
      if (isLockTimeout(e)) {
        log.warn("advisory lock busy", { lock: name });
        throw new AppError("UNAVAILABLE", "busy, try again in a minute", undefined, { cause: e });
      }
      if (work && opts.keepResultIfCommitFails) {
        // Rejects with the work's own error when that is what ended the transaction.
        const result = await work;
        log.error("advisory lock transaction failed but its work finished; keeping the result", { lock: name, err: e instanceof Error ? e.message : String(e) });
        return result;
      }
      throw e;
    }
  });
}

/**
 * The advisory lock `name` as a `Serialize`, for work done outside the lock's
 * transaction (network calls, writes through the pool), such as signing and
 * sending from the decision ledger account. Its result stands even if the
 * lock's own transaction then fails to commit.
 */
export function advisoryLock(conn: Db, name: string): Serialize {
  return <T>(fn: () => Promise<T>) => withAdvisoryLock(conn, name, () => fn(), { keepResultIfCommitFails: true });
}

/** Lock name of the decision ledger account: one decision transaction signed and sent at a time. */
export const DECISION_LEDGER_LOCK = "decision-ledger";

/** Lock names of the two accounts that sign escrow steps for every campaign: one transaction of each at a time. */
export const PLATFORM_ADMIN_LOCK = "platform-admin";
export const PLATFORM_OPS_LOCK = "platform-ops";

/** Lock name for one funder's open-campaign and open-budget caps. */
export function funderCapsLock(pubkey: string): string {
  return `funder-caps:${pubkey}`;
}

/** Lock name for one campaign's intake: a new submission and an early close take turns. */
export function campaignIntakeLock(campaignId: string): string {
  return `campaign-intake:${campaignId}`;
}

/**
 * Holds one X post for the rest of `tx`: submissions of its versions, each
 * with an ID of its own, take turns. `oldestId` is the ID of its first version.
 */
export async function holdPostLock(tx: Db, oldestId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`x-post:${oldestId}`}))`);
}
