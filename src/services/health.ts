import { max, sql } from "drizzle-orm";
import { bigint, pgSchema, serial, text } from "drizzle-orm/pg-core";
import { z } from "zod";
import type { Db } from "@/db/client";
import { schemaVersion, type Migration } from "@/domain/schema-version";
import { log } from "@/lib/logger";
import type { JobRun } from "./job-run";
import type { SorobanRpcState } from "./soroban-rpc";

/**
 * What `/api/health` checks, read without writing anything. Every probe is
 * injected, so the checks run in tests with no network. A probe that throws
 * or runs past its time is `down` (its signal is aborted, so the request
 * stops); one the deployment does not use is `skipped`.
 *
 * Two scopes: `checkCore` (database and schema) is all the public answer
 * runs; `checkHealth` adds the providers, balances, the sweep, the escrow guard
 * and X, for the bearer of the secret only.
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
  /** The migrations bundled with this build (`_journal.json`): the database must be at the last one or later. */
  journal: readonly Migration[];
  now: () => Date;
  /** Each probe gives up after this long. */
  timeoutMs?: number;
}

export interface HealthProbes extends CoreProbes {
  /** Resolves when Redis answers; null when the deployment has no Redis. */
  redis: ((signal: AbortSignal) => Promise<void>) | null;
  /** Resolves when Horizon answers. */
  horizon: (signal: AbortSignal) => Promise<void>;
  /** Every money step reads the escrow there. "other-network" when it serves another network; throws when it is down or behind. */
  sorobanRpc: (signal: AbortSignal) => Promise<SorobanRpcState>;
  /** "rate-limited" when Trustless Work is up but its quota is spent; throws when it refuses or does not answer. */
  trustlessWork: (signal: AbortSignal) => Promise<"ok" | "rate-limited">;
  /** The server accounts that pay network fees. */
  accounts: readonly ServerAccount[];
  /** Spendable XLM of an account as a decimal string, or null when it does not exist. */
  spendableXlm: (pubkey: string, signal: AbortSignal) => Promise<string | null>;
  /** When the post sweep last finished; null as a probe when the deployment runs no sweep. */
  lastSweep: (() => Promise<Date | null>) | null;
  /** The last transaction built by Trustless Work that the guard refused ("escrow-refused" in `job_run`), or null when there is none. */
  lastRefusal: () => Promise<JobRun | null>;
  /** What X last answered ("x-lookup" in `job_run`), or null when nothing was recorded; null as a probe without X credentials. X is never asked here: it bills each look-up. */
  lastXAnswer: (() => Promise<JobRun | null>) | null;
}

/**
 * The sweep is asked for every 15 minutes, but GitHub drops most scheduled runs: from
 * 10 to 22 December 2026 they came 3 to 21 hours apart, in the last week mostly under 8.
 * A 90-minute limit kept the uptime check red with nothing else wrong. A gap over eight
 * hours still counts as down; an external scheduler would let this come back down.
 */
export const SWEEP_MAX_AGE_MS = 8 * 60 * 60_000;

/**
 * A refused provider transaction means Trustless Work moved to other contract code, or
 * something is changing its answers. It counts as down for this long, so the uptime
 * check mails the operator even when nobody tries again.
 */
export const REFUSAL_ALARM_MS = 24 * 60 * 60_000;
const refusalSummary = z.object({ op: z.string().max(40), check: z.string().max(200) });

/** `failure` is left out once X has answered again. */
const xSummary = z.object({ failedAt: z.coerce.date(), failure: z.string().max(40) });
/** Token revoked, credit used up, app suspended: X says no until the operator acts. */
const X_REFUSALS: readonly string[] = ["status 401", "status 402", "status 403"];

/** Whole minutes since `at`. A clock a little ahead on the database side is not a negative age. */
const minutesSince = (at: Date, now: Date) => Math.floor(Math.max(0, now.getTime() - at.getTime()) / 60_000);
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
      const { state, detail } = schemaVersion(await p.appliedMigration(), p.journal);
      return { status: state === "behind" ? "down" : "ok", detail };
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
    component("soroban-rpc", ms, async (signal) =>
      (await p.sorobanRpc(signal)) === "ok" ? { status: "ok", detail: "healthy, on this network" } : { status: "down", detail: "serves another network than this deployment" },
    ),
    component("trustless-work", ms, async (signal) =>
      (await p.trustlessWork(signal)) === "ok" ? { status: "ok", detail: "accepts the API key" } : { status: "ok", detail: "rate limited" },
    ),
    ...p.accounts.map((a) =>
      component(`balance:${a.label}`, ms, async (signal) => {
        const xlm = await p.spendableXlm(a.pubkey, signal);
        // The address in full: it is where the operator has to send the XLM.
        if (xlm === null) return { status: "down", detail: `${a.pubkey} does not exist on the network` };
        const enough = Number(xlm) >= a.minXlm;
        return { status: enough ? "ok" : "down", detail: `${a.pubkey} has ${xlm} XLM free, threshold ${a.minXlm}` };
      }),
    ),
    component("post-sweep", ms, async () => {
      if (p.lastSweep === null) return { status: "skipped", detail: "no sweep configured (CRON_SECRET unset)" };
      const last = await p.lastSweep();
      if (last === null) return { status: "down", detail: "has never finished" };
      const ageMin = minutesSince(last, now);
      return now.getTime() - last.getTime() < SWEEP_MAX_AGE_MS
        ? { status: "ok", detail: `last finished ${ageMin} min ago` }
        : { status: "down", detail: `last finished ${ageMin} min ago, limit ${SWEEP_MAX_AGE_MS / 60_000}` };
    }),
    component("escrow-guard", ms, async () => {
      const last = await p.lastRefusal();
      if (last === null || now.getTime() - last.at.getTime() >= REFUSAL_ALARM_MS) return { status: "ok", detail: "nothing refused in the last day" };
      const what = refusalSummary.safeParse(last.summary);
      return { status: "down", detail: `refused a transaction ${minutesSince(last.at, now)} min ago${what.success ? `: ${what.data.op}, ${what.data.check}` : ""}` };
    }),
    component("x", ms, async () => {
      if (p.lastXAnswer === null) return { status: "skipped", detail: "no X credentials set" };
      const last = await p.lastXAnswer();
      if (last === null) return { status: "ok", detail: "no look-up recorded yet" };
      const failed = xSummary.safeParse(last.summary);
      if (!failed.success) return { status: "ok", detail: `last answered ${minutesSince(last.at, now)} min ago` };
      const { failedAt, failure } = failed.data;
      const ago = `${minutesSince(failedAt, now)} min ago (${failure})`;
      // Busy or briefly away is not down: the next look-up may work, and a sweep that keeps failing shows in "post-sweep".
      return X_REFUSALS.includes(failure) ? { status: "down", detail: `X refused the last look-up ${ago}` } : { status: "ok", detail: `no answer ${ago}, not a refusal` };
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
