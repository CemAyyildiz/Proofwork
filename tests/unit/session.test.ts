import { createHmac } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

/** The session token names its network, and the production cookie is bound to the exact host. */
const SECRET = "s".repeat(43);
const PK = Keypair.random().publicKey();

async function sessionFor(network: "testnet" | "mainnet", nodeEnv = "test") {
  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", SECRET);
  vi.stubEnv("STELLAR_NETWORK", network);
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  vi.stubEnv("NODE_ENV", nodeEnv);
  if (network === "mainnet") vi.stubEnv("DEFAULT_DISPUTE_RESOLVER_PUBKEY", Keypair.random().publicKey());
  return import("@/lib/session");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.doUnmock("next/headers");
});

describe("session token", () => {
  it("is read back on the network that issued it", async () => {
    const { encodeSession, decodeSession } = await sessionFor("testnet");
    expect(decodeSession(encodeSession(PK))).toMatchObject({ pk: PK, net: "testnet" });
  });

  it("a testnet token is not a mainnet session, even under the same secret", async () => {
    const testnet = await sessionFor("testnet");
    const token = testnet.encodeSession(PK);
    const mainnet = await sessionFor("mainnet");
    expect(mainnet.decodeSession(token)).toBeNull();
    expect(mainnet.decodeSession(mainnet.encodeSession(PK))).toMatchObject({ pk: PK, net: "mainnet" });
  });

  it("a correctly signed token that names no network is refused", async () => {
    const { decodeSession } = await sessionFor("testnet");
    const now = Math.floor(Date.now() / 1000);
    const body = Buffer.from(JSON.stringify({ pk: PK, iat: now, exp: now + 3600 })).toString("base64url");
    const token = `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
    expect(decodeSession(token)).toBeNull();
  });
});

describe("session cookie name", () => {
  const cookieNameIn = async (nodeEnv: string): Promise<{ name: string; options: Record<string, unknown> }> => {
    const sets: Array<{ name: string; options: Record<string, unknown> }> = [];
    const session = await sessionFor("testnet", nodeEnv);
    vi.doMock("next/headers", () => ({
      cookies: async () => ({ set: (name: string, _value: string, options: Record<string, unknown>) => void sets.push({ name, options }) }),
    }));
    const fresh = await sessionFor("testnet", nodeEnv);
    void session;
    await fresh.setSessionCookie(PK);
    const set = sets[0];
    if (!set) throw new Error("no cookie was set");
    return set;
  };

  it("carries the __Host- prefix in production, with the attributes the prefix requires", async () => {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example");
    const set = await cookieNameIn("production");
    expect(set.name).toBe("__Host-pw_session");
    expect(set.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    expect(set.options).not.toHaveProperty("domain");
  });

  it("keeps the plain name outside production, where there is no HTTPS", async () => {
    expect((await cookieNameIn("development")).name).toBe("pw_session");
  });
});
