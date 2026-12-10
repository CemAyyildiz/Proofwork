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

export interface LockOptions {
  /**
   * `fn` did its lasting work outside the transaction (a chain write, writes
   * through the pool): if the transaction then fails to commit, that work
   * still happened, so its result is returned and the failure logged. Leave
   * false when `fn` writes through `tx`: those writes are undone with it.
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
    let finished = false;
    let result: T | undefined;
    try {
      return await conn.transaction(async (tx) => {
        await tx.execute(sql.raw(`set local lock_timeout = '${ADVISORY_LOCK_TIMEOUT}'`));
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${name}))`);
        result = await fn(tx);
        finished = true;
        return result;
      });
    } catch (e) {
      if (isLockTimeout(e)) {
        log.warn("advisory lock busy", { lock: name });
        throw new AppError("UNAVAILABLE", "busy, try again in a minute", undefined, { cause: e });
      }
      if (finished && opts.keepResultIfCommitFails) {
        log.error("advisory lock transaction failed after its work finished; keeping the result", { lock: name, err: e instanceof Error ? e.message : String(e) });
        return result as T;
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

/** Lock name for one funder's open-campaign and open-budget caps. */
export function funderCapsLock(pubkey: string): string {
  return `funder-caps:${pubkey}`;
}

/** Lock name for one campaign's intake: a new submission and an early close take turns. */
export function campaignIntakeLock(campaignId: string): string {
  return `campaign-intake:${campaignId}`;
}
