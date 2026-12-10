import { sql } from "drizzle-orm";
import type { Db } from "./client";

/**
 * Runs `fn` in a transaction that first takes the Postgres advisory lock
 * named `name` (`pg_advisory_xact_lock(hashtext(name))`). The lock is held
 * until the transaction ends, so callers of the same name run one at a time
 * across every server instance, and a crashed holder frees it with its
 * connection.
 *
 * `fn` gets the transaction. Writes that must outlast a failure inside `fn`
 * go through the pool instead: with postgres-js they run on another
 * connection while this one holds the lock.
 */
export async function withAdvisoryLock<T>(conn: Db, name: string, fn: (tx: Db) => Promise<T>): Promise<T> {
  return conn.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${name}))`);
    return fn(tx);
  });
}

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

/**
 * The advisory lock `name` as a `Serialize`, for work that runs outside the
 * lock's transaction (network calls, writes through the pool). Callers in
 * this process queue in memory first, so at most one of them holds a pooled
 * connection blocked on the lock: a queue of waiters can never take every
 * connection from the holder, whose own writes need one.
 */
export function advisoryLock(conn: Db, name: string): Serialize {
  const local = oneAtATime();
  return <T>(fn: () => Promise<T>) => local(() => withAdvisoryLock(conn, name, () => fn()));
}

/** Lock name of the decision ledger account: one decision transaction signed and sent at a time. */
export const DECISION_LEDGER_LOCK = "decision-ledger";

/** Lock name for one funder's open-campaign and open-budget caps. */
export function funderCapsLock(pubkey: string): string {
  return `funder-caps:${pubkey}`;
}
