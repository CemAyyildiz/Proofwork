import { Keypair } from "@stellar/stellar-sdk";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps, jobRuns, submissions } from "@/db/schema";
import { FakeX } from "@/x/fake";
import { asOwner, makeTestDb } from "./db";

/**
 * POST /api/cron/posts through the real handler. The database is the
 * in-process one and X the in-memory fake.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown, x: undefined as unknown, dbReads: 0, escrow: undefined as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("@/x", () => ({ getX: () => world.x }));
vi.mock("@/escrow", () => ({
  getEscrow: () => {
    if (world.escrow === undefined) throw new Error("no escrow provider");
    return world.escrow;
  },
}));
vi.mock("@/db/client", () => ({
  get db() {
    world.dbReads += 1;
    return world.conn;
  },
}));

const SECRET = "c".repeat(40);

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;

/** The environment is parsed once per module instance, so each case loads the route fresh. */
async function route(secret: string | undefined): Promise<{ POST: (req: Request) => Promise<Response> }> {
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("CRON_SECRET", secret ?? "");
  return import("@/app/api/cron/posts/route");
}

const call = (r: { POST: (req: Request) => Promise<Response> }, authorization?: string, ip = "203.0.113.7") =>
  r.POST(
    new Request("https://proofwork.test/api/cron/posts", {
      method: "POST",
      headers: { "x-forwarded-for": ip, ...(authorization === undefined ? {} : { authorization }) },
    }),
  );

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.dbReads = 0;
  x = new FakeX();
  world.x = x;
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "camp-1",
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    fundedAt: new Date(),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
  await conn.insert(submissions).values([
    { id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: "G_C1", workUrl: "https://x.com/u/status/101", postId: "101" },
    { id: "sub_2", shortId: "s2", campaignId: "cmp_1", contributorPubkey: "G_C2", workUrl: "https://x.com/u/status/102", postId: "102" },
  ]);
  x.addPost("101", "111");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await close();
});

