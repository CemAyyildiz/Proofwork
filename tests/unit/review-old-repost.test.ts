import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { commitResult, commitState, emptyDraft, withSignal, type CommitResult, type Draft, type ReviewItem } from "@/components/review-state";
import { SIGNALS } from "@/domain/rubric";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { changeRole } from "@/services/access";
import { makeTestDb } from "./db";

/**
 * A repost cannot pass, and the card says how to fail it. One No leaves five
 * yeses of six, which is a PASS, so what it says has to come to three.
 *
 * The answers go through the card's own rules (`commitState`) and the real
 * route; only the database, X and the decision ledger are swapped.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, ledger: undefined as unknown }));

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("@/x", () => ({ getX: () => ({ postAuthor: async () => ({ found: true, authorId: "x", latestId: null, repost: true }) }) }));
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
  // Sent in before reposts were refused.
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1aaaaaa", campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1001", postId: "1001" });
});
afterEach(async () => {
  await close();
});

/** Presses Record on the card with this draft and returns what the card shows. */
async function press(draft: Draft): Promise<CommitResult> {
  const state = commitState(draft);
  if (state.blocker !== null) throw new Error(`the card does not record: ${state.blocker}`);
  const res = await POST(
    new Request(`${ORIGIN}/api/review`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ submissionId: "sub_1", signals: state.answers, reasonCode: state.reasonCode, note: draft.note, secondsTotal: 30, secondsPerSignal: {}, sharedFundingCount: 0 }),
    }),
  );
  return commitResult({ status: res.status, body: await res.json() }, { submissionId: "sub_1", shortId: "s1aaaaaa", campaign: { id: "cmp_1" } } as ReviewItem, state.reasonCode as "R00_PASS");
}

/** Does what the message asks: No to every question it names, and the first failed signal as the reason if there is one to pick. */
function obey(message: string, draft: Draft): Draft {
  const answered = SIGNALS.filter((s) => message.includes(s.label)).reduce((d, s) => withSignal(d, s.id, false), draft);
  return { ...answered, reason: commitState(answered).failedCodes[0] ?? "" };
}

describe("a repost sent in before reposts were refused", () => {
  it("can be recorded by doing what the card says", async () => {
    const allYes: Draft = { ...SIGNALS.reduce((d, s) => withSignal(d, s.id, true), emptyDraft()), note: "A repost of somebody else's post." };
    const first = await press(allYes);
    if (first.kind !== "error") throw new Error("a repost must not pass");
    expect(await press(obey(first.message, allYes))).toMatchObject({ kind: "recorded", receipt: { outcome: "FAIL" } });
    expect(await conn.select().from(decisions)).toHaveLength(1);
  });
});
