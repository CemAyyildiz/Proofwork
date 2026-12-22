import { max, sql } from "drizzle-orm";
import { bigint, pgSchema, serial, text } from "drizzle-orm/pg-core";
import type { Db } from "@/db/client";
import { log } from "@/lib/logger";

/**
 * What `/api/health` checks, read without writing anything. Every probe is
 * injected, so the checks run in tests with no network. A probe that throws
 * or runs past its time is `down` (its signal is aborted, so the request
 * stops); one the deployment does not use is `skipped`.
 *
 * Two scopes: `checkCore` (database and schema) is all the public answer
 * runs; `checkHealth` adds the providers, balances and the sweep, for the
 * bearer of the secret only.
 *
 * `detail` is for the operator behind the bearer secret only: it may name a
 * migration or a balance, never a host, a key or an error from a provider
 * (those go to the server log).
 */
export type ComponentStatus = "ok" | "down" | "skipped";

export interface Component {
  name: string;
  status: ComponentStatus;
  detail: string;
}

export interface HealthReport {
  ok: boolean;
  checkedAt: string;
  components: Component[];
}

export interface ServerAccount {
  /** "platform-admin", "platform-ops", "decision-ledger". */
  label: string;
  pubkey: string;
  /** Down below this many spendable XLM. */
  minXlm: number;
}

export interface CoreProbes {
  /** Resolves when the database answers a query. */
  database: () => Promise<void>;
  /** `created_at` of the newest migration the database has applied, or null when it has none. */
  appliedMigration: () => Promise<number | null>;
  /** The newest migration bundled with this build (`_journal.json`). */
  expectedMigration: { when: number; tag: string };
  /** Tags of the bundled migrations by `when`, to name what the database has. */
  migrationTags: ReadonlyMap<number, string>;
  now: () => Date;
  /** Each probe gives up after this long. */
  timeoutMs?: number;
}

export interface HealthProbes extends CoreProbes {
  /** Resolves when Redis answers; null when the deployment has no Redis. */
  redis: ((signal: AbortSignal) => Promise<void>) | null;
  /** Resolves when Horizon answers. */
  horizon: (signal: AbortSignal) => Promise<void>;
  /** "rate-limited" when Trustless Work is up but its quota is spent; throws when it refuses or does not answer. */
  trustlessWork: (signal: AbortSignal) => Promise<"ok" | "rate-limited">;
  /** The server accounts that pay network fees. */
  accounts: readonly ServerAccount[];
  /** Spendable XLM of an account as a decimal string, or null when it does not exist. */
  spendableXlm: (pubkey: string, signal: AbortSignal) => Promise<string | null>;
  /** When the post sweep last finished; null as a probe when the deployment runs no sweep. */
  lastSweep: (() => Promise<Date | null>) | null;
}

/**
 * The sweep is asked for every 15 minutes, but GitHub drops most scheduled runs: from
 * 10 to 22 December 2026 they came 3 to 21 hours apart, in the last week mostly under 8.
 * A 90-minute limit kept the uptime check red with nothing else wrong. A gap over eight
 * hours still counts as down; an external scheduler would let this come back down.
 */
export const SWEEP_MAX_AGE_MS = 8 * 60 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

class ProbeTimeout extends Error {
  constructor() {
    super("timed out");
    this.name = "ProbeTimeout";
  }
}

/** Runs `run` with a signal that is aborted, and the wait given up, after `ms`. */
async function within<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const e = new ProbeTimeout();
      controller.abort(e);
      reject(e);
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const short = (pubkey: string) => `${pubkey.slice(0, 4)}…${pubkey.slice(-4)}`;

/**
 * Runs `check` for one component. A throw is logged with its message and
 * reported as `down` with a generic detail, so nothing a provider said reaches
 * the response.
 */
