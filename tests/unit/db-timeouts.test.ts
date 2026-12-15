import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Db } from "@/db/client";
import { makeTestDb } from "./db";

let conn: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db: conn, close } = await makeTestDb());
});

afterAll(async () => {
  await close();
});

describe("migration 0023: connection bounds on the app's role", () => {
  it("gives the role a 30 s statement timeout and a 5 min idle-in-transaction timeout", async () => {
    const rows = (await conn.execute(
      sql`select unnest(setconfig) as setting from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = current_user`,
    )) as unknown as { rows: Array<{ setting: string }> };
    const settings = rows.rows.map((r) => r.setting);
    expect(settings).toContain("statement_timeout=30s");
    expect(settings).toContain("idle_in_transaction_session_timeout=5min");
  });
});
