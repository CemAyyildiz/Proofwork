import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { describe, expect, it } from "vitest";
import * as schema from "@/db/schema";

/**
 * Migration 0020: row level security on every table and nothing granted to
 * Supabase's API roles. The roles exist on Supabase only; the second case
 * creates them, as Supabase does, before the migrations run.
 */
const MIGRATIONS = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));
const RLS_SQL = readFileSync(`${MIGRATIONS}/0020_rls_lockdown.sql`, "utf8");

const tableNames = (Object.values(schema) as unknown[])
  .filter((v): v is PgTable => is(v, PgTable))
  .map((t) => getTableConfig(t).name)
  .sort();

describe("row level security", () => {
  it("is on for every table in schema.ts after the migrations", async () => {
    expect(tableNames.length).toBeGreaterThanOrEqual(18);
    const client = new PGlite();
    try {
      await migrate(drizzle({ client, schema }), { migrationsFolder: MIGRATIONS });
      const rows = await client.query<{ relname: string; relrowsecurity: boolean }>(
        "select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r'",
      );
      const rls = new Map(rows.rows.map((r) => [r.relname, r.relrowsecurity]));
      for (const name of tableNames) expect([name, rls.get(name)]).toEqual([name, true]);
    } finally {
      await client.close();
    }
  });

  it("gives the app's role rows on every table and nothing else (migration 0024)", async () => {
    const client = new PGlite();
    try {
      await client.exec("CREATE ROLE service_role NOLOGIN BYPASSRLS");
      await client.exec("ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role");
      await migrate(drizzle({ client, schema }), { migrationsFolder: MIGRATIONS });

      const attrs = await client.query("select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin from pg_roles where rolname = 'proofwork_app'");
      expect(attrs.rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolcanlogin: false }]);

      // A table a later migration adds must get its grant and its policy there: this is what fails when it does not.
      const grants = await client.query<{ t: string; sel: boolean; ins: boolean; upd: boolean; del: boolean; trunc: boolean; policy: boolean }>(
        `select t.tablename as t,
                has_table_privilege('proofwork_app', t.rel, 'SELECT') as sel,
                has_table_privilege('proofwork_app', t.rel, 'INSERT') as ins,
                has_table_privilege('proofwork_app', t.rel, 'UPDATE') as upd,
                has_table_privilege('proofwork_app', t.rel, 'DELETE') as del,
                has_table_privilege('proofwork_app', t.rel, 'TRUNCATE') as trunc,
                exists (select 1 from pg_policies p where p.schemaname = 'public' and p.tablename = t.tablename and 'proofwork_app' = any (p.roles)) as policy
           from (select c.oid as rel, c.relname as tablename from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') t`,
      );
      const byTable = new Map(grants.rows.map((r) => [r.t, r]));
      const records = ["access_log", "decision", "review_time"];
      const deletable = ["auth_nonce", "decision_intent", "role_grant", "x_account"];
      for (const name of tableNames) {
        expect([name, byTable.get(name)]).toEqual([
          name,
          { t: name, sel: true, ins: true, upd: !records.includes(name), del: deletable.includes(name), trunc: false, policy: true },
        ]);
      }

      // As the app: rows can be written, a record cannot be rewritten, and the schema cannot be touched.
      await client.exec("SET ROLE proofwork_app");
      await client.exec("insert into account (pubkey) values ('G_ROLE_TEST')");
      await client.exec("update account set blocked_reason = 'x' where pubkey = 'G_ROLE_TEST'");
      expect((await client.query("select pubkey from account")).rows).toEqual([{ pubkey: "G_ROLE_TEST" }]);
      for (const refused of [
        "update decision set outcome = 'PASS'",
        "delete from decision",
        "delete from access_log",
        "delete from payout",
        "truncate account",
        "drop table account",
        "alter table payout add column x text",
        "create table public.mine (id text)",
        "alter table account disable row level security",
        "create role another",
      ]) {
        await expect(client.exec(refused), refused).rejects.toThrow(/permission denied|must be owner/);
      }
      await client.exec("RESET ROLE");

      // The service key bypasses row level security, so it keeps no grant, now or on a later table.
      await client.exec("CREATE TABLE public.later_table (id text primary key)");
      const service = await client.query(
        `select t.tablename from (select c.oid as rel, c.relname as tablename from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r') t
          where (has_table_privilege('service_role', t.rel, 'SELECT')
              or has_table_privilege('service_role', t.rel, 'INSERT')
              or has_table_privilege('service_role', t.rel, 'UPDATE')
              or has_table_privilege('service_role', t.rel, 'DELETE'))`,
      );
      expect(service.rows).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("leaves anon and authenticated no privilege where they exist, and runs again as a no-op", async () => {
    const client = new PGlite();
    try {
      // What Supabase (anon, authenticated) and Neon (anonymous) set up: the API roles, granted everything the migrating role creates.
      for (const role of ["anon", "anonymous", "authenticated"]) {
        await client.exec(`CREATE ROLE ${role} NOLOGIN`);
        await client.exec(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO ${role}`);
        await client.exec(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO ${role}`);
        await client.exec(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO ${role}`);
      }
      // A table in public that another role owns, as an extension's would be: left alone, not an error.
      await client.exec("CREATE ROLE extension_owner NOLOGIN");
      await client.exec("CREATE TABLE public.extension_table (id text primary key)");
      await client.exec("ALTER TABLE public.extension_table OWNER TO extension_owner");
      await migrate(drizzle({ client, schema }), { migrationsFolder: MIGRATIONS });

      const privileged = async () =>
        (
          await client.query<{ role: string; table: string }>(
            `select r.rolname as role, t.tablename as table
               from pg_tables t cross join pg_roles r
              where t.schemaname = 'public' and r.rolname in ('anon', 'anonymous', 'authenticated')
                and (has_table_privilege(r.rolname, format('public.%I', t.tablename), 'SELECT')
                  or has_table_privilege(r.rolname, format('public.%I', t.tablename), 'INSERT')
                  or has_table_privilege(r.rolname, format('public.%I', t.tablename), 'UPDATE')
                  or has_table_privilege(r.rolname, format('public.%I', t.tablename), 'DELETE'))`,
          )
        ).rows;
      expect(await privileged()).toEqual([]);

      // A table a later migration creates is not opened to them by default either.
      await client.exec("CREATE TABLE public.later_table (id text primary key)");
      expect(await privileged()).toEqual([]);

      // Applied once more (mainnet had it by hand): no error, same state.
      await client.exec(RLS_SQL.replaceAll("--> statement-breakpoint", ""));
      expect(await privileged()).toEqual([]);
      const off = await client.query<{ relname: string }>(
        "select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity",
      );
      expect(off.rows).toEqual([{ relname: "extension_table" }]);
    } finally {
      await client.close();
    }
  });
});
