import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { commitResult, type CommitResult, type ReviewItem } from "@/components/review-state";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { changeRole } from "@/services/access";
import { makeTestDb } from "./db";

/**
 * "Already decided by another reviewer" is said only when somebody else
 * decided. The answer of POST /api/review is read as the card reads it; only
 * the database, X and the decision ledger are swapped.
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
const { sweepPosts } = await import("@/services/post-check");

const ORIGIN = "https://proofwork.test";
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const SPAM = { ...ALL_PASS, not_spam: false, content_original: false, follows_brief: false };

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  world.ledger = new FakeDecisionLedger();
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

const item: ReviewItem = {
  submissionId: "sub_1",
  shortId: "s1aaaaaa",
  workUrl: "https://x.com/a/status/1001",
  submittedAt: "2026-10-12T10:00:00.000Z",
  status: "pending",
  postedAt: null,
  campaign: { id: "cmp_1", slug: "camp-1", title: "Campaign 1", brief: "brief", deadlineAt: "2026-10-20T18:00:00.000Z", createdAt: "2026-10-10T10:00:00.000Z" },
  priorDecision: null,
  sharedFundingCount: 0,
  funderCreatedWallet: false,
  removedPaidPosts: 0,
  postMissingSince: null,
  postHiddenSince: null,
  postLatestId: null,
  xOtherWallets: 0,
};

/** Records on the open card and returns what the reviewer is told. */
async function record(signals: Record<string, boolean>, reasonCode: "R00_PASS" | "R06_SPAM"): Promise<CommitResult> {
  const res = await POST(
    new Request(`${ORIGIN}/api/review`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ submissionId: "sub_1", signals, reasonCode, note: "Reason in a few words.", secondsTotal: 30, secondsPerSignal: {}, sharedFundingCount: 0 }),
    }),
  );
  return commitResult({ status: res.status, body: await res.json() }, item, reasonCode);
}

describe("why an open card's submission is gone", () => {
  it.each([
    ["a PASS", ALL_PASS, "R00_PASS" as const],
    ["a FAIL", SPAM, "R06_SPAM" as const],
  ])("%s on a post the sweep found removed meanwhile: the post is named as the reason, not another reviewer", async (_name, signals, reasonCode) => {
    // The scheduled job asks X twice, 15 minutes apart, while the reviewer's card is open.
    const gone = async (ids: readonly string[]) => new Map(ids.map((id) => [id, { found: false as const, hidden: false }]));
    const now = Date.now();
    await sweepPosts(gone, conn, new Date(now - 15 * 60_000));
    await sweepPosts(gone, conn, new Date(now));
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]).toMatchObject({ status: "rejected", postRemovedAt: expect.any(Date), withdrawnAt: expect.any(Date) });
    expect(await conn.select().from(decisions)).toEqual([]);

    expect(await record(signals, reasonCode)).toEqual({ kind: "left", scope: "item", notice: "The post was removed from X. The submission left the queue." });
  });

  it("the reviewer's own earlier decision is not blamed on another reviewer", async () => {
    expect(await record(ALL_PASS, "R00_PASS")).toMatchObject({ kind: "recorded" });
    // The same wallet again: a second tab, or a retry after an answer that never came and one that said "is being recorded".
    const again = await record(SPAM, "R06_SPAM");
    expect(again.kind).toBe("left");
    expect(again).not.toMatchObject({ notice: expect.stringContaining("another reviewer") });
  });
});
