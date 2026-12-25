import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { vi } from "vitest";
import type { Serialize } from "@/db/advisory-lock";
import type { Db } from "@/db/client";
import * as schema from "@/db/schema";
import type { FakeEscrow } from "@/escrow/fake";
import type { EscrowPort } from "@/escrow/port";

/**
 * Two servers of the app on one real Postgres and one network, as two
 * instances of a deployment are. Each has its own copy of every module, so its
 * own queues in memory and its own pool: between them only the database can
 * decide. PGlite, under every other test here, has a single connection, so
 * nothing in it ever runs at the same time.
 */
const MIGRATIONS = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
const quiet = { onnotice: () => undefined };

/** Up to `ms` milliseconds. */
export const moment = (ms = 5) => new Promise<void>((done) => setTimeout(done, Math.random() * ms));

/** The network as a server reaches it: every call takes a moment each way, and what the platform signs itself goes one at a time (`turns` in `src/escrow/index.ts`). */
function overTheWire(net: FakeEscrow, turns: Serialize): EscrowPort {
  return new Proxy(net, {
    get(_, name: string) {
      const fn: unknown = Reflect.get(net, name);
      if (typeof fn !== "function") return fn;
      return (...args: unknown[]) => {
        const call = async (): Promise<unknown> => {
          await moment();
          try {
            return await Reflect.apply(fn, net, args);
          } finally {
            await moment();
          }
        };
        return ["appendMilestones", "markDelivered", "approveMilestones"].includes(name) ? turns(call) : call();
      };
    },
  });
}

async function server(url: string) {
  vi.resetModules();
  // Thousands of refused presses would each write their line.
  vi.doMock("@/lib/logger", async (original) => ({ ...(await original<object>()), log: { debug() {}, info() {}, warn() {}, error() {} } }));
  vi.stubEnv("DATABASE_URL", url);
  // What the app reads without being handed an escrow (`closeShown`) is the same network.
  vi.doMock("@/escrow", () => ({ getEscrow: () => escrow }));
  const [{ db }, locks, campaign, payout, submission, review, account, { FakeEscrow }, { FakeDecisionLedger }] = await Promise.all([
    import("@/db/client"),
    import("@/db/advisory-lock"),
    import("@/services/campaign"),
    import("@/services/payout"),
    import("@/services/submission"),
    import("@/services/review"),
    import("@/services/x-account"),
    import("@/escrow/fake"),
    import("@/ledger/decision-ledger"),
  ]);
  const net = new FakeEscrow();
  const ledger = Object.assign(new FakeDecisionLedger(), { serialize: locks.advisoryLock(db, locks.DECISION_LEDGER_LOCK) });
  const escrow = overTheWire(net, locks.advisoryLock(db, locks.PLATFORM_ADMIN_LOCK));
  return { db, net, ledger, escrow, campaign, payout, submission, review, account };
}
export type Server = Awaited<ReturnType<typeof server>>;

export interface Servers {
  a: Server;
  b: Server;
  /** The tables' owner: sets up rows and reads what came of them, past both servers. */
  own: Db;
  /** Drops the database, which also ends the servers' own connections. */
  leave(): Promise<void>;
}

/** In a database of their own on the Postgres at `admin`, whose user may create one. */
export async function twoServers(admin: string): Promise<Servers> {
  const root = postgres(admin, { max: 1, ...quiet });
  const name = `race_${process.pid}_${Date.now()}`;
  await root.unsafe(`create database ${name}`);
  const url = new URL(admin);
  url.pathname = `/${name}`;
  const owner = postgres(url.href, { max: 4, ...quiet });
  await migrate(drizzle({ client: owner }), { migrationsFolder: MIGRATIONS });
  // The app's own role (migration 0024), as in every other test.
  url.searchParams.set("options", "-c role=proofwork_app");
  const [a, b] = [await server(url.href), await server(url.href)];
  // One network and one ledger account under both.
  for (const kept of ["escrows", "pending", "keys", "sequences", "landed", "failed", "used", "calls", "behind"]) Reflect.set(b.net, kept, Reflect.get(a.net, kept));
  Reflect.set(b.net, "counter", 1_000_000);
  for (const kept of ["commits", "signed"]) Reflect.set(b.ledger, kept, Reflect.get(a.ledger, kept));
  return {
    a,
    b,
    own: drizzle({ client: owner, schema }) as unknown as Db,
    async leave() {
      await owner.end();
      await root.unsafe(`drop database ${name} with (force)`);
      await root.end();
    },
  };
}
