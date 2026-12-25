import { Keypair } from "@stellar/stellar-sdk";
import { asc, eq } from "drizzle-orm";
import { isValidElement } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import type { Draft, ReviewItem } from "@/components/review-state";
import type { ReasonCode, SignalId } from "@/domain/rubric";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { changeRole } from "@/services/access";
import { makeTestDb } from "./db";
import { mount, words, elements } from "./drive";

/**
 * A card that was drawn for the first review is sent after the contributor
 * has asked for the one re-review. The page keeps its list until it is empty,
 * so that card still says "Awaiting review". Its answers belong to the first
 * round, which is decided: they must not become the re-review, which is final.
 *
 * The real /review page, the real queue and the real route; only the database
 * and the decision ledger (the in-memory fake) are swapped.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, ledger: undefined as unknown }));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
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
const { default: ReviewPage } = await import("@/app/(workspace)/review/page");
const { ReviewQueue } = await import("@/components/review-queue");
const { ReviewCard } = await import("@/components/review-card");
const { requestAppeal } = await import("@/services/review");
const { encodeSession } = await import("@/lib/session");

const ORIGIN = "https://proofwork.test";
const CONTRIBUTOR = Keypair.random().publicKey();
let ANNA: string;
let BEN: string;
let conn: Db;
let close: () => Promise<void>;
/** The answer of the next request is lost on its way back. */
let lose = false;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  world.ledger = new FakeDecisionLedger();
  lose = false;
  ANNA = Keypair.random().publicKey();
  BEN = Keypair.random().publicKey();
  for (const pubkey of [ANNA, BEN]) await changeRole({ pubkey, role: "reviewer", action: "grant" }, { via: "script" }, conn);
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "camp-1",
    title: "Try Proofwork",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    fundedAt: new Date(),
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: Keypair.random().publicKey(),
    disputeResolverPubkey: Keypair.random().publicKey(),
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1aaaaaa", campaignId: "cmp_1", contributorPubkey: CONTRIBUTOR, workUrl: "https://x.com/a/status/1841200000000000001" });
  vi.stubGlobal("fetch", async (path: string, init: RequestInit) => {
    const res = await POST(new Request(`${ORIGIN}${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), origin: ORIGIN } }));
    if (lose) throw new TypeError("Load failed");
    return res;
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await close();
});

const signIn = (pubkey: string) => world.jar.set("pw_session", encodeSession(pubkey));

interface Card {
  item: ReviewItem;
  draft: Draft;
  error: string | null;
  onSignal: (id: SignalId, value: boolean) => void;
  onDraft: (next: Draft) => void;
  onRecord: () => void;
}
const cardOf = (tree: unknown): Card | null => {
  if (Array.isArray(tree)) return tree.map(cardOf).find((c) => c !== null) ?? null;
  if (!isValidElement<{ children?: unknown }>(tree)) return null;
  return tree.type === ReviewCard ? (tree.props as unknown as Card) : cardOf(tree.props.children);
};
function propsOf(node: unknown): Parameters<typeof ReviewQueue>[0] | null {
  if (Array.isArray(node)) return node.map(propsOf).find((p) => p !== null) ?? null;
  if (!isValidElement<{ children?: unknown }>(node)) return null;
  return node.type === ReviewQueue ? (node.props as Parameters<typeof ReviewQueue>[0]) : propsOf(node.props.children);
}

/** A tab with /review open for this reviewer, as the server drew it now. */
async function openReview(pubkey: string) {
  signIn(pubkey);
  const props = propsOf(await ReviewPage());
  if (!props) throw new Error("no queue");
  const draw = mount(ReviewQueue, props);
  return {
    draw,
    async record(no: SignalId[], reason: ReasonCode | "", note: string): Promise<void> {
      signIn(pubkey);
      const card = () => {
        const c = cardOf(draw());
        if (!c) throw new Error("no card on screen");
        return c;
      };
      for (const id of ["account_genuine", "content_original", "task_done", "follows_brief", "single_account", "not_spam"] as const) card().onSignal(id, !no.includes(id));
      card().onDraft({ ...card().draft, note });
      if (reason) card().onDraft({ ...card().draft, reason });
      card().onRecord();
      await vi.waitFor(() => {
        const after = cardOf(draw());
        if (after && !after.error && !elements(draw()).some((p) => p["role"] === "status")) throw new Error("still recording");
      });
    },
  };
}
const FAILED: SignalId[] = ["task_done", "follows_brief", "content_original"];
const rounds = () => conn.select({ by: decisions.reviewerPubkey, outcome: decisions.outcome, key: decisions.ledgerKey, note: decisions.note }).from(decisions).where(eq(decisions.submissionId, "sub_1")).orderBy(asc(decisions.decidedAt));
const status = async () => (await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]?.status;

it("another reviewer's open card for the first review does not become the re-review", async () => {
  const ben = await openReview(BEN);
  const anna = await openReview(ANNA);
  await anna.record(FAILED, "R03_TASK", "Shows no use of the product.");
  await requestAppeal("sub_1", { pubkey: CONTRIBUTOR }, conn);

  // Ben's page has not asked the server since: his card says nothing of a first decision or a re-review.
  const card = cardOf(ben.draw());
  expect(card?.item).toMatchObject({ status: "pending", priorDecision: null });
  await ben.record(FAILED, "R03_TASK", "Nothing here says it was tried.");

  expect(await rounds()).toEqual([{ by: ANNA, outcome: "FAIL", key: "pw:s1aaaaaa", note: "Shows no use of the product." }]);
  expect(await status()).toBe("appealed");
  // And the reviewer is told why, instead of a receipt.
  expect(words(ben.draw())).toContain("Already decided");
});

it("the same reviewer who is told 'Record it again: if it was, the card says so' does not use up the re-review", async () => {
  const anna = await openReview(ANNA);
  lose = true;
  await anna.record(FAILED, "R03_TASK", "Shows no use of the product.");
  expect(cardOf(anna.draw())?.error).toBe("Proofwork did not answer, so this decision may or may not be recorded. Record it again: if it was, the card says so.");
  expect(await rounds()).toHaveLength(1);
  await requestAppeal("sub_1", { pubkey: CONTRIBUTOR }, conn);

  lose = false;
  await anna.record(FAILED, "R03_TASK", "Shows no use of the product.");
  expect(await rounds()).toHaveLength(1);
  expect(await status()).toBe("appealed");
  expect(words(anna.draw())).toContain("already recorded");
});
