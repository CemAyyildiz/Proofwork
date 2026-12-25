import { readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPROVE_CHUNK, approveInChunks, ApproveStopped } from "@/components/approve-flow";
import { advisoryLock, oneAtATime, withAdvisoryLock } from "@/db/advisory-lock";
import type { Db } from "@/db/client";
import { authNonces, campaigns, escrowOps } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { APPROVE_TIME_BUDGET_MS, MONEY_ROUTE_MARGIN_MS, MONEY_ROUTE_MAX_DURATION_S } from "@/lib/duration";
import { AppError, httpStatus } from "@/lib/errors";
import { errorResponse } from "@/lib/http";
import { enforce, type Limiter } from "@/lib/ratelimit";
import { NONCE_PRUNE_AFTER_MS, pruneNonces } from "@/services/auth";
import { confirmDeploy, createCampaignSchema, funderUsage, MAX_DEADLINE_DAYS, prepareDeploy } from "@/services/campaign";
import { MAX_PICKS_PER_APPROVE } from "@/services/payout";
import { makeTestDb } from "./db";
import { openGate } from "./funder-wallet";

/**
 * Story 3 of the production hardening: time limits, the ledger and caps
 * locks, deadlines, the balance cache, limiter outages and nonce growth. The
 * decision-ledger, decision-intent, payout and winner-selection suites cover
 * the rest of it.
 */

const cache = vi.hoisted(() => ({ calls: [] as Array<{ keyParts: unknown; options: unknown }>, store: new Map<string, unknown>() }));
vi.mock("next/cache", () => ({
  // A stand-in for Next's data cache: one entry per (key parts, arguments), never expiring within a test.
  unstable_cache: (fn: (...a: unknown[]) => Promise<unknown>, keyParts: unknown, options: unknown) => {
    cache.calls.push({ keyParts, options });
    return async (...args: unknown[]) => {
      const key = JSON.stringify([keyParts, args]);
      if (cache.store.has(key)) return cache.store.get(key);
      const value = await fn(...args);
      cache.store.set(key, value);
      return value;
    };
  },
}));
const world = vi.hoisted(() => ({ escrow: undefined as unknown }));
vi.mock("@/escrow", () => ({ getEscrow: () => world.escrow }));

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

describe("money routes run under the most Vercel Hobby allows", () => {
  const routes = [
    "src/app/api/campaigns/[id]/payouts/route.ts",
    "src/app/api/campaigns/[id]/escrow/route.ts",
    "src/app/api/campaigns/[id]/remainder/route.ts",
    "src/app/api/review/route.ts",
    "src/app/api/sealed-reviews/route.ts",
  ];
  it.each(routes)("%s exports maxDuration = MONEY_ROUTE_MAX_DURATION_S", (path) => {
    const source = readFileSync(path, "utf8");
    expect(source).toMatch(new RegExp(`^export const maxDuration = ${MONEY_ROUTE_MAX_DURATION_S};$`, "m"));
  });

  it("an approve run stops starting picks a safety margin before the route's limit", () => {
    expect(MONEY_ROUTE_MAX_DURATION_S).toBe(300);
    expect(APPROVE_TIME_BUDGET_MS).toBe(300_000 - MONEY_ROUTE_MARGIN_MS);
    // Build and send at Trustless Work's 30 s limit, then up to 20 s for Horizon and 20 s for the ledger read.
    expect(MONEY_ROUTE_MARGIN_MS).toBeGreaterThanOrEqual(2 * 30_000 + 2 * 20_000);
    expect(APPROVE_CHUNK).toBe(MAX_PICKS_PER_APPROVE);
  });
});

