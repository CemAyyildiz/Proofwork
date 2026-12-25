import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { commitResult, type ReviewItem } from "@/components/review-state";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { changeRole } from "@/services/access";
import { makeTestDb } from "./db";

/**
 * When the answer to a decision never arrives, or the host answers with its
 * own error page, the decision may be on Stellar and public already: the card
 * says that it does not know, and the next try says what happened.
 *
 * The real POST /api/review runs; only the database, X and the decision ledger
 * are swapped. The answer is then dropped on its way to the card.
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
let ledger: FakeDecisionLedger;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  ledger = new FakeDecisionLedger();
  world.conn = conn;
  world.jar = new Map();
  world.ledger = ledger;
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

describe("a decision whose answer never reached the card", () => {
  it.each([
    // What the card makes of a dropped connection (review-queue.tsx, `record`).
    ["the connection dropped", { status: 0, body: {} }],
    // The host's page when it ends a function that ran too long; the body is no JSON, so the card reads {}.
    ["the host answered 504 with its own page", { status: 504, body: {} }],
  ])("is not reported as not written, and the next try says that it was: %s", async (_name, answer) => {
    const send = () =>
      POST(
        new Request(`${ORIGIN}/api/review`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ submissionId: "sub_1", signals: ALL_PASS, reasonCode: "R00_PASS", note: "Real use of the product.", secondsTotal: 30, secondsPerSignal: {}, sharedFundingCount: 0 }),
        }),
      );
    const res = await send();
    expect(res.status).toBe(200);
    // It is on the ledger and public.
    expect(ledger.commits).toHaveLength(1);
    expect(await conn.select().from(decisions)).toHaveLength(1);

    const said = commitResult(answer, item, "R00_PASS");
    if (said.kind !== "error") throw new Error("the card stays open");
    expect(said.message).toBe("Proofwork did not answer, so this decision may or may not be recorded. Record it again: if it was, the card says so.");

    const again = await send();
    expect(commitResult({ status: again.status, body: await again.json() }, item, "R00_PASS")).toEqual({
      kind: "left",
      scope: "item",
      notice: "Your decision on this submission is already recorded. It is in the review log.",
    });
    expect(ledger.commits).toHaveLength(1);
  });
});
