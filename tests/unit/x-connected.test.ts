import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, profiles, xAccounts } from "@/db/schema";
import { parseCsv } from "@/lib/csv";
import { changeRole } from "@/services/access";
import { xConnected, xConnectedCsv, xProfileUrl } from "@/services/x-connected";
import { makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

/** The operator's list of wallets with a connected X account. */
let conn: Db;
let close: () => Promise<void>;
const OPS = Keypair.random().publicKey();
const A = Keypair.random().publicKey();
const B = Keypair.random().publicKey();
const at = (min: number) => new Date(Date.UTC(2026, 11, 20, 10, min));

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  await changeRole({ pubkey: OPS, role: "ops", action: "grant" }, { via: "script" }, conn);
});

afterEach(async () => {
  await close();
});

describe("xConnected", () => {
  it("is for the operator only", async () => {
    await expect(xConnected({ pubkey: A }, conn)).rejects.toMatchObject({ code: "FORBIDDEN", message: "requires ops role" });
  });

  it("lists every connected wallet, newest first, with its name, Telegram and block", async () => {
    await conn.insert(accounts).values([{ pubkey: A }, { pubkey: B, blockedAt: at(5), blockedReason: "spam", blockedBy: OPS }]);
    await conn.insert(profiles).values({ pubkey: A, displayName: "Ada", telegram: "ada_tg" });
    await conn.insert(xAccounts).values([
      { pubkey: A, xUserId: "111", connectedAt: at(1) },
      { pubkey: B, xUserId: "222", connectedAt: at(2) },
    ]);

    const { rows, total, cut } = await xConnected({ pubkey: OPS }, conn);
    expect({ total, cut }).toEqual({ total: 2, cut: false });
    expect(rows).toEqual([
      { pubkey: B, xUserId: "222", connectedAt: at(2), displayName: null, telegram: null, blocked: true },
      { pubkey: A, xUserId: "111", connectedAt: at(1), displayName: "Ada", telegram: "ada_tg", blocked: false },
    ]);
  });

  it("stops at the limit and says so, with the full count", async () => {
    await conn.insert(xAccounts).values([1, 2, 3].map((n) => ({ pubkey: Keypair.random().publicKey(), xUserId: `${n}`, connectedAt: at(n) })));
    const { rows, total, cut } = await xConnected({ pubkey: OPS }, conn, 2);
    expect(rows.map((r) => r.xUserId)).toEqual(["3", "2"]);
    expect({ total, cut }).toEqual({ total: 3, cut: true });
  });

  it("is empty before anyone connects", async () => {
    expect(await xConnected({ pubkey: OPS }, conn)).toEqual({ rows: [], total: 0, cut: false });
  });
});

describe("xConnectedCsv", () => {
  it("has one row per wallet with a profile link built from the numeric ID", () => {
    const csv = xConnectedCsv([{ pubkey: A, xUserId: "111", connectedAt: at(1), displayName: "=Ada, the first", telegram: null, blocked: false }]);
    const { header, rows } = parseCsv(csv);
    expect(header).toEqual(["x_profile", "x_user_id", "wallet", "display_name", "telegram", "connected_at", "blocked"]);
    expect(rows).toEqual([
      // A name that starts like a formula is neutralised for spreadsheets.
      { x_profile: "https://x.com/i/user/111", x_user_id: "111", wallet: A, display_name: "'=Ada, the first", telegram: "", connected_at: "2026-12-20T10:01:00.000Z", blocked: "false" },
    ]);
    expect(xProfileUrl("111")).toBe("https://x.com/i/user/111");
  });
});