describe("approveInChunks (the funder page)", () => {
  const picks = Array.from({ length: 23 }, (_, i) => `sub_${i + 1}`);

  it("sends at most APPROVE_CHUNK per request, in order, and reports progress", async () => {
    const sent: string[][] = [];
    const progress: Array<[number, number]> = [];
    const run = await approveInChunks({
      picks,
      idOf: (p) => p,
      send: async (chunk) => {
        sent.push(chunk);
        return { remaining: [] };
      },
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(sent.map((c) => c.length)).toEqual([10, 10, 3]);
    expect(sent.flat()).toEqual(picks);
    expect(progress).toEqual([
      [0, 23],
      [10, 23],
      [20, 23],
      [23, 23],
    ]);
    expect(run).toEqual({ done: 23, total: 23 });
  });

  it("sends what a request left over (its time budget ran out) first in the next request", async () => {
    const sent: string[][] = [];
    await approveInChunks({
      picks: picks.slice(0, 12),
      idOf: (p) => p,
      send: async (chunk) => {
        sent.push(chunk);
        return { remaining: sent.length === 1 ? chunk.slice(4) : [] };
      },
    });
    expect(sent[1]).toEqual([...picks.slice(4, 10), ...picks.slice(10, 12)]);
    expect(sent).toHaveLength(2);
  });

  it("an error stops the run and says how many were done", async () => {
    let calls = 0;
    const run = approveInChunks({
      picks,
      idOf: (p) => p,
      send: async () => {
        if (++calls === 2) throw new Error("escrow balance 5 cannot cover 10 more in rewards");
        return { remaining: [] };
      },
    });
    await expect(run).rejects.toBeInstanceOf(ApproveStopped);
    await expect(run).rejects.toMatchObject({ done: 10, total: 23, message: "escrow balance 5 cannot cover 10 more in rewards" });
  });

  it("runs the preflight once before the first request; a refused preflight sends nothing", async () => {
    const send = vi.fn(async () => ({ remaining: [] }));
    const preflight = vi.fn(async () => {
      throw new Error("escrow balance 100 cannot cover 230 more in rewards");
    });
    await expect(approveInChunks({ picks, idOf: (p) => p, send, preflight })).rejects.toMatchObject({ done: 0, total: 23, message: "escrow balance 100 cannot cover 230 more in rewards" });
    expect(send).not.toHaveBeenCalled();
    const ok = vi.fn(async () => undefined);
    await approveInChunks({ picks, idOf: (p) => p, send, preflight: ok });
    expect(ok).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("counts what a failed request finished on chain", async () => {
    let calls = 0;
    const run = approveInChunks({
      picks,
      idOf: (p) => p,
      send: async (chunk) => {
        if (++calls === 2) throw Object.assign(new Error("TW answered 500"), { finished: chunk.slice(0, 4) });
        return { remaining: [] };
      },
      finishedOf: (e) => (e as { finished: string[] }).finished,
    });
    await expect(run).rejects.toMatchObject({ done: 14, total: 23 });
  });

  it("gives up after rounds that finish nothing", async () => {
    const send = vi.fn(async (chunk: string[]) => ({ remaining: chunk }));
    await expect(approveInChunks({ picks: picks.slice(0, 3), idOf: (p) => p, send })).rejects.toMatchObject({ done: 0 });
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("advisory locks", () => {
  it("holds pg_advisory_xact_lock(hashtext(name)) for the transaction, and frees it after", async () => {
    const held = await withAdvisoryLock(conn, "decision-ledger", async (tx) => {
      const rows = await tx.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and objid = (hashtext('decision-ledger')::bigint & 4294967295)`);
      return (rows as unknown as { rows: Array<{ n: number }> }).rows[0]?.n;
    });
    expect(held).toBe(1);
    const after = await conn.execute(sql`select count(*)::int as n from pg_locks where locktype = 'advisory'`);
    expect((after as unknown as { rows: Array<{ n: number }> }).rows[0]?.n).toBe(0);
  });

  it("advisoryLock runs its callers one at a time and frees the next when one throws", async () => {
    const lock = advisoryLock(conn, "decision-ledger");
    let inside = 0;
    let most = 0;
    const work = async (fail: boolean) => {
      inside++;
      most = Math.max(most, inside);
      await new Promise((r) => setTimeout(r, 5));
      inside--;
      if (fail) throw new Error("refused");
      return "done";
    };
    const results = await Promise.allSettled([lock(() => work(false)), lock(() => work(true)), lock(() => work(false))]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(most).toBe(1);
  });

  it("bounds the wait with lock_timeout 20s", async () => {
    const timeout = await withAdvisoryLock(conn, "decision-ledger", async (tx) => {
      const rows = await tx.execute(sql`show lock_timeout`);
      return (rows as unknown as { rows: Array<{ lock_timeout: string }> }).rows[0]?.lock_timeout;
    });
    expect(timeout).toBe("20s");
  });

  it("a lock held elsewhere past lock_timeout (55P03) answers UNAVAILABLE, busy", async () => {
    const busy = { transaction: async () => Promise.reject(new Error("query failed", { cause: Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }) })) } as unknown as Db;
    await expect(withAdvisoryLock(busy, "decision-ledger", async () => "never")).rejects.toMatchObject({ code: "UNAVAILABLE", message: "busy, try again in a minute" });
  });

  it("a commit that fails after the work finished keeps the result for advisoryLock, and throws for writes through tx", async () => {
    const failsToCommit = {
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        await fn({ execute: async () => ({ rows: [] }) });
        throw new Error("connection reset");
      },
    } as unknown as Db;
    await expect(advisoryLock(failsToCommit, "decision-ledger")(async () => "tx_on_chain")).resolves.toBe("tx_on_chain");
    await expect(withAdvisoryLock(failsToCommit, "funder-caps:G", async () => "row")).rejects.toThrow("connection reset");
  });

  it("callers of one name share this process's queue, whichever helper they use", async () => {
    let inside = 0;
    let most = 0;
    const work = async () => {
      inside++;
      most = Math.max(most, inside);
      await new Promise((r) => setTimeout(r, 5));
      inside--;
    };
    await Promise.all([
      advisoryLock(conn, "funder-caps:G")(work),
      advisoryLock(conn, "funder-caps:G")(work),
      withAdvisoryLock(conn, "funder-caps:G", work),
    ]);
    expect(most).toBe(1);
  });

  it("oneAtATime keeps arrival order", async () => {
    const lock = oneAtATime();
    const order: number[] = [];
    await Promise.all([3, 1, 2].map((ms, i) => lock(async () => {
      await new Promise((r) => setTimeout(r, ms));
      order.push(i);
    })));
    expect(order).toEqual([0, 1, 2]);
  });
});

describe("the funder caps under concurrent deploys", () => {
  const FUNDER = "G_FUNDER";
  const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS" };
  const limits = { maxOpenCampaigns: 1, maxOpenBudget: "1000" };

  async function draft(id: string): Promise<void> {
    await conn.insert(campaigns).values({
      id,
      slug: `slug-${id}`,
      title: "Campaign",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "10",
      budget: "50",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: FUNDER,
      disputeResolverPubkey: "G_DR",
    });
  }

  it("two deploys prepared under the cap and confirmed at once: one is sent, the other refused unsent", async () => {
    const escrow = new FakeEscrow();
    await draft("cmp_a");
    await draft("cmp_b");
    const gate = { ...openGate(), limits };
    const a = await prepareDeploy("cmp_a", actor, escrow, gate, conn);
    const b = await prepareDeploy("cmp_b", actor, escrow, gate, conn);
    const submit = vi.spyOn(escrow, "submit");
    const results = await Promise.allSettled([
      confirmDeploy({ campaignId: "cmp_a", opId: a.opId, signedXdr: a.unsignedXdr }, actor, escrow, limits, conn),
      confirmDeploy({ campaignId: "cmp_b", opId: b.opId, signedXdr: b.unsignedXdr }, actor, escrow, limits, conn),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected");
    expect(refused).toMatchObject({ reason: { code: "CONFLICT", message: expect.stringContaining("open-campaign limit reached") } });
    expect(submit).toHaveBeenCalledTimes(1);
    const statuses = (await conn.select({ status: escrowOps.status }).from(escrowOps)).map((o) => o.status).sort();
    expect(statuses).toEqual(["confirmed", "intent"]);
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "50" });
  });

  it("a deploy sent but not yet confirmed counts against the caps; a failed one does not", async () => {
    await draft("cmp_a");
    await conn.insert(escrowOps).values({ id: "op_a", campaignId: "cmp_a", kind: "deploy", idempotencyKey: "k_a", payload: {}, status: "submitted" });
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 1, openBudget: "50" });
    await conn.update(escrowOps).set({ status: "failed" });
    expect(await funderUsage(FUNDER, conn)).toEqual({ openCampaigns: 0, openBudget: "0" });
  });
});

describe("campaign deadline bounds", () => {
  const input = (deadlineAt: Date) => ({
    title: "A campaign",
    brief: "A brief long enough to pass validation.",
    prizes: ["10"],
    budget: "10",
    deadlineAt: deadlineAt.toISOString(),
    disputeResolverPubkey: Keypair.random().publicKey(),
  });
  const DAY = 86_400_000;

  it(`accepts a deadline up to ${MAX_DEADLINE_DAYS} days away and refuses one further`, () => {
    expect(createCampaignSchema.safeParse(input(new Date(Date.now() + 89 * DAY))).success).toBe(true);
    const far = createCampaignSchema.safeParse(input(new Date(Date.now() + 91 * DAY)));
    expect(far.success).toBe(false);
    expect(far.error?.issues).toEqual([expect.objectContaining({ path: ["deadlineAt"], message: "deadline must be at most 90 days away" })]);
    expect(createCampaignSchema.safeParse(input(new Date(Date.now() + 10 * 60_000))).success).toBe(false);
  });
});

describe("the public campaign page's escrow balance", () => {
  /** `chain` is what the ledger holds for each contract; null = the read fails. */
  function ledger(chain: Record<string, string | null>) {
    const escrow = new FakeEscrow();
    world.escrow = escrow;
    cache.store.clear();
    const tw = vi.spyOn(escrow, "getEscrow");
    const read = vi.spyOn(escrow, "readOnChain").mockImplementation(async (id: string) => {
      const balance = chain[id];
      if (balance === null || balance === undefined) throw new Error("rpc down");
      return { balance } as Awaited<ReturnType<FakeEscrow["readOnChain"]>>;
    });
    return { read, tw };
  }
  const AT = Date.UTC(2026, 11, 24, 10, 0, 0);

  it("is read from the ledger, never Trustless Work, and shared by the views of one minute", async () => {
    const { read, tw } = ledger({ C_ONE: "40", C_TWO: "7" });
    const { cachedEscrowBalance, ESCROW_BALANCE_TTL_S } = await import("@/services/escrow-balance");
    expect(cache.calls).toContainEqual({ keyParts: ["escrow-balance"], options: { revalidate: ESCROW_BALANCE_TTL_S } });
    expect(ESCROW_BALANCE_TTL_S).toBe(60);
    expect(await cachedEscrowBalance("C_ONE", "40", AT)).toBe("40");
    expect(await cachedEscrowBalance("C_ONE", "40", AT + 59_000)).toBe("40");
    expect(await cachedEscrowBalance("C_TWO", "7", AT)).toBe("7");
    expect(read).toHaveBeenCalledTimes(2);
    expect(tw).not.toHaveBeenCalled();
    expect(readFileSync("src/app/(public)/c/[slug]/page.tsx", "utf8")).not.toMatch(/getEscrow\(\)/);
  });

  // Next's cache hands out an entry of any age once more before it reads again, so an old one must not be found at all.
  it("never comes from an earlier minute: a view an hour later reads the ledger, and a failed read is not covered by the old figure", async () => {
    const chain: Record<string, string | null> = { C_ONE: "0" };
    const { read } = ledger(chain);
    const { cachedEscrowBalance } = await import("@/services/escrow-balance");
    expect(await cachedEscrowBalance("C_ONE", "0", AT)).toBe("0");
    chain["C_ONE"] = "50";
    expect(await cachedEscrowBalance("C_ONE", "0", AT + 3_600_000)).toBe("50");
    expect(read).toHaveBeenCalledTimes(2);
    chain["C_ONE"] = null;
    await expect(cachedEscrowBalance("C_ONE", "0", AT + 7_200_000)).rejects.toThrow("rpc down");
  });

  it("is read again within the minute once our own record changed: a fund, a release or a return", async () => {
    const chain: Record<string, string | null> = { C_ONE: "50" };
    ledger(chain);
    const { cachedEscrowBalance } = await import("@/services/escrow-balance");
    expect(await cachedEscrowBalance("C_ONE", "50", AT)).toBe("50");
    chain["C_ONE"] = "40";
    expect(await cachedEscrowBalance("C_ONE", "40", AT + 1_000)).toBe("40");
  });

  it("a fast read leaves no timer behind; a slow one times out", async () => {
    const { within, ReadTimeout } = await import("@/services/escrow-balance");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    expect(await within(Promise.resolve("5"), 4_000)).toBe("5");
    expect(cleared).toHaveBeenCalled();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const slow = within(new Promise<string>(() => undefined), 4_000);
      const check = expect(slow).rejects.toBeInstanceOf(ReadTimeout);
      await vi.advanceTimersByTimeAsync(4_000);
      await check;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a rate limiter whose backend is down", () => {
  it("answers 503 UNAVAILABLE, logs `ratelimit unavailable` once with the limiter's name, and never 500", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const down: Limiter = { name: "payout", limit: async () => Promise.reject(new Error("fetch failed: ECONNREFUSED")) };
    let caught: unknown;
    try {
      await enforce(down, "payout:G_X");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect(caught).toMatchObject({ code: "UNAVAILABLE", message: expect.stringContaining("try again in a minute") });
    const res = errorResponse(caught);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: "UNAVAILABLE" });
    expect(httpStatus("UNAVAILABLE")).toBe(503);
    const lines = [...stderr.mock.calls, ...stdout.mock.calls].map((c) => String(c[0])).filter((l) => l.includes("ratelimit unavailable"));
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ limiter: "payout", err: "fetch failed: ECONNREFUSED" });
  });

  it("a limiter that answers still limits", async () => {
    const full: Limiter = { name: "submit", limit: async () => ({ success: false }) };
    await expect(enforce(full, "k")).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});

describe("pruning sign-in challenges", () => {
  const PK = Keypair.random().publicKey();

  it("deletes unused challenges expired over 24 h ago, in bounded batches, and keeps used and recent ones", async () => {
    const now = new Date("2026-12-10T12:00:00Z");
    const old = new Date(now.getTime() - NONCE_PRUNE_AFTER_MS - 60_000);
    const recent = new Date(now.getTime() - 60 * 60_000);
    await conn.insert(authNonces).values([
      ...Array.from({ length: 5 }, (_, i) => ({ nonce: `old_${i}`, pubkey: PK, expiresAt: old })),
      { nonce: "old_used", pubkey: PK, expiresAt: old, usedAt: new Date(old.getTime() - 60_000) },
      { nonce: "recent_unused", pubkey: PK, expiresAt: recent },
    ]);
    expect(await pruneNonces(conn, now, 3)).toBe(3);
    expect(await pruneNonces(conn, now, 3)).toBe(2);
    expect(await pruneNonces(conn, now, 3)).toBe(0);
    const left = (await conn.select({ nonce: authNonces.nonce }).from(authNonces)).map((r) => r.nonce).sort();
    expect(left).toEqual(["old_used", "recent_unused"]);
  });
});
