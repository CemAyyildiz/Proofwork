import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, roleGrants, submissions } from "@/db/schema";
import { commitResult, type CommitResult, type ReviewItem } from "@/components/review-state";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { changeRole } from "@/services/access";
import { makeTestDb } from "./db";

/**
 * POST /api/review and the /review page through their real handlers, with a
 * signed session cookie. Only the database and the decision ledger (the
 * in-memory fake) are swapped.
 */
const world = vi.hoisted(() => ({
  jar: new Map<string, string>(),
  conn: undefined as unknown,
  ledger: undefined as unknown,
  /** What X answers about any post; unset, it finds it. */
  post: undefined as unknown,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
  }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
vi.mock("@/x", () => ({ getX: () => ({ postAuthor: async () => world.post ?? { found: true, authorId: "x", latestId: null } }) }));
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
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const { POST } = await import("@/app/api/review/route");
const { default: ReviewPage } = await import("@/app/(workspace)/review/page");
const { ReviewQueue } = await import("@/components/review-queue");
const { QUEUE_LIMIT } = await import("@/services/review");
const { encodeSession } = await import("@/lib/session");

const ORIGIN = "https://proofwork.test";
const CAMPAIGN = "cmp_1";
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const THREE_FAIL = { ...ALL_PASS, content_original: false, task_done: false, not_spam: false };

let conn: Db;
let close: () => Promise<void>;
let ledger: FakeDecisionLedger;
/** Fresh keys per test, so the in-memory rate limiter starts empty for each. */
let REVIEWER: string;
let STRANGER: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  ledger = new FakeDecisionLedger();
  world.ledger = ledger;
  world.post = undefined;
  REVIEWER = Keypair.random().publicKey();
  STRANGER = Keypair.random().publicKey();
  await changeRole({ pubkey: REVIEWER, role: "reviewer", action: "grant" }, { via: "script" }, conn);
  await conn.insert(campaigns).values({
    id: CAMPAIGN,
    slug: "camp-1",
    title: "Try Proofwork on testnet",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    funderPubkey: Keypair.random().publicKey(),
    disputeResolverPubkey: Keypair.random().publicKey(),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

const signIn = (pubkey: string) => world.jar.set("pw_session", encodeSession(pubkey));

/** A pending submission from a fresh contributor wallet. */
async function submission(id: string, shortId: string): Promise<void> {
  await conn.insert(submissions).values({ id, shortId, campaignId: CAMPAIGN, contributorPubkey: Keypair.random().publicKey(), workUrl: `https://x.com/a/status/${id.replace(/\D/g, "")}` });
}

/** A recorded decision on a submission, written straight to the table. */
async function decided(id: string, shortId: string): Promise<void> {
  await submission(id, shortId);
  await conn.update(submissions).set({ status: "decided" }).where(eq(submissions.id, id));
  await conn.insert(decisions).values({
    id: `dec_${id}`,
    submissionId: id,
    reviewerPubkey: REVIEWER,
    outcome: "PASS",
    reasonCode: "R00_PASS",
    signals: ALL_PASS,
    note: "ok, real task",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:${shortId}`,
  });
}

const body = (over: Record<string, unknown> = {}) => ({
  submissionId: "sub_1",
  signals: ALL_PASS,
  reasonCode: "R00_PASS",
  note: "ok, real task",
  secondsTotal: 30,
  secondsPerSignal: {},
  sharedFundingCount: 0,
  ...over,
});

const send = (payload: unknown) =>
  POST(new Request(`${ORIGIN}/api/review`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(payload) }));

const page = async () => renderToStaticMarkup((await ReviewPage()) as ReactElement);
/** The props of the first `type` element in what a page returns, before it is rendered. */
function propsOf<P>(node: unknown, type: (props: P) => unknown): P | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = propsOf(child, type);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement<{ children?: unknown }>(node)) return null;
  return node.type === type ? (node.props as P) : propsOf(node.props.children, type);
}
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("POST /api/review", () => {
  it("records a decision and answers with its on-chain reference", async () => {
    await submission("sub_1", "s1aaaaaa");
    signIn(REVIEWER);
    const res = await send(body());
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(["id", "ledgerKey", "outcome", "reasonCode", "resumed", "txHash"]);
    expect(json).toMatchObject({ outcome: "PASS", reasonCode: "R00_PASS", ledgerKey: "pw:s1aaaaaa", resumed: false });
    expect(json["txHash"]).toBe(ledger.commits[0]?.txHash);
    expect(json["txHash"]).toMatch(/^fake_/);
    const stored = await conn.select().from(decisions).where(eq(decisions.id, String(json["id"])));
    expect(stored[0]).toMatchObject({ reviewerPubkey: REVIEWER, txHash: json["txHash"] });
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]?.status).toBe("decided");
  });

  it.each([
    ["a note under 3 characters", body({ note: "ok" })],
    ["a FAIL without a failed-signal reason", body({ signals: THREE_FAIL, reasonCode: "R00_PASS" })],
    ["a PASS with a fail reason", body({ reasonCode: "R03_TASK" })],
    ["no signals", body({ signals: undefined })],
  ])("answers 400 for %s and commits nothing", async (_name, payload) => {
    await submission("sub_1", "s1aaaaaa");
    signIn(REVIEWER);
    const res = await send(payload);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "VALIDATION" });
    expect(ledger.commits).toHaveLength(0);
    expect(await conn.select().from(decisions)).toHaveLength(0);
  });

  it("answers 401 signed out and 403 for a wallet without the reviewer role", async () => {
    await submission("sub_1", "s1aaaaaa");
    expect((await send(body())).status).toBe(401);
    signIn(STRANGER);
    const res = await send(body());
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "FORBIDDEN" });
    expect(ledger.commits).toHaveLength(0);
  });

  it("accepts a reviewer scoped to the submission's campaign, and refuses one scoped to another", async () => {
    await submission("sub_1", "s1aaaaaa");
    await conn.insert(roleGrants).values({ pubkey: STRANGER, role: "reviewer", campaignId: CAMPAIGN });
    signIn(STRANGER);
    const res = await send(body());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ outcome: "PASS", ledgerKey: "pw:s1aaaaaa" });
    expect(ledger.commits).toHaveLength(1);

    // Scoped to another campaign: past the route's gate, refused by `decide`.
    const elsewhere = Keypair.random().publicKey();
    await conn.insert(campaigns).values({
      id: "cmp_2",
      slug: "camp-2",
      title: "Another campaign",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: Keypair.random().publicKey(),
      disputeResolverPubkey: Keypair.random().publicKey(),
    });
    await conn.insert(roleGrants).values({ pubkey: elsewhere, role: "reviewer", campaignId: "cmp_2" });
    await submission("sub_2", "s2bbbbbb");
    signIn(elsewhere);
    const refused = await send(body({ submissionId: "sub_2" }));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "FORBIDDEN", message: "requires reviewer role" });
    expect(ledger.commits).toHaveLength(1);
  });

  it("answers 409 for a submission that was already decided, and commits once", async () => {
    await submission("sub_1", "s1aaaaaa");
    signIn(REVIEWER);
    expect((await send(body())).status).toBe(200);
    const again = await send(body({ signals: THREE_FAIL, reasonCode: "R03_TASK", note: "Tell us one thing you tried." }));
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "CONFLICT" });
    expect(ledger.commits).toHaveLength(1);
    expect(await conn.select().from(decisions)).toHaveLength(1);
  });

  it("is rate limited per session wallet: the 121st call in ten minutes answers 429", async () => {
    signIn(REVIEWER);
    const statuses: number[] = [];
    // No such submission: each call is counted, then refused without touching the ledger.
    for (let i = 0; i < 121; i++) statuses.push((await send(body({ submissionId: "sub_missing" }))).status);
    expect(statuses.slice(0, 120)).toEqual(Array<number>(120).fill(404));
    expect(statuses[120]).toBe(429);
    // Another wallet's count is its own.
    await submission("sub_1", "s1aaaaaa");
    const other = Keypair.random().publicKey();
    await changeRole({ pubkey: other, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    signIn(other);
    expect((await send(body())).status).toBe(200);
  });

  it("counts a wallet without the role too: 120 refusals, then 429", async () => {
    signIn(STRANGER);
    const statuses: number[] = [];
    for (let i = 0; i < 121; i++) statuses.push((await send(body())).status);
    expect(statuses.slice(0, 120)).toEqual(Array<number>(120).fill(403));
    expect(statuses[120]).toBe(429);
    expect(ledger.commits).toHaveLength(0);
  });
});

describe("a reviewer's note, which anybody reads on the decision's page", () => {
  beforeEach(async () => {
    await submission("sub_1", "s1aaaaaa");
    signIn(REVIEWER);
  });

  it("holds no character that nobody sees or that turns the text around", async () => {
    for (const note of ["real task \u202Etnemyap on", "fine\u200B\u2060 work", "\u2800\u2800\u2800\u2800"]) {
      const res = await send(body({ note }));
      expect([note, res.status, (await res.json()) as unknown]).toMatchObject([note, 400, { details: { issues: [{ path: ["note"], message: expect.stringContaining("invisible character") }] } }]);
    }
    expect(ledger.commits).toHaveLength(0);
  });

  it("keeps lines, emoji and the letters of any script", async () => {
    expect((await send(body({ note: "  Two lines,\r\none tab\there 👩‍💻\nTeşekkürler, धन्यवाद \n" }))).status).toBe(200);
    expect((await conn.select().from(decisions))[0]?.note).toBe("Two lines,\none tab here 👩‍💻\nTeşekkürler, धन्यवाद");
  });
});

describe("the review card on what POST /api/review really answers", () => {
  /** Sends a decision on sub_1 through the route and reads the answer as the card does. */
  async function card(over: Record<string, unknown> = {}): Promise<CommitResult> {
    const res = await send(body(over));
    const item: ReviewItem = {
      submissionId: "sub_1",
      shortId: "s1aaaaaa",
      workUrl: "https://x.com/a/status/1",
      submittedAt: "2026-10-12T10:00:00.000Z",
      status: "pending",
      postedAt: null,
      campaign: { id: CAMPAIGN, slug: "camp-1", title: "Title", brief: "brief", deadlineAt: "2026-10-20T18:00:00.000Z", createdAt: "2026-10-10T10:00:00.000Z" },
      priorDecision: null,
      sharedFundingCount: 0,
      funderCreatedWallet: false,
      removedPaidPosts: 0,
      postMissingSince: null,
      postHiddenSince: null,
      postLatestId: null,
      xOtherWallets: 0,
    };
    return commitResult({ status: res.status, body: await res.json() }, item, "R00_PASS");
  }

  beforeEach(async () => {
    await submission("sub_1", "s1aaaaaa");
    signIn(REVIEWER);
  });

  it("a campaign closed meanwhile takes its posts out of the queue", async () => {
    await conn.update(campaigns).set({ closedAt: new Date() }).where(eq(campaigns.id, CAMPAIGN));
    expect(await card()).toEqual({ kind: "left", scope: "campaign", notice: "This campaign is closed. Its submissions left the queue." });
  });

  it("a decided post leaves, and the card says whose decision it was", async () => {
    expect(await card()).toMatchObject({ kind: "recorded" });
    expect(await card()).toMatchObject({ kind: "left", scope: "item", notice: "Your decision on this submission is already recorded. It is in the review log." });
    const other = Keypair.random().publicKey();
    await changeRole({ pubkey: other, role: "reviewer", action: "grant" }, { via: "script" }, conn);
    signIn(other);
    expect(await card()).toMatchObject({ kind: "left", scope: "item", notice: "Already decided by another reviewer. The submission left the queue." });
  });

  it("a post X does not find, does not show, or no longer has", async () => {
    world.post = { found: false };
    expect(await card()).toEqual({ kind: "error", message: "Post not found on X. Try again after 10 minutes.", postMissing: true });
    world.post = { found: false, hidden: true };
    expect(await card()).toMatchObject({ kind: "error", postHidden: true });
    await conn.update(submissions).set({ postHiddenAt: null, postMissingAt: new Date(Date.now() - 3_600_000) }).where(eq(submissions.id, "sub_1"));
    world.post = { found: false };
    expect(await card()).toMatchObject({ kind: "left", scope: "item", notice: "The post was removed from X. The submission left the queue." });
  });

  it.each([
    ["funds", () => conn.update(campaigns).set({ funderPubkey: REVIEWER }), "You fund this campaign or settle its disputes, so you cannot review its submissions."],
    ["settles disputes on", () => conn.update(campaigns).set({ disputeResolverPubkey: REVIEWER }), "You fund this campaign or settle its disputes, so you cannot review its submissions."],
    ["wrote", () => conn.update(submissions).set({ contributorPubkey: REVIEWER }), "You cannot review your own submission."],
    ["entered", () => conn.insert(submissions).values({ id: "sub_own", shortId: "ownentry", campaignId: CAMPAIGN, contributorPubkey: REVIEWER, workUrl: "https://x.com/a/status/2" }), "You entered this campaign, so you cannot review its submissions."],
  ])("a campaign the reviewer %s: the true reason, and its posts leave the queue", async (_name, arrange, why) => {
    await arrange();
    expect(await card()).toEqual({ kind: "left", scope: "campaign", notice: `${why} The campaign's submissions left your queue.` });
  });

  it("a note with a character nobody sees says where it is, and keeps the answers", async () => {
    expect(await card({ note: "The link\u200B works" })).toEqual({
      kind: "error",
      message: "Your note: there is an invisible character after “The link”, often from pasted text. Delete the text at that place and type it again.",
    });
  });

  it("a reviewer who lost the role, everywhere or for this campaign, is told so and keeps the answers", async () => {
    const lost = { kind: "error", message: expect.stringContaining("no longer has the reviewer role") };
    await changeRole({ pubkey: REVIEWER, role: "reviewer", action: "revoke" }, { via: "script" }, conn);
    expect(await card()).toEqual(lost);
    await conn.insert(campaigns).values({
      id: "cmp_2",
      slug: "camp-2",
      title: "Another campaign",
      brief: "A brief long enough to pass validation.",
      rewardAmount: "5",
      budget: "100",
      deadlineAt: new Date(Date.now() + 86_400_000),
      funderPubkey: Keypair.random().publicKey(),
      disputeResolverPubkey: Keypair.random().publicKey(),
    });
    await conn.insert(roleGrants).values({ pubkey: REVIEWER, role: "reviewer", campaignId: "cmp_2" });
    expect(await card()).toEqual(lost);
  });
});

describe("/review page", () => {
  it("asks a signed-out visitor to connect a wallet", async () => {
    const html = await page();
    expect(text(html)).toContain("Connect your Stellar wallet to continue.");
    expect(html).not.toContain("Review queue");
  });

  it("tells a wallet without the reviewer role to ask the operator, and shows no queue", async () => {
    await submission("sub_1", "s1aaaaaa");
    signIn(STRANGER);
    const html = await page();
    expect(text(html)).toContain("Your wallet has no reviewer role.");
    expect(text(html)).toContain("Ask the operator to grant one.");
    expect(html).not.toContain("s1aaaaaa");
    expect(html).not.toContain('aria-label="Rubric"');
  });

  it("lets a campaign-scoped reviewer download that campaign's log, without a queue", async () => {
    await decided("sub_1", "s1aaaaaa");
    await submission("sub_2", "s2bbbbbb");
    await conn.insert(roleGrants).values({ pubkey: STRANGER, role: "reviewer", campaignId: CAMPAIGN });
    signIn(STRANGER);
    const html = await page();
    expect(text(html)).toContain("Your wallet has no reviewer role.");
    expect(text(html)).toContain("You can still download the review logs of the campaigns below.");
    expect(html).toContain(`href="/api/campaigns/${CAMPAIGN}/review-log"`);
    expect(html).not.toContain('aria-label="Rubric"');
  });

  it("shows a reviewer the review logs below the queue", async () => {
    await decided("sub_1", "s1aaaaaa");
    await submission("sub_2", "s2bbbbbb");
    signIn(REVIEWER);
    const html = await page();
    expect(html.match(/aria-label="Rubric"/g)).toHaveLength(1);
    expect(text(html)).toContain("Review logs");
    expect(text(html)).toContain("1 decision");
    expect(html).toContain(`href="/api/campaigns/${CAMPAIGN}/review-log"`);
  });

  it("shows a reviewer one submission at a time, blind", async () => {
    await submission("sub_1", "s1aaaaaa");
    await submission("sub_2", "s2bbbbbb");
    signIn(REVIEWER);
    const html = await page();
    expect(text(html)).toContain("1 of 2 · 1 waiting");
    expect(html.match(/aria-label="Rubric"/g)).toHaveLength(1);
    expect([html.includes("s1aaaaaa"), html.includes("s2bbbbbb")].filter(Boolean)).toHaveLength(1);
    expect(text(html)).toContain("6 questions still to answer.");
    expect(text(html)).toContain("Skip");
    expect(html).not.toMatch(/G[A-Z2-7]{55}/);
    expect(html).not.toMatch(/planted|suspicious/i);
  });

  it("names the post by its ID: the handle in a link is whatever the contributor typed", async () => {
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1aaaaaa", campaignId: CAMPAIGN, contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/SomeoneFamous/status/1841200000000000001" });
    signIn(REVIEWER);
    const html = await page();
    expect(html).not.toContain("SomeoneFamous");
    expect(text(html)).toContain("Post 1841200000000000001");
    expect(html).toContain('href="https://x.com/i/status/1841200000000000001"');
  });

  it("leaves out what the reviewer may not decide: campaigns it funds, settles disputes on or entered", async () => {
    const campaign = async (id: string, over: Partial<typeof campaigns.$inferInsert>) => {
      await conn.insert(campaigns).values({
        id,
        slug: id,
        title: `Campaign ${id}`,
        brief: "A brief long enough to pass validation.",
        rewardAmount: "5",
        budget: "100",
        deadlineAt: new Date(Date.now() + 86_400_000),
        funderPubkey: Keypair.random().publicKey(),
        disputeResolverPubkey: Keypair.random().publicKey(),
        ...over,
      });
      await conn.insert(submissions).values({ id: `sub_${id}`, shortId: `short${id}`, campaignId: id, contributorPubkey: Keypair.random().publicKey(), workUrl: `https://x.com/a/status/${id}` });
    };
    await campaign("901", { funderPubkey: REVIEWER });
    await campaign("902", { disputeResolverPubkey: REVIEWER });
    await campaign("903", {});
    await conn.insert(submissions).values({ id: "sub_own", shortId: "ownentry", campaignId: "903", contributorPubkey: REVIEWER, workUrl: "https://x.com/a/status/904" });
    await campaign("905", {});
    signIn(REVIEWER);
    const html = await page();
    expect(text(html)).toContain("1 of 1 · 0 waiting");
    expect(html).toContain("short905");
  });

  it("sends the brief of a campaign once, however many of its posts wait", async () => {
    await submission("sub_1", "s1aaaaaa");
    await submission("sub_2", "s2bbbbbb");
    await submission("sub_3", "s3cccccc");
    signIn(REVIEWER);
    const items = propsOf(await ReviewPage(), ReviewQueue)?.items ?? [];
    expect(items).toHaveLength(3);
    // React sends an object it has already sent as a reference: one object, one brief.
    expect(new Set(items.map((i) => i.campaign)).size).toBe(1);
    expect(items[0]?.campaign.brief).toBe("A brief long enough to pass validation.");
  });

  it("sends at most QUEUE_LIMIT submissions and says that more follow", async () => {
    const rows = Array.from({ length: QUEUE_LIMIT + 1 }, (_, i) => ({
      id: `sub_${i}`,
      shortId: `s${String(i).padStart(7, "0")}`,
      campaignId: CAMPAIGN,
      contributorPubkey: `G_CONTRIB_${i}`,
      workUrl: `https://x.com/a/status/${1000 + i}`,
    }));
    await conn.insert(submissions).values(rows.slice(0, QUEUE_LIMIT));
    signIn(REVIEWER);
    expect(text(await page())).not.toContain("More are waiting");
    await conn.insert(submissions).values(rows.slice(QUEUE_LIMIT));
    const html = text(await page());
    expect(html).toContain(`1 of ${QUEUE_LIMIT} ·`);
    expect(html).toContain("More are waiting: they follow when these are done.");
  });

  it("shows the empty state when nothing is waiting", async () => {
    signIn(REVIEWER);
    const html = await page();
    expect(text(html)).toContain("Nothing to review.");
    expect(text(html)).toContain("New submissions appear here. Campaigns that have ended come first, then re-reviews; the rest is shuffled.");
  });
});
