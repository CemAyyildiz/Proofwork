import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * "Only the script changes `ops`: an operator's wallet in the wrong hands must
 * not be able to make another operator or remove one" (services/access.ts).
 * A block takes every operator action from a wallet and ends its sessions, so
 * it must not be a way around that rule.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown, jar: new Map<string, string>() }));

vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }),
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const { blockState, blockWallet, unblockWallet } = await import("@/services/moderation");
const { changeRole, revokeFunder } = await import("@/services/access");
const { isRevoked } = await import("@/services/auth");
const { encodeSession } = await import("@/lib/session");
const blockRoute = await import("@/app/api/admin/block/route");

const REASON = "locked out by a stolen operator wallet";
let conn: Db;
let close: () => Promise<void>;
let STOLEN: string;
let OWNER: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  STOLEN = Keypair.random().publicKey();
  OWNER = Keypair.random().publicKey();
  for (const pubkey of [STOLEN, OWNER]) await changeRole({ pubkey, role: "ops", action: "grant" }, { via: "script" }, conn);
});
afterEach(async () => {
  await close();
});

const blockedRow = async (pubkey: string) => (await conn.select().from(accounts).where(eq(accounts.pubkey, pubkey)))[0]?.blockedAt ?? null;

describe("an operator's wallet in the wrong hands", () => {
  it("control: it cannot take the ops role from another operator", async () => {
    await expect(changeRole({ pubkey: OWNER, role: "ops", action: "revoke" }, { via: "admin", pubkey: STOLEN }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("control: once the script took the role away, the wallet can be blocked like any other", async () => {
    await changeRole({ pubkey: STOLEN, role: "ops", action: "revoke" }, { via: "script" }, conn);
    await blockWallet({ pubkey: STOLEN, reason: REASON }, { pubkey: OWNER }, conn);
    expect(await blockedRow(STOLEN)).toBeInstanceOf(Date);
  });

  it("cannot stop another operator with a block either", async () => {
    const signedInBefore = new Date(Date.now() - 1_000);
    const blocked = await blockWallet({ pubkey: OWNER, reason: REASON }, { pubkey: STOLEN }, conn).then(
      () => "blocked",
      () => "refused",
    );
    expect.soft(blocked).toBe("refused");
    expect.soft(await blockState(OWNER, conn)).toBeNull();
    // The owner is still signed in, can lift a block, and can take a role from a funder.
    expect.soft(await isRevoked(OWNER, signedInBefore, conn)).toBe(false);
    expect.soft(await unblockWallet({ pubkey: OWNER }, { pubkey: OWNER }, conn).catch((e: Error) => e.message)).toBe("this wallet is not blocked");
    expect.soft(await revokeFunder(Keypair.random().publicKey(), { pubkey: OWNER }, conn).catch((e: Error) => e.message)).toEqual({ changed: false });
  });

  it("the route refuses it too", async () => {
    world.jar.set("pw_session", encodeSession(STOLEN));
    const res = await blockRoute.POST(
      new Request("https://proofwork.test/api/admin/block", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://proofwork.test" },
        body: JSON.stringify({ pubkey: OWNER, reason: REASON }),
      }),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});
