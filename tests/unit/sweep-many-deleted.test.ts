import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, jobRuns, payouts, submissions } from "@/db/schema";
import { FakeX } from "@/x/fake";
import { makeTestDb } from "./db";

/**
 * Posts that were really deleted on X, five or more between two looks. The
 * second look asks only about them (a missing row is due every run, a live one
 * the next day), so "more than half of the lookup is gone" is always true and
 * the circuit breaker holds them back. It must not do so for ever: a post X
 * did not find for days is deleted, and holding it must not stop the sweep's
 * heartbeat, which /api/health reads.
 *
 * Driven through POST /api/cron/posts with the clock moved on by hand.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown, x: undefined as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("@/x", () => ({ getX: () => world.x }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));

const SECRET = "c".repeat(40);
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const T0 = new Date("2026-12-10T10:00:00.000Z").getTime();

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;
let POST: (req: Request) => Promise<Response>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  vi.resetModules();
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  x = new FakeX();
  world.x = x;
  ({ POST } = await import("@/app/api/cron/posts/route"));
  // A campaign that ended, was paid out and closed: eight paid posts, all of them seen on X by the last look.
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "camp-1", title: "Campaign", brief: "A brief long enough to pass validation.", rewardAmount: "5", budget: "40",
    deadlineAt: new Date(T0 - 6 * DAY), fundedAt: new Date(T0 - 9 * DAY), closedAt: new Date(T0 - 5 * DAY), funderPubkey: "G_FUNDER", disputeResolverPubkey: "G_DR",
  });
  for (let n = 1; n <= 8; n++) {
    await conn.insert(submissions).values({
      id: `sub_${n}`, shortId: `s${n}`, campaignId: "cmp_1", contributorPubkey: `G_C${n}`, workUrl: `https://x.com/u/status/${100 + n}`, postId: `${100 + n}`,
      status: "paid", postCheckedAt: new Date(T0 - HOUR),
    });
    await conn.insert(decisions).values({
      id: `dec_${n}`, submissionId: `sub_${n}`, reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}",
      decisionHash: `h${n}`, ledgerKey: `pw:${n}`, txHash: `tx_${n}`, decidedAt: new Date(T0 - 5 * DAY),
    });
    await conn.insert(payouts).values({ id: `pay_${n}`, submissionId: `sub_${n}`, milestoneIndex: n, amount: "5", status: "released", releaseTxHash: `rel_${n}`, releasedAt: new Date(T0 - 5 * DAY) });
    x.addPost(`${100 + n}`, "111");
  }
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await close();
});

const sweep = () =>
  POST(new Request("https://proofwork.test/api/cron/posts", { method: "POST", headers: { "x-forwarded-for": "203.0.113.7", authorization: `Bearer ${SECRET}` } }));
const removed = async () => (await conn.select().from(submissions)).filter((s) => s.postRemovedAt !== null).map((s) => s.id).sort();
const heartbeat = async () => (await conn.select().from(jobRuns).where(eq(jobRuns.name, "post-sweep")))[0]?.finishedAt.getTime() ?? 0;

/** Runs the scheduled job every three hours for `days`; returns the longest time /api/health went without a heartbeat. */
async function runFor(days: number): Promise<number> {
  let longest = 0;
  for (let t = 3 * HOUR; t <= days * DAY; t += 3 * HOUR) {
    vi.setSystemTime(T0 + t);
    await sweep();
    if (t > 3 * HOUR) longest = Math.max(longest, T0 + t - (await heartbeat()));
  }
  return longest;
}

describe("several posts deleted on X between two looks", () => {
  it("control: four of eight are removed, and the job keeps its heartbeat", async () => {
    for (let n = 1; n <= 4; n++) x.removePost(`${100 + n}`);
    const { SWEEP_MAX_AGE_MS } = await import("@/services/health");
    expect(await runFor(3)).toBeLessThan(SWEEP_MAX_AGE_MS);
    expect(await removed()).toEqual(["sub_1", "sub_2", "sub_3", "sub_4"]);
  });

  it("six of eight are removed too, after X did not find them for two weeks", async () => {
    for (let n = 1; n <= 6; n++) x.removePost(`${100 + n}`);
    await runFor(14);
    expect(await removed()).toEqual(["sub_1", "sub_2", "sub_3", "sub_4", "sub_5", "sub_6"]);
  });

  it("they do not make /api/health report the sweep as down", async () => {
    for (let n = 1; n <= 6; n++) x.removePost(`${100 + n}`);
    const { SWEEP_MAX_AGE_MS } = await import("@/services/health");
    expect(await runFor(3)).toBeLessThan(SWEEP_MAX_AGE_MS);
  });
});
