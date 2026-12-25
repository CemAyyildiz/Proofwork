import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The production branch of the rate limiter: Upstash is required, and the
 * key prefix carries the network so testnet and mainnet, which share one
 * Redis, never share a count. The Upstash clients are swapped for recorders.
 */
const made = vi.hoisted(() => ({ limiters: [] as Array<{ prefix: unknown }>, redis: [] as Array<{ url: unknown }>, asked: [] as unknown[][], answer: { success: true } as { success: boolean; reason?: string }, error: null as Error | null }));

vi.mock("@upstash/redis", () => ({
  Redis: class {
    constructor(opts: { url: unknown }) {
      made.redis.push(opts);
    }
  },
}));
vi.mock("@upstash/ratelimit", () => ({
  Ratelimit: Object.assign(
    class {
      constructor(opts: { prefix: unknown }) {
        made.limiters.push(opts);
      }
      async limit(...args: unknown[]) {
        made.asked.push(args);
        if (made.error) throw made.error;
        return made.answer;
      }
    },
    { slidingWindow: () => "window" },
  ),
}));

async function limitersFor(over: Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  made.limiters = [];
  made.redis = [];
  made.asked = [];
  made.answer = { success: true };
  made.error = null;
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
  vi.stubEnv("KV_REST_API_URL", "");
  vi.stubEnv("KV_REST_API_TOKEN", "");
  for (const [k, v] of Object.entries(over)) vi.stubEnv(k, v);
  return (await import("@/lib/ratelimit")).limiters;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("rate limiter in production", () => {
  it("logs why the backend failed without the command, which holds the IP address and the wallet", async () => {
    const limiters = await limitersFor({ STELLAR_NETWORK: "testnet", NEXT_PUBLIC_STELLAR_NETWORK: "testnet", UPSTASH_REDIS_REST_URL: "https://r.example", UPSTASH_REDIS_REST_TOKEN: "t" });
    const { enforce } = await import("@/lib/ratelimit");
    const { log } = await import("@/lib/logger");
    const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
    made.error = new Error('ERR max daily request limit exceeded, command was: ["evalsha","x","2","pw:testnet:verify:203.0.113.9:GABC"]');
    await expect(enforce(limiters.auth, "verify:203.0.113.9:GABC")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(error).toHaveBeenCalledWith("ratelimit unavailable", { limiter: "auth", err: "ERR max daily request limit exceeded" });
    error.mockRestore();
  });

  it("counts a request by what it asks for", async () => {
    const limiters = await limitersFor({ STELLAR_NETWORK: "testnet", NEXT_PUBLIC_STELLAR_NETWORK: "testnet", UPSTASH_REDIS_REST_URL: "https://r.example", UPSTASH_REDIS_REST_TOKEN: "t" });
    const { enforce } = await import("@/lib/ratelimit");
    await enforce(limiters.payout, "payout:G");
    await enforce(limiters.payoutPosts, "payout-posts:G", undefined, 10);
    expect(made.asked).toEqual([
      ["payout:G", { rate: 1 }],
      ["payout-posts:G", { rate: 10 }],
    ]);
  });

  it("refuses to run without Upstash instead of counting in memory", async () => {
    const limiters = await limitersFor({ STELLAR_NETWORK: "testnet", NEXT_PUBLIC_STELLAR_NETWORK: "testnet" });
    expect(() => limiters.auth).toThrow(/Upstash rate limiting is required in production/);
    expect(made.limiters).toEqual([]);
  });

  it.each([
    ["testnet", {}],
    ["mainnet", { DEFAULT_DISPUTE_RESOLVER_PUBKEY: Keypair.random().publicKey() }],
  ] as const)("uses Upstash with a prefix naming the network: %s", async (network, extra) => {
    const limiters = await limitersFor({
      STELLAR_NETWORK: network,
      NEXT_PUBLIC_STELLAR_NETWORK: network,
      UPSTASH_REDIS_REST_URL: "https://redis.example",
      UPSTASH_REDIS_REST_TOKEN: "t",
      ...extra,
    });
    await expect(limiters.submit.limit("k")).resolves.toEqual({ success: true });
    expect(made.redis).toEqual([expect.objectContaining({ url: "https://redis.example" })]);
    expect(made.limiters).toEqual([expect.objectContaining({ prefix: `pw:${network}` })]);
  });

  it("takes the Vercel KV pair when the Upstash pair is unset", async () => {
    const limiters = await limitersFor({ STELLAR_NETWORK: "testnet", NEXT_PUBLIC_STELLAR_NETWORK: "testnet", KV_REST_API_URL: "https://kv.example", KV_REST_API_TOKEN: "t" });
    void limiters.auth;
    expect(made.redis).toEqual([expect.objectContaining({ url: "https://kv.example" })]);
    expect(made.limiters).toEqual([expect.objectContaining({ prefix: "pw:testnet" })]);
  });

  it("a Redis that did not answer in time is a failed backend, not a pass", async () => {
    const limiters = await limitersFor({ STELLAR_NETWORK: "testnet", NEXT_PUBLIC_STELLAR_NETWORK: "testnet", UPSTASH_REDIS_REST_URL: "https://redis.example", UPSTASH_REDIS_REST_TOKEN: "t" });
    const { enforce } = await import("@/lib/ratelimit");
    // What @upstash/ratelimit resolves with after its own 5 s timeout: the request was never counted.
    made.answer = { success: true, reason: "timeout" };
    await expect(enforce(limiters.submit, "k")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    made.answer = { success: false };
    await expect(enforce(limiters.submit, "k")).rejects.toMatchObject({ code: "RATE_LIMITED" });
    made.answer = { success: true };
    await expect(enforce(limiters.submit, "k")).resolves.toBeUndefined();
  });
});
