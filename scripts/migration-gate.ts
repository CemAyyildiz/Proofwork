import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "../src/db/schema";
import journal from "../src/db/migrations/meta/_journal.json";
import { migrationGate } from "../src/domain/schema-version";
import { appliedMigration } from "../src/services/health";

/**
 * Runs before `next build` (package.json). Migrations are run by hand, so on a
 * production build this compares the database's newest one with the journal in this
 * commit and stops the build when the database is behind: new code that reads a column
 * the database does not have breaks every read of that table. It reads one row as the
 * app's own role and changes nothing. Anywhere else it does nothing.
 *
 * Exit codes: 0 go on (also when the database does not answer) · 1 the database is behind.
 */
async function applied(): Promise<number | null> {
  const url = process.env["DATABASE_URL"];
  if (!url) throw Object.assign(new Error("DATABASE_URL is not set"), { code: "NO_DATABASE_URL" });
  const client = postgres(url, { max: 1, connect_timeout: 5, prepare: false });
  return appliedMigration(drizzle({ client, schema }));
}

void migrationGate({ vercelEnv: process.env["VERCEL_ENV"], applied, journal: journal.entries, timeoutMs: 8_000 }).then(({ exitCode, line }) => {
  if (line !== null) (exitCode === 0 ? process.stdout : process.stderr).write(`${line}\n`);
  process.exit(exitCode);
});
