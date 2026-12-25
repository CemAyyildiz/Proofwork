import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, submissions } from "@/db/schema";
import { NO_SUBMISSIONS } from "@/domain/campaign-status";
import { canonicalJson, ledgerKey } from "@/ledger/canonical";
import { makeTestDb } from "./db";

/**
 * A reviewer's note may hold line breaks (`plainLines`), and the database and
 * the review log keep them. Every page that shows the note has to show them
 * too, as they do for a brief, a bio and the reason of a block: a list of
 * three points must not run into one sentence.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }), redirect: () => undefined, notFound: () => undefined }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));

const REVIEWER = Keypair.random().publicKey();
const FUNDER = Keypair.random().publicKey();
const NO = { account_genuine: true, content_original: true, task_done: false, follows_brief: false, single_account: true, not_spam: false };
const TYPED = "Two things are missing:\r\n1. a picture of the app\r\n2. your own words";
let conn: Db;
let close: () => Promise<void>;

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  const { decideSchema } = await import("@/services/review");
  const { note } = decideSchema.parse({ submissionId: "sub_1", signals: NO, reasonCode: "R03_TASK", note: TYPED, secondsTotal: 1 });
  const decidedAt = new Date("2026-12-12T10:00:00.000Z");
  const json = canonicalJson({ v: 2, rubric: "v2", submission: "abc123", campaign: "camp-1", reviewer: REVIEWER, outcome: "FAIL", reason: "R03_TASK", signals: NO, appealOf: null, decidedAt: decidedAt.toISOString() });
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "camp-1", title: "Launch week", brief: "A brief long enough to pass validation.", rewardAmount: "5", budget: "100", fundedAt: new Date(),
    deadlineAt: new Date(Date.now() + 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: "G_DR",
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "abc123", campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/deniz/status/1001", postId: "1001", status: "rejected" });
  await conn.insert(decisions).values({
    id: "d1", submissionId: "sub_1", reviewerPubkey: REVIEWER, outcome: "FAIL", reasonCode: "R03_TASK", signals: NO, note, canonicalJson: json,
    decisionHash: createHash("sha256").update(json, "utf8").digest("hex"), ledgerKey: ledgerKey("abc123", false), txHash: "a".repeat(64), decidedAt,
  });
});
afterAll(() => close());

const stored = async () => (await conn.select().from(decisions).where(eq(decisions.id, "d1")))[0]!;

/** The opening tag of the element that holds the note. A browser draws a line break in text only when its style says so. */
function noteTag(html: string): string {
  const at = html.indexOf("Two things are missing:");
  if (at === -1) throw new Error("the note is not on this page");
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", html.lastIndexOf("<", at)) + 1);
}

const PAGES: Array<[name: string, draw: () => Promise<string>]> = [
  [
    "/verify, which anyone can open",
    async () => {
      const { default: VerifyPage } = await import("@/app/(public)/verify/[id]/page");
      return renderToStaticMarkup((await VerifyPage({ params: Promise.resolve({ id: "d1" }) })) as ReactElement);
    },
  ],
  [
    "the contributor's own timeline",
    async () => {
      const { Timeline } = await import("@/components/site/submission-panel");
      const [submission] = await conn.select().from(submissions);
      return renderToStaticMarkup(createElement(Timeline, { mine: { submission: submission!, decisions: [await stored()], payout: null }, campaign: { open: true, prizes: ["5"], closedAt: null, deadlineAt: new Date(Date.now() + 86_400_000) } }));
    },
  ],
  [
    "the funder's board",
    async () => {
      const { SubmissionsBoard } = await import("@/components/workspace/submissions-board");
      const { boardRows } = await import("@/components/workspace/board-rows");
      const [submission] = await conn.select().from(submissions);
      const none = new Map<string, number>();
      const rows = boardRows([{ submission: submission!, latest: await stored(), payout: null }], {
        createdAt: new Date(), now: new Date(), shared: none, xWallets: none, blocked: new Set(), funderBlocked: false, lapsed: new Set(), over: () => false,
      });
      return renderToStaticMarkup(createElement(SubmissionsBoard, { campaignId: "cmp_1", funderPubkey: FUNDER, rows, counts: { ...NO_SUBMISSIONS, total: 1, rejected: 1 }, closed: false, escrow: { budget: "100", reward: "5" } }));
    },
  ],
  [
    "the card of the re-review",
    async () => {
      const { ReviewCard } = await import("@/components/review-card");
      const { emptyDraft } = await import("@/components/review-state");
      const { note } = await stored();
      const at = new Date().toISOString();
      const item = {
        submissionId: "sub_1", shortId: "abc123", workUrl: "https://x.com/deniz/status/1001", submittedAt: at, status: "appealed", postedAt: null,
        campaign: { id: "cmp_1", slug: "camp-1", title: "Launch week", brief: "A brief.", deadlineAt: at, createdAt: at },
        priorDecision: { outcome: "FAIL", reasonCode: "R03_TASK", note }, sharedFundingCount: 0, funderCreatedWallet: false, removedPaidPosts: 0,
        postMissingSince: null, postHiddenSince: null, postLatestId: null, xOtherWallets: 0,
      };
      return renderToStaticMarkup(createElement(ReviewCard, { item, draft: emptyDraft(), now: Date.now(), busy: false, error: null, onSignal: () => undefined, onDraft: () => undefined, onRecord: () => undefined }));
    },
  ],
];

it("the database keeps the lines the reviewer typed", async () => {
  expect((await stored()).note).toBe("Two things are missing:\n1. a picture of the app\n2. your own words");
});

it.each(PAGES)("%s shows the note in the lines the reviewer typed", async (_name, draw) => {
  expect(noteTag(await draw())).toMatch(/whitespace-(pre-line|pre-wrap|break-spaces)/);
});
