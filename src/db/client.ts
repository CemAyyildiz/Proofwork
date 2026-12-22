import "server-only";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { env } from "@/config/env";
import * as schema from "./schema";
import { dbSocket, oneQueryPerConnection } from "./socket";

/**
 * One connection pool per server process. Works unchanged against local
 * Postgres and Neon (pooled connection string) — no vendor driver.
 */
type Client = ReturnType<typeof drizzle<typeof schema>>;
let instance: Client | undefined;

function create(): Client {
  // postgres-js takes a socket factory at run time (src/connection.js) but leaves it
  // out of its types; a typed variable, not a literal, carries it past them.
  const options: postgres.Options<Record<string, never>> & { socket: typeof dbSocket } = {
    max: env.NODE_ENV === "production" ? 5 : 10,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
    socket: dbSocket,
  };
  const client = oneQueryPerConnection(postgres(env.DATABASE_URL, options));
  return drizzle({ client, schema });
}

/** Created on first query so `next build` can import server modules without a database. */
export const db: Client = new Proxy({} as Client, {
  get(_t, prop: string | symbol) {
    instance ??= create();
    const value = instance[prop as keyof Client];
    return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(instance) : value;
  },
});
/**
 * What services accept as `conn`: the pool above, a transaction, or the
 * in-process PGlite database the unit tests use.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;
