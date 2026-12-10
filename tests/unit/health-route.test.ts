import { Keypair } from "@stellar/stellar-sdk";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { jobRuns } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * GET /api/health through the real handler: the in-process database with
 * every migration applied, and `fetch` answering for Horizon and Trustless
 * Work. Redis is not configured outside production, so it is skipped.
 */
const world = vi.hoisted(() => ({
  conn: undefined as unknown,
  horizonStatus: 200,
  twStatus: 200,
  /** Spendable is this minus the 1 XLM base reserve of an account with no subentries. */
  xlmBalance: "101.0000000",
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

/** The environment and the 30 s report cache live per module instance, so each case loads the route fresh. */
async function route(secret: string | undefined = SECRET, minXlm = ""): Promise<Route> {
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
  vi.stubEnv("KV_REST_API_URL", "");
  vi.stubEnv("KV_REST_API_TOKEN", "");
  vi.stubEnv("HEALTH_MIN_XLM", minXlm);
  vi.stubEnv("CRON_SECRET", secret ?? "");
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
  world.xlmBalance = "101.0000000";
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
    if (url.startsWith("https://dev.api.trustlesswork.com/")) return json(world.twStatus, world.twStatus === 200 ? [] : { message: "no" });
    throw new Error(`unexpected fetch ${url}`);
  });
  await conn.insert(jobRuns).values({ name: "post-sweep", finishedAt: new Date(Date.now() - 5 * 60_000), summary: {} });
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
  it("answers the public { ok } alone: no balance, host or version", async () => {
    const res = await call(await route());
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: true });
    expect(text).not.toMatch(/XLM|horizon|0022|G[A-Z2-7]{3}/);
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
      "trustless-work": "ok",
      "balance:platform-admin": "ok",
      "balance:platform-ops": "ok",
      "balance:decision-ledger": "ok",
      "post-sweep": "ok",
    });
    // Public keys only, shortened; no secret seed anywhere.
    expect(JSON.stringify(body)).not.toMatch(/S[A-Z2-7]{55}/);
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

  it("answers 401 to any bearer when the deployment has no secret, and skips the sweep in the public answer", async () => {
    const r = await route("");
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(401);
    await conn.delete(jobRuns);
    const res = await call(r);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  const downCases: Array<[string, () => Promise<void>, string]> = [
    ["Horizon answers 503", async () => void (world.horizonStatus = 503), "horizon"],
    ["Trustless Work refuses the key", async () => void (world.twStatus = 401), "trustless-work"],
    ["a server account is under 20 XLM", async () => void (world.xlmBalance = "20.5000000"), "balance:platform-admin"],
    ["the sweep finished an hour ago", async () => void (await conn.update(jobRuns).set({ finishedAt: new Date(Date.now() - 3_600_000) })), "post-sweep"],
    ["the sweep never finished", async () => void (await conn.delete(jobRuns)), "post-sweep"],
    [
      "the database misses the newest migration",
      async () => void (await conn.execute(sql`delete from drizzle.__drizzle_migrations where created_at = (select max(created_at) from drizzle.__drizzle_migrations)`)),
      "schema",
    ],
    [
      "the database is unreachable",
      async () =>
        void (world.conn = {
          execute: () => Promise.reject(new Error("connection refused")),
          select: () => {
            throw new Error("connection refused");
          },
        }),
      "database",
    ],
  ];

  it.each(downCases)("answers 503 when %s", async (_label, breakIt, name) => {
    await breakIt();
    const r = await route();
    const pub = await call(r);
    expect(pub.status).toBe(503);
    expect(await pub.json()).toEqual({ ok: false });
    const full = await call(r, `Bearer ${SECRET}`);
    expect(full.status).toBe(503);
    const body = (await full.json()) as Report;
    expect(body.ok).toBe(false);
    expect(body.components.find((c) => c.name === name)?.status).toBe("down");
  });

  it("takes the balance threshold from HEALTH_MIN_XLM", async () => {
    expect((await call(await route(SECRET, "500"))).status).toBe(503);
    expect((await call(await route(SECRET, "100"))).status).toBe(200);
  });

  it("reuses one round of probes for 30 seconds", async () => {
    const r = await route();
    await call(r);
    await call(r, `Bearer ${SECRET}`);
    await call(r);
    expect(world.calls.filter((u) => u === "https://horizon-testnet.stellar.org/")).toHaveLength(1);
    expect(world.calls.filter((u) => u.startsWith("https://dev.api.trustlesswork.com/"))).toHaveLength(1);
  });

  it("answers 429 to an address past its limit", async () => {
    const r = await route();
    for (let i = 0; i < 60; i++) expect((await call(r)).status).toBe(200);
    expect((await call(r)).status).toBe(429);
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(429);
    expect((await call(r, undefined, "198.51.100.9")).status).toBe(200);
  });
});
