import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts } from "@/db/schema";
import { FakeX } from "@/x/fake";
import { makeTestDb } from "./db";

/**
 * A block follows the X account: one a blocked wallet held, now or before,
 * cannot be connected to another wallet. The person who tries reads the text
 * for "taken". It must not claim a connection that does not exist, and must
 * not send them to a wallet that is not allowed to disconnect.
 */
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});

const { bindXAccount, finishConnect, startConnect, unbindXAccount, xAccountFor } = await import("@/services/x-account");
const { xNotice } = await import("@/components/contributor-state");

const OLD = Keypair.random().publicKey();
const NEW = Keypair.random().publicKey();
const X_USER = "111";

let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
});
afterEach(async () => {
  await close();
});

const block = (pubkey: string) => conn.insert(accounts).values({ pubkey, blockedAt: new Date(), blockedReason: "wallet stolen", blockedBy: "G_OPS" });

/** The new wallet signs in with the same X account, and what its page then says. */
async function connectNew(): Promise<{ outcome: string; text: string }> {
  const x = new FakeX();
  x.approveAs(X_USER);
  const started = startConnect({ pubkey: NEW, slug: "camp-1", x });
  if (started.to !== "x") throw new Error("expected a redirect to X");
  const state = new URL(started.url).searchParams.get("state") ?? "";
  const { outcome } = await finishConnect({ pubkey: NEW, flowToken: started.flowToken, query: { state, code: "code" }, x, conn });
  return { outcome, text: xNotice(outcome, { signedIn: true, connected: (await xAccountFor(NEW, conn)) !== null })?.text ?? "" };
}

describe("an X account a blocked wallet held", () => {
  it("control: while the other wallet is not blocked the advice is right, and following it works", async () => {
    await bindXAccount(OLD, X_USER, conn);
    const refused = await connectNew();
    expect(refused.outcome).not.toBe("connected");
    expect(refused.text).toMatch(/disconnect it/i);
    await unbindXAccount({ pubkey: OLD }, conn);
    expect((await connectNew()).outcome).toBe("connected");
  });

  it("is not called connected to another wallet when it is connected to none", async () => {
    await bindXAccount(OLD, X_USER, conn);
    await unbindXAccount({ pubkey: OLD }, conn);
    await block(OLD);
    const refused = await connectNew();
    // The refusal is right; what it says is not.
    expect(refused.outcome).not.toBe("connected");
    expect(await xAccountFor(OLD, conn)).toBeNull();
    expect.soft(refused.text).not.toBe("");
    expect.soft(refused.text).not.toContain("This X account is connected to another wallet.");
    expect.soft(refused.text).toMatch(/@proofworkapp|operator/i);
  });

  it("names somebody to ask when the other wallet may not disconnect it", async () => {
    await bindXAccount(OLD, X_USER, conn);
    await block(OLD);
    await expect(unbindXAccount({ pubkey: OLD }, conn)).rejects.toMatchObject({ message: "this wallet is blocked" });
    const refused = await connectNew();
    expect(refused.outcome).not.toBe("connected");
    expect(refused.text).toMatch(/@proofworkapp|operator/i);
  });
});
