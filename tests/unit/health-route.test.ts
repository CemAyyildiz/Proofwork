import { Keypair } from "@stellar/stellar-sdk";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { jobRuns } from "@/db/schema";
import { recordJobRun } from "@/services/job-run";
import { asOwner, makeTestDb } from "./db";

/**
 * GET /api/health through the real handler: the in-process database with
 * every migration applied, and `fetch` answering for Horizon and Trustless
 * Work. Redis is not configured outside production, so it is skipped.
 */
const world = vi.hoisted(() => ({
  conn: undefined as unknown,
  horizonStatus: 200,
  twStatus: 200,
  rpcStatus: 200,
  rpcPassphrase: "Test SDF Network ; September 2015",
  /** Spendable is this minus the 1 XLM base reserve of an account with no subentries. */
  xlmBalance: "101.0000000",
  twRetryAfter: null as string | null,
  calls: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));

const SECRET = "h".repeat(40);

let conn: Db;
let close: () => Promise<void>;

type Route = { GET: (req: Request) => Promise<Response> };

/** The environment and the 30 s report caches live per module instance, so each case loads the route fresh. */
async function route(secret = SECRET, extra: Record<string, string> = {}): Promise<Route> {
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  for (const name of ["UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "KV_REST_API_URL", "KV_REST_API_TOKEN", "HEALTH_MIN_XLM", "HEALTH_MIN_XLM_ADMIN", "HEALTH_MIN_XLM_OPS", "HEALTH_MIN_XLM_LEDGER", "SOROBAN_RPC_URL", "X_CLIENT_ID", "X_CLIENT_SECRET", "X_REDIRECT_URI", "X_BEARER_TOKEN"]) {
    vi.stubEnv(name, extra[name] ?? "");
  }
  vi.stubEnv("CRON_SECRET", secret);
  return import("@/app/api/health/route");
}

const call = (r: Route, authorization?: string, ip = "203.0.113.7") =>
  r.GET(new Request("https://proofwork.test/api/health", { headers: { "x-forwarded-for": ip, ...(authorization === undefined ? {} : { authorization }) } }));

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.horizonStatus = 200;
  world.twStatus = 200;
  world.rpcStatus = 200;
  world.rpcPassphrase = "Test SDF Network ; September 2015";
  world.xlmBalance = "101.0000000";
  world.twRetryAfter = null;
  world.calls = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = String(input);
    world.calls.push(url);
    if (url.startsWith("https://horizon-testnet.stellar.org/accounts/")) {
      return world.horizonStatus === 200
        ? json(200, { subentry_count: 0, balances: [{ asset_type: "native", balance: world.xlmBalance }] })
        : json(world.horizonStatus, {});
    }
    if (url.startsWith("https://horizon-testnet.stellar.org/")) return json(world.horizonStatus, {});
    if (url.startsWith("https://dev.api.trustlesswork.com/")) {
      const res = json(world.twStatus, world.twStatus === 200 ? [] : { message: "no" });
      if (world.twRetryAfter !== null) res.headers.set("retry-after", world.twRetryAfter);
      return res;
    }
    if (url === "https://soroban-testnet.stellar.org") return json(world.rpcStatus, { result: { status: "healthy", passphrase: world.rpcPassphrase } });
    throw new Error(`unexpected fetch ${url}`);
  });
  // Migration 0022 seeds the row; a sweep five minutes ago.
  await conn.update(jobRuns).set({ finishedAt: new Date(Date.now() - 5 * 60_000) });
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await close();
});

interface Report {
  ok: boolean;
  components: Array<{ name: string; status: string; detail: string }>;
}