describe("POST /api/cron/posts", () => {
  it("answers 404 when the deployment has no secret, whatever the header", async () => {
    const r = await route(undefined);
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(404);
    expect((await call(r)).status).toBe(404);
    expect(x.batches).toEqual([]);
    // Only the row migration 0022 seeds, untouched.
    expect((await conn.select().from(jobRuns)).map((r) => r.summary)).toEqual([{}]);
  });

  it.each<[string, string | undefined]>([
    ["no header", undefined],
    ["a wrong secret", `Bearer ${"d".repeat(40)}`],
    ["the secret with one character more", `Bearer ${SECRET}x`],
    ["the secret as another scheme", `Basic ${SECRET}`],
    ["the secret alone", SECRET],
    ["an empty bearer", "Bearer "],
  ])("answers 401 for %s, before any database read", async (_label, authorization) => {
    const r = await route(SECRET);
    const res = await call(r, authorization);
    expect(res.status).toBe(401);
    expect(world.dbReads).toBe(0);
    expect(x.batches).toEqual([]);
  });

  it("runs one sweep and answers its counts and nothing else", async () => {
    const r = await route(SECRET);
    const res = await call(r, `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ checked: 2, live: 1, missing: 1, hidden: 0, removed: 0, failed: 0 });
    expect(x.batches).toHaveLength(1);
  });

  it("records the finished run in job_run for the health check, overwriting the last one", async () => {
    const r = await route(SECRET);
    const before = Date.now();
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(200);
    const sweeps = () => conn.select().from(jobRuns).where(eq(jobRuns.name, "post-sweep"));
    const [first, ...rest] = await sweeps();
    expect(rest).toEqual([]);
    expect(first?.name).toBe("post-sweep");
    expect(first?.summary).toEqual({ checked: 2, live: 1, missing: 1, hidden: 0, removed: 0, failed: 0 });
    expect(first?.finishedAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    // That X answered is noted apart, and a sweep adds nothing to the day's paid reads.
    const [lookup] = await conn.select().from(jobRuns).where(eq(jobRuns.name, "x-lookup"));
    expect(lookup?.summary).toMatchObject({ answer: "posts", reads: 0 });
    const again = await call(r, `Bearer ${SECRET}`);
    expect(again.status).toBe(200);
    const rows = await sweeps();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.summary).toEqual(await again.json());
    expect(rows[0]?.finishedAt.getTime()).toBeGreaterThanOrEqual(first?.finishedAt.getTime() ?? Infinity);
  });

  it("still answers 200 with the counts when the heartbeat cannot be written", async () => {
    await asOwner(conn, async () => void (await conn.execute(sql`drop table job_run`)));
    const r = await route(SECRET);
    const res = await call(r, `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ checked: 2, live: 1, missing: 1, hidden: 0, removed: 0, failed: 0 });
  });

  describe("a close that was sent and never landed", () => {
    const close = async () => (await conn.select().from(escrowOps))[0];
    beforeEach(async () => {
      const preparedAt = new Date(Date.now() - 60 * 60_000);
      const attempt = { unsignedHash: "a".repeat(64), maxTime: Math.floor(preparedAt.getTime() / 1000) + 120, sequence: "1", milestoneIndex: 0, contractId: "C_1", amount: null, handed: true };
      await conn.insert(escrowOps).values({ id: "op_1", campaignId: "cmp_1", kind: "dispute", idempotencyKey: "k", payload: attempt, status: "submitted", updatedAt: preparedAt });
    });
    afterEach(() => void (world.escrow = undefined));

    it("is looked up in the same run, which answers its counts as ever", async () => {
      world.escrow = { txSucceeded: async () => false };
      const res = await call(await route(SECRET), `Bearer ${SECRET}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ checked: 2, live: 1, missing: 1, hidden: 0, removed: 0, failed: 0 });
      expect((await close())?.status).toBe("failed");
    });

    it("stays as it is when nobody can be asked, and the run counts as finished", async () => {
      const res = await call(await route(SECRET), `Bearer ${SECRET}`);
      expect(res.status).toBe(200);
      expect((await close())?.status).toBe("submitted");
      expect((await conn.select().from(jobRuns).where(eq(jobRuns.name, "post-sweep")))[0]?.summary).toMatchObject({ checked: 2 });
    });
  });

  it("answers 502 with the counts when X failed for every row, and changes nothing", async () => {
    x.failPosts();
    const r = await route(SECRET);
    const res = await call(r, `Bearer ${SECRET}`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ checked: 0, live: 0, missing: 0, hidden: 0, removed: 0, failed: 2 });
    expect((await conn.select().from(submissions)).every((s) => s.postCheckedAt === null)).toBe(true);
    // A run that reached X for nothing is not a heartbeat: the health check keeps counting from the last good one.
    // Only the row migration 0022 seeds, untouched.
    expect((await conn.select().from(jobRuns).where(eq(jobRuns.name, "post-sweep"))).map((r) => r.summary)).toEqual([{}]);
  });

  it("answers 429 to an address past its limit before comparing the secret", async () => {
    const r = await route(SECRET);
    for (let i = 0; i < 60; i++) expect((await call(r, "Bearer wrong")).status).toBe(401);
    expect((await call(r, "Bearer wrong")).status).toBe(429);
    expect((await call(r, `Bearer ${SECRET}`)).status).toBe(429);
    expect(x.batches).toEqual([]);
    // Another address is not held back.
    expect((await call(r, `Bearer ${SECRET}`, "198.51.100.9")).status).toBe(200);
  });

  it("is POST only", async () => {
    const r = (await route(SECRET)) as Record<string, unknown>;
    expect(r["GET"]).toBeUndefined();
  });

  it("refuses a configured secret shorter than 32 characters", async () => {
    const r = await route("short");
    expect((await call(r, "Bearer short")).status).toBe(500);
  });
});
