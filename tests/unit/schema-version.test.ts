import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import journal from "@/db/migrations/meta/_journal.json";
import { migrationGate, schemaVersion, type GateInput } from "@/domain/schema-version";
import { appliedMigration } from "@/services/health";
import { asOwner, makeTestDb } from "./db";

const JOURNAL = [
  { when: 1000, tag: "0021_post_hidden" },
  { when: 2000, tag: "0022_job_run" },
];

describe("schemaVersion", () => {
  it.each<[string, number | null, string, string]>([
    ["at the last journal entry", 2000, "current", "at 0022_job_run"],
    ["with a newer migration than this build", 3000, "ahead", "database ahead of build"],
    ["one migration behind", 1000, "behind", "database has 0021_post_hidden, this build expects 0022_job_run"],
    ["at a migration this build does not know", 1500, "behind", "database has a migration this build does not know, this build expects 0022_job_run"],
    ["with no migration at all", null, "behind", "database has no migration, this build expects 0022_job_run"],
  ])("a database %s", (_name, applied, state, detail) => {
    expect(schemaVersion(applied, JOURNAL)).toEqual({ state, detail });
  });

  it("refuses an empty journal rather than calling any database current", () => {
    expect(() => schemaVersion(null, [])).toThrow("migration journal is empty");
  });
});

describe("the check before a production build", () => {
  const gate = (over: Partial<GateInput>) => migrationGate({ vercelEnv: "production", applied: async () => 2000, journal: JOURNAL, timeoutMs: 50, ...over });

  it("stops the build when the database is behind, and says what to run", async () => {
    const r = await gate({ applied: async () => 1000 });
    expect(r.exitCode).toBe(1);
    expect(r.line).toMatch(/database has 0021_post_hidden, this build expects 0022_job_run.*pnpm db:migrate.*live deployment was not changed/);
  });

  it("stops the build on a database no migration ever ran on", async () => {
    const e = new Error("Failed query", { cause: Object.assign(new Error('relation "drizzle.__drizzle_migrations" does not exist'), { code: "42P01" }) });
    expect((await gate({ applied: () => Promise.reject(e) })).exitCode).toBe(1);
    expect((await gate({ applied: async () => null })).exitCode).toBe(1);
  });

  it("lets a current database and one that is ahead through", async () => {
    expect(await gate({})).toEqual({ exitCode: 0, line: "migration check: at 0022_job_run" });
    expect((await gate({ applied: async () => 3000 })).exitCode).toBe(0);
  });

  it("warns and lets the build through when the database refuses or does not answer in time", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED postgres://app:hunter2@db.example:5432/proofwork"), { code: "ECONNREFUSED" });
    const r = await gate({ applied: () => Promise.reject(refused) });
    expect(r.exitCode).toBe(0);
    expect(r.line).toMatch(/WARNING.*ECONNREFUSED/);
    // Nothing of the connection string: a build log is read by more people than the environment is.
    expect(r.line).not.toMatch(/hunter2|db\.example|postgres:/);
    const late = await gate({ applied: () => new Promise(() => undefined) });
    expect(late).toMatchObject({ exitCode: 0, line: expect.stringMatching(/WARNING.*TIMEOUT/) });
  });

  it("asks nothing outside a production build", async () => {
    for (const vercelEnv of [undefined, "preview", "development"]) {
      const applied = vi.fn(async () => 1000);
      expect(await gate({ vercelEnv, applied })).toEqual({ exitCode: 0, line: null });
      expect(applied).not.toHaveBeenCalled();
    }
  });

  it("reads drizzle's table as the restricted role the app runs as", async () => {
    const { db, close } = await makeTestDb();
    const run = () => gate({ journal: journal.entries, timeoutMs: 5_000, applied: () => appliedMigration(db) });
    expect((await run()).exitCode).toBe(0);
    await asOwner(db, async () => void (await db.execute(sql`delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)`)));
    expect((await run()).exitCode).toBe(1);
    await close();
  });
});

describe("the production build", () => {
  it("runs the check right before next build", async () => {
    const { default: pkg } = await import("../../package.json");
    expect(pkg.scripts.build).toMatch(/(^|&& )tsx scripts\/migration-gate\.ts && next build$/);
  });
});