async function component(name: string, ms: number, check: (signal: AbortSignal) => Promise<Omit<Component, "name">>): Promise<Component> {
  try {
    return { name, ...(await within(ms, check)) };
  } catch (e) {
    const timedOut = e instanceof ProbeTimeout;
    log.warn("health check down", { component: name, err: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    return { name, status: "down", detail: timedOut ? `no answer within ${ms} ms` : "unreachable or refused" };
  }
}

function report(now: Date, components: Component[]): HealthReport {
  return { ok: components.every((c) => c.status !== "down"), checkedAt: now.toISOString(), components };
}

function coreComponents(p: CoreProbes): Promise<Component>[] {
  const ms = p.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return [
    component("database", ms, async () => {
      await p.database();
      return { status: "ok", detail: "answers queries" };
    }),
    component("schema", ms, async () => {
      const applied = await p.appliedMigration();
      const want = p.expectedMigration;
      if (applied === want.when) return { status: "ok", detail: `at ${want.tag}` };
      // A newer migration is applied before its code is deployed: expected during a release, and the old code still runs.
      if (applied !== null && applied > want.when) return { status: "ok", detail: "database ahead of build" };
      const have = applied === null ? "no migration" : (p.migrationTags.get(applied) ?? "a migration this build does not know");
      return { status: "down", detail: `database has ${have}, this build expects ${want.tag}` };
    }),
  ];
}

/** Database and schema only: what the public answer runs. */
export async function checkCore(p: CoreProbes): Promise<HealthReport> {
  const now = p.now();
  return report(now, await Promise.all(coreComponents(p)));
}

/** Every component: for the bearer of the secret. */
export async function checkHealth(p: HealthProbes): Promise<HealthReport> {
  const ms = p.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = p.now();
  const components = await Promise.all([
    ...coreComponents(p),
    component("redis", ms, async (signal) => {
      if (p.redis === null) return { status: "skipped", detail: "not configured" };
      await p.redis(signal);
      return { status: "ok", detail: "answers ping" };
    }),
    component("horizon", ms, async (signal) => {
      await p.horizon(signal);
      return { status: "ok", detail: "answers" };
    }),
    component("trustless-work", ms, async (signal) =>
      (await p.trustlessWork(signal)) === "ok" ? { status: "ok", detail: "accepts the API key" } : { status: "ok", detail: "rate limited" },
    ),
    ...p.accounts.map((a) =>
      component(`balance:${a.label}`, ms, async (signal) => {
        const xlm = await p.spendableXlm(a.pubkey, signal);
        if (xlm === null) return { status: "down", detail: `${short(a.pubkey)} does not exist on the network` };
        const enough = Number(xlm) >= a.minXlm;
        return { status: enough ? "ok" : "down", detail: `${short(a.pubkey)} has ${xlm} XLM free, threshold ${a.minXlm}` };
      }),
    ),
    component("post-sweep", ms, async () => {
      if (p.lastSweep === null) return { status: "skipped", detail: "no sweep configured (CRON_SECRET unset)" };
      const last = await p.lastSweep();
      if (last === null) return { status: "down", detail: "has never finished" };
      // A clock a little ahead on the database side is not a negative age.
      const age = Math.max(0, now.getTime() - last.getTime());
      const ageMin = Math.floor(age / 60_000);
      return age < SWEEP_MAX_AGE_MS
        ? { status: "ok", detail: `last finished ${ageMin} min ago` }
        : { status: "down", detail: `last finished ${ageMin} min ago, limit ${SWEEP_MAX_AGE_MS / 60_000}` };
    }),
  ]);
  return report(now, components);
}

/** Drizzle's own bookkeeping table: read here only, never part of schema.ts, so drizzle-kit leaves it alone. */
const drizzleMigrations = pgSchema("drizzle").table("__drizzle_migrations", {
  id: serial("id").primaryKey(),
  hash: text("hash").notNull(),
  createdAt: bigint("created_at", { mode: "number" }),
});

/** The database gives up on a probe's statement after this long, so a stuck query frees its connection. */
const STATEMENT_TIMEOUT_MS = 5_000;

/** Resolves when the database answers a trivial query. */
export async function pingDatabase(conn: Db): Promise<void> {
  await conn.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
    await tx.execute(sql`select 1`);
  });
}

/** `created_at` of the newest applied migration: drizzle writes the journal entry's `when` there. */
export async function appliedMigration(conn: Db): Promise<number | null> {
  return conn.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
    const [row] = await tx.select({ at: max(drizzleMigrations.createdAt) }).from(drizzleMigrations);
    return row?.at ?? null;
  });
}