describe("GET /api/health", () => {
  it("answers the public { ok } alone from the database and schema, calling no provider", async () => {
    const res = await call(await route());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(text).not.toMatch(/XLM|horizon|0022|G[A-Z2-7]{3}/);
    expect(world.calls).toEqual([]);
  });

  it("answers every component to the bearer secret", async () => {
    const res = await call(await route(), `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Report;
    expect(body.ok).toBe(true);
    expect(Object.fromEntries(body.components.map((c) => [c.name, c.status]))).toEqual({
      database: "ok",
      schema: "ok",
      redis: "skipped",
      horizon: "ok",
      "soroban-rpc": "ok",
      "trustless-work": "ok",
      "balance:platform-admin": "ok",
      "balance:platform-ops": "ok",
      "balance:decision-ledger": "ok",
      "post-sweep": "ok",
      "escrow-guard": "ok",
      // No X credentials in this environment.
      x: "skipped",
    });
    // Public keys only, shortened; no secret seed anywhere.
    expect(JSON.stringify(body)).not.toMatch(/S[A-Z2-7]{55}/);
  });

  it("counts the sweep from the row migration 0022 seeds", async () => {
    await conn.update(jobRuns).set({ finishedAt: new Date() });
    const body = (await (await call(await route(), `Bearer ${SECRET}`)).json()) as Report;
    expect(body.components.find((c) => c.name === "post-sweep")).toEqual({ name: "post-sweep", status: "ok", detail: "last finished 0 min ago" });
  });

  it.each<[string, string | undefined]>([
    ["a wrong secret", `Bearer ${"x".repeat(40)}`],
    ["another scheme", `Basic ${SECRET}`],
    ["the secret alone", SECRET],
  ])("answers 401 to %s, with nothing about the components", async (_label, authorization) => {
    const res = await call(await route(), authorization);
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toMatch(/components|balance/);
  });

  it("answers 401 to any bearer when the deployment has no secret, and still answers the public check", async () => {
    const r = await route("");
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(401);
    const res = await call(r);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  const fullOnly: Array<[string, () => Promise<void>, string]> = [
    ["Horizon answers 503", async () => void (world.horizonStatus = 503), "horizon"],
    ["the Soroban RPC answers 503", async () => void (world.rpcStatus = 503), "soroban-rpc"],
    ["the Soroban RPC serves mainnet", async () => void (world.rpcPassphrase = "Public Global Stellar Network ; September 2015"), "soroban-rpc"],
    ["a transaction built by Trustless Work was refused an hour ago", async () => recordJobRun(conn, "escrow-refused", new Date(Date.now() - 3_600_000), { op: "fund", check: "amount" }), "escrow-guard"],
    ["Trustless Work refuses the key", async () => void (world.twStatus = 401), "trustless-work"],
    ["a server account is under 10 XLM", async () => void (world.xlmBalance = "10.5000000"), "balance:platform-admin"],
    ["the sweep finished nine hours ago", async () => void (await conn.update(jobRuns).set({ finishedAt: new Date(Date.now() - 9 * 3_600_000) })), "post-sweep"],
    ["the sweep never finished", async () => asOwner(conn, async () => void (await conn.delete(jobRuns))), "post-sweep"],
  ];

  it.each(fullOnly)("answers 503 to the bearer when %s; the public check stays 200", async (_label, breakIt, name) => {
    await breakIt();
    const r = await route();
    const pub = await call(r);
    expect(pub.status).toBe(200);
    expect(await pub.json()).toEqual({ ok: true });
    const full = await call(r, `Bearer ${SECRET}`);
    expect(full.status).toBe(503);
    const body = (await full.json()) as Report;
    expect(body.ok).toBe(false);
    expect(body.components.find((c) => c.name === name)?.status).toBe("down");
  });

  const both: Array<[string, () => Promise<void>, string]> = [
    [
      "the database misses the newest migration",
      async () => asOwner(conn, async () => void (await conn.execute(sql`delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)`))),
      "schema",
    ],
    [
      "the database is unreachable",
      async () =>
        void (world.conn = {
          transaction: () => Promise.reject(new Error("connection refused")),
          select: () => {
            throw new Error("connection refused");
          },
        }),
      "database",
    ],
  ];

  it.each(both)("answers 503 to everyone when %s", async (_label, breakIt, name) => {
    await breakIt();
    const r = await route();
    const pub = await call(r);
    expect(pub.status).toBe(503);
    expect(await pub.json()).toEqual({ ok: false });
    const full = await call(r, `Bearer ${SECRET}`);
    expect(full.status).toBe(503);
    const body = (await full.json()) as Report;
    expect(body.components.find((c) => c.name === name)?.status).toBe("down");
  });

  it("is ok when the database is a migration ahead of the build", async () => {
    await asOwner(conn, async () => void (await conn.execute(sql`insert into drizzle.__drizzle_migrations (hash, created_at) values ('next', 9999999999999)`)));
    const r = await route();
    expect((await call(r)).status).toBe(200);
    const body = (await (await call(r, `Bearer ${SECRET}`)).json()) as Report;
    expect(body.components.find((c) => c.name === "schema")).toEqual({ name: "schema", status: "ok", detail: "database ahead of build" });
  });

  it("answers a rate-limited Trustless Work as up at once, without waiting out Retry-After", async () => {
    world.twStatus = 429;
    world.twRetryAfter = "60";
    const started = Date.now();
    const res = await call(await route(), `Bearer ${SECRET}`);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Report;
    expect(body.components.find((c) => c.name === "trustless-work")).toEqual({ name: "trustless-work", status: "ok", detail: "rate limited" });
    expect(world.calls.filter((u) => u.startsWith("https://dev.api.trustlesswork.com/"))).toHaveLength(1);
  });

  it("takes the balance thresholds from HEALTH_MIN_XLM and the per-account values", async () => {
    // Every account has 100 XLM spendable.
    const statuses = async (extra: Record<string, string>) => {
      const body = (await (await call(await route(SECRET, extra), `Bearer ${SECRET}`)).json()) as Report;
      return body.components.filter((c) => c.name.startsWith("balance:")).map((c) => c.status);
    };
    expect(await statuses({ HEALTH_MIN_XLM: "500" })).toEqual(["down", "down", "down"]);
    expect(await statuses({ HEALTH_MIN_XLM: "500", HEALTH_MIN_XLM_ADMIN: "50", HEALTH_MIN_XLM_LEDGER: "100" })).toEqual(["ok", "down", "ok"]);
    expect(await statuses({ HEALTH_MIN_XLM_OPS: "101" })).toEqual(["ok", "down", "ok"]);
  });

  it("reuses one round of probes per scope for 30 seconds", async () => {
    const r = await route();
    await call(r);
    await call(r, `Bearer ${SECRET}`);
    await call(r);
    await call(r, `Bearer ${SECRET}`);
    expect(world.calls.filter((u) => u === "https://horizon-testnet.stellar.org/")).toHaveLength(1);
    expect(world.calls.filter((u) => u.startsWith("https://dev.api.trustlesswork.com/"))).toHaveLength(1);
  });

  it("reads what X last answered from its row, where the deployment has X credentials", async () => {
    const x = { X_CLIENT_ID: "id", X_CLIENT_SECRET: "sec", X_REDIRECT_URI: "https://proofwork.test/api/x/callback", X_BEARER_TOKEN: "tok" };
    const seen = async () => ((await (await call(await route(SECRET, x), `Bearer ${SECRET}`)).json()) as Report).components.find((c) => c.name === "x");
    expect(await seen()).toMatchObject({ status: "ok", detail: "no look-up recorded yet" });
    await recordJobRun(conn, "x-lookup", new Date(), { failedAt: new Date().toISOString(), failure: "status 401" });
    expect(await seen()).toMatchObject({ status: "down", detail: "X refused the last look-up 0 min ago (status 401)" });
    expect(world.calls.some((u) => u.includes("api.x.com"))).toBe(false);
  });

  it("answers the public check without the limiter, cached or not, and limits the bearer per address", async () => {
    const r = await route();
    const { limiters } = await import("@/lib/ratelimit");
    const asked = vi.spyOn(limiters.authIp, "limit");
    expect((await call(r)).status).toBe(200);
    expect((await call(r)).status).toBe(200);
    expect(asked).not.toHaveBeenCalled();
    for (let i = 0; i < 60; i++) expect((await call(r, `Bearer ${SECRET}`)).status).toBe(200);
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(429);
    expect((await call(r)).status).toBe(200);
    expect((await call(r, `Bearer ${SECRET}`, "198.51.100.9")).status).toBe(200);
  });
});
