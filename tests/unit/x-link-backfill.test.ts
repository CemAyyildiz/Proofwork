import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const MIGRATIONS = fileURLToPath(new URL("../../src/db/migrations", import.meta.url));

interface Entry {
  idx: number;
  tag: string;
}

const journal = (JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as { entries: Entry[] }).entries;
/** The migration that adds `x_account_link` and `submission.x_user_id`, by its position in the journal. */
const LINK_MIGRATION = 17;

/** Runs one migration file the way drizzle does: statement by statement. */
async function apply(client: PGlite, entry: Entry): Promise<void> {
  for (const statement of readFileSync(`${MIGRATIONS}/${entry.tag}.sql`, "utf8").split("--> statement-breakpoint")) {
    await client.exec(statement);
  }
}

const linkMigration = (): Entry => {
  const entry = journal.find((e) => e.idx === LINK_MIGRATION);
  if (!entry) throw new Error("migration 0017 is not in the journal");
  return entry;
};

let client: PGlite;

/** A database as it was before the link history: every earlier migration, two bound wallets, one unbound. */
beforeEach(async () => {
  client = new PGlite();
  for (const entry of journal.filter((e) => e.idx < LINK_MIGRATION)) await apply(client, entry);
  await client.exec(`
    INSERT INTO "campaign" ("id", "slug", "title", "brief", "reward_amount", "budget", "deadline_at", "funder_pubkey", "dispute_resolver_pubkey")
    VALUES ('cmp_1', 'camp-1', 'Campaign', 'A brief.', '5', '100', now(), 'G_FUNDER', 'G_DR'),
           ('cmp_2', 'camp-2', 'Campaign', 'A brief.', '5', '100', now(), 'G_FUNDER', 'G_DR');
    INSERT INTO "x_account" ("pubkey", "x_user_id", "connected_at")
    VALUES ('G_A', '111', '2026-10-13T12:00:00Z'), ('G_B', '222', '2026-11-01T08:30:00Z');
    INSERT INTO "submission" ("id", "short_id", "campaign_id", "contributor_pubkey", "work_url", "post_id", "status", "withdrawn_at", "created_at")
    VALUES ('sub_1', 's1', 'cmp_1', 'G_A', 'https://x.com/a/status/1', '1', 'paid', NULL, '2026-10-14T00:00:00Z'),
           ('sub_2', 's2', 'cmp_2', 'G_A', 'https://x.com/a/status/2', '2', 'pending', NULL, '2026-10-15T00:00:00Z'),
           ('sub_3', 's3', 'cmp_1', 'G_A', 'https://x.com/a/status/3', '3', 'pending', '2026-10-20T00:00:00Z', '2026-10-16T00:00:00Z'),
           ('sub_4', 's4', 'cmp_1', 'G_B', 'https://x.com/b/status/4', '4', 'decided', NULL, '2026-11-02T00:00:00Z'),
           ('sub_5', 's5', 'cmp_1', 'G_OLD', 'https://x.com/c/status/5', '5', 'rejected', NULL, '2026-10-01T00:00:00Z'),
           ('sub_6', 's6', 'cmp_2', 'G_B', 'https://x.com/b/status/6', '6', 'paid', NULL, '2026-10-20T00:00:00Z');
  `);
});

afterEach(async () => {
  await client.close();
});

const rows = async <T>(sql: string): Promise<T[]> => (await client.query<T>(sql)).rows;

describe("migration 0017 backfill", () => {
  it("opens one history row per binding at its connected time, and sets each bound wallet's submissions to its X account", async () => {
    await apply(client, linkMigration());

    const links = await rows<{ pubkey: string; x_user_id: string; linked_at: Date; unlinked_at: Date | null }>(
      `SELECT "pubkey", "x_user_id", "linked_at", "unlinked_at" FROM "x_account_link" ORDER BY "pubkey"`,
    );
    expect(links).toEqual([
      { pubkey: "G_A", x_user_id: "111", linked_at: new Date("2026-10-13T12:00:00Z"), unlinked_at: null },
      { pubkey: "G_B", x_user_id: "222", linked_at: new Date("2026-11-01T08:30:00Z"), unlinked_at: null },
    ]);

    const subs = await rows<{ id: string; x_user_id: string | null }>(`SELECT "id", "x_user_id" FROM "submission" ORDER BY "id"`);
    expect(subs).toEqual([
      { id: "sub_1", x_user_id: "111" },
      { id: "sub_2", x_user_id: "111" },
      // Withdrawn rows are backfilled too; the unique index leaves them out.
      { id: "sub_3", x_user_id: "111" },
      { id: "sub_4", x_user_id: "222" },
      // A wallet with no binding keeps null: it never had an X account to be checked against.
      { id: "sub_5", x_user_id: null },
      // Stored before its wallet connected X: no X account was checked, so it stays null.
      { id: "sub_6", x_user_id: null },
    ]);
  });

  it("is safe to run twice, also after the app has written history", async () => {
    await apply(client, linkMigration());
    // A wallet that connected after the migration: the app's own history row, under an id the backfill would not derive.
    await client.exec(`
      INSERT INTO "x_account" ("pubkey", "x_user_id", "connected_at") VALUES ('G_C', '333', now());
      INSERT INTO "x_account_link" ("id", "pubkey", "x_user_id", "linked_at") VALUES ('xln_app', 'G_C', '333', now());
    `);
    for (const statement of readFileSync(`${MIGRATIONS}/${linkMigration().tag}.sql`, "utf8").split("--> statement-breakpoint")) {
      if (/^\s*(--[^\n]*\n\s*)*(INSERT|UPDATE)/.test(statement)) await client.exec(statement);
    }
    expect(await rows(`SELECT "pubkey" FROM "x_account_link" ORDER BY "pubkey"`)).toEqual([{ pubkey: "G_A" }, { pubkey: "G_B" }, { pubkey: "G_C" }]);
  });

  it("allows one open history row per X account and per wallet", async () => {
    await apply(client, linkMigration());
    await expect(client.exec(`INSERT INTO "x_account_link" ("id", "pubkey", "x_user_id") VALUES ('xln_2', 'G_Z', '111')`)).rejects.toThrow();
    await expect(client.exec(`INSERT INTO "x_account_link" ("id", "pubkey", "x_user_id") VALUES ('xln_3', 'G_A', '999')`)).rejects.toThrow();
    // Closed rows are history: any number of them.
    await client.exec(`
      INSERT INTO "x_account_link" ("id", "pubkey", "x_user_id", "unlinked_at") VALUES ('xln_4', 'G_Z', '111', now()), ('xln_5', 'G_Y', '111', now());
    `);
  });
});
