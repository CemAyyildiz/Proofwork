import { Keypair, Networks, type Horizon } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisionIntents, submissions } from "@/db/schema";
import { commitResult, type ReviewItem } from "@/components/review-state";
import { HorizonDecisionLedger } from "@/ledger/decision-ledger";
import { changeRole } from "@/services/access";
import { makeTestDb } from "./db";

/**
 * When Horizon is slow or down, the card says that nothing was recorded and
 * what to do, not which account could not be loaded. The answer of
 * POST /api/review is read as the card reads it; the ledger is the real one,
 * its Horizon does not answer.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, ledger: undefined as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("@/x", () => ({ getX: () => ({ postAuthor: async () => ({ found: true, authorId: "x", latestId: null }) }) }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/escrow", () => ({ getLedger: () => world.ledger }));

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

const { POST } = await import("@/app/api/review/route");
const { encodeSession } = await import("@/lib/session");

const ORIGIN = "https://proofwork.test";
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  // What the 10-second limit on reads makes of a Horizon that does not answer.
  const server = { loadAccount: async () => Promise.reject(new Error("timeout of 10000ms exceeded")) };
  world.ledger = new HorizonDecisionLedger({
    horizonUrl: "https://horizon.invalid",
    ledgerSecret: Keypair.random().secret(),
    networkPassphrase: Networks.TESTNET,
    server: server as unknown as Horizon.Server,
  });
  const reviewer = Keypair.random().publicKey();
  await changeRole({ pubkey: reviewer, role: "reviewer", action: "grant" }, { via: "script" }, conn);
  world.jar.set("pw_session", encodeSession(reviewer));
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "camp-1",
    title: "Campaign 1",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: Keypair.random().publicKey(),
    disputeResolverPubkey: Keypair.random().publicKey(),
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1aaaaaa", campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1001", postId: "1001" });
});
afterEach(async () => {
  await close();
});

describe("a Horizon that does not answer while a decision is signed", () => {
  it("leaves the reviewer with something to do", async () => {
    const res = await POST(
      new Request(`${ORIGIN}/api/review`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ submissionId: "sub_1", signals: ALL_PASS, reasonCode: "R00_PASS", note: "Real use of the product.", secondsTotal: 30, secondsPerSignal: {}, sharedFundingCount: 0 }),
      }),
    );
    expect(res.status).toBe(502);
    const shown = commitResult({ status: res.status, body: await res.json() }, { submissionId: "sub_1", shortId: "s1aaaaaa", campaign: { id: "cmp_1" } } as ReviewItem, "R00_PASS");
    expect(shown.kind).toBe("error");
    expect(shown).toMatchObject({ message: "Stellar did not answer, so nothing was recorded. Try again in a minute." });
    // Said rightly: the next try is a new one.
    expect(await conn.select().from(decisionIntents)).toEqual([]);
  });
});
