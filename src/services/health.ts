import { max, sql } from "drizzle-orm";
import { bigint, pgSchema, serial, text } from "drizzle-orm/pg-core";
import type { Db } from "@/db/client";
import { log } from "@/lib/logger";

/**
 * What `/api/health` checks: each part the app needs to move money and keep
 * its records, read without writing anything. Every probe is injected, so the
 * checks run in tests with no network. A probe that throws or runs past its
 * time is `down`; one the deployment does not use is `skipped`.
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
}

export interface HealthProbes {
  /** Resolves when the database answers a query. */
  database: () => Promise<void>;
  /** `created_at` of the newest migration the database has applied, or null when it has none. */
  appliedMigration: () => Promise<number | null>;
  /** The newest migration bundled with this build (`_journal.json`). */
  expectedMigration: { when: number; tag: string };
  /** Tags of the bundled migrations by `when`, to name what the database has. */
  migrationTags: ReadonlyMap<number, string>;
  /** Resolves when Redis answers; null when the deployment has no Redis. */
  redis: (() => Promise<void>) | null;
  /** Resolves when Horizon answers. */
  horizon: () => Promise<void>;
  /** Resolves when Trustless Work accepts the API key (one cheap read). */
  trustlessWork: () => Promise<void>;
  /** The server accounts that pay network fees. */
  accounts: readonly ServerAccount[];
  /** Spendable XLM of an account as a decimal string, or null when it does not exist. */
  spendableXlm: (pubkey: string) => Promise<string | null>;
  /** An account below this many spendable XLM is down. */
  minXlm: number;
  /** When the post sweep last finished; null as a probe when the deployment runs no sweep. */
  lastSweep: (() => Promise<Date | null>) | null;
  now: () => Date;
  /** Each probe gives up after this long. */
  timeoutMs?: number;
}

/** The sweep runs every 15 minutes; three missed runs in a row is down. */
export const SWEEP_MAX_AGE_MS = 45 * 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

class ProbeTimeout extends Error {
  constructor() {
    super("timed out");
    this.name = "ProbeTimeout";
  }
}

async function within<T>(ms: number, run: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProbeTimeout()), ms);
  });
  try {
    return await Promise.race([run(), timeout]);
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
async function component(name: string, ms: number, check: () => Promise<Omit<Component, "name">>): Promise<Component> {
  try {
    return { name, ...(await within(ms, check)) };
  } catch (e) {
    const timedOut = e instanceof ProbeTimeout;
    log.warn("health check down", { component: name, err: e instanceof Error ? `${e.name}: ${e.message}` : String(e) });
    return { name, status: "down", detail: timedOut ? `no answer within ${ms} ms` : "unreachable or refused" };
  }
}

export async function checkHealth(p: HealthProbes): Promise<HealthReport> {
  const ms = p.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = p.now();
  const components = await Promise.all([
    component("database", ms, async () => {
      await p.database();
      return { status: "ok", detail: "answers queries" };
    }),
    component("schema", ms, async () => {
      const applied = await p.appliedMigration();
      const want = p.expectedMigration;
      if (applied === want.when) return { status: "ok", detail: `at ${want.tag}` };
      const have = applied === null ? "no migration" : (p.migrationTags.get(applied) ?? "a migration this build does not know");
      return { status: "down", detail: `database has ${have}, this build expects ${want.tag}` };
    }),
    component("redis", ms, async () => {
      if (p.redis === null) return { status: "skipped", detail: "not configured" };
      await p.redis();
      return { status: "ok", detail: "answers ping" };
    }),
    component("horizon", ms, async () => {
      await p.horizon();
      return { status: "ok", detail: "answers" };
    }),
    component("trustless-work", ms, async () => {
      await p.trustlessWork();
      return { status: "ok", detail: "accepts the API key" };
    }),
    ...p.accounts.map((a) =>
      component(`balance:${a.label}`, ms, async () => {
        const xlm = await p.spendableXlm(a.pubkey);
        if (xlm === null) return { status: "down", detail: `${short(a.pubkey)} does not exist on the network` };
        const enough = Number(xlm) >= p.minXlm;
        return { status: enough ? "ok" : "down", detail: `${short(a.pubkey)} has ${xlm} XLM free, threshold ${p.minXlm}` };
      }),
    ),
    component("post-sweep", ms, async () => {
      if (p.lastSweep === null) return { status: "skipped", detail: "no sweep configured (CRON_SECRET unset)" };
      const last = await p.lastSweep();
      if (last === null) return { status: "down", detail: "has never finished" };
      const ageMin = Math.floor((now.getTime() - last.getTime()) / 60_000);
      return now.getTime() - last.getTime() < SWEEP_MAX_AGE_MS
        ? { status: "ok", detail: `last finished ${ageMin} min ago` }
        : { status: "down", detail: `last finished ${ageMin} min ago, limit ${SWEEP_MAX_AGE_MS / 60_000}` };
    }),
  ]);
  return { ok: components.every((c) => c.status !== "down"), checkedAt: now.toISOString(), components };
}

/** Drizzle's own bookkeeping table: read here only, never part of schema.ts, so drizzle-kit leaves it alone. */
const drizzleMigrations = pgSchema("drizzle").table("__drizzle_migrations", {
  id: serial("id").primaryKey(),
  hash: text("hash").notNull(),
  createdAt: bigint("created_at", { mode: "number" }),
});

/** Resolves when the database answers a trivial query. */
export async function pingDatabase(conn: Db): Promise<void> {
  await conn.execute(sql`select 1`);
}

/** `created_at` of the newest applied migration: drizzle writes the journal entry's `when` there. */
export async function appliedMigration(conn: Db): Promise<number | null> {
  const [row] = await conn.select({ at: max(drizzleMigrations.createdAt) }).from(drizzleMigrations);
  return row?.at ?? null;
}
