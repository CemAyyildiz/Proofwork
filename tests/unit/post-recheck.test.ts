import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisionIntents, decisions, payouts, roleGrants, submissions, xAccounts } from "@/db/schema";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { RUBRIC_VERSION } from "@/domain/rubric";
import { canonicalJson, type DecisionRecord } from "@/ledger/canonical";
import type { DecisionLedger, DecisionTxStatus, SignedDecision } from "@/ledger/decision-ledger";
import { FakeX } from "@/x/fake";
import { makeTestDb } from "./db";

/**
 * The post re-check at the decision points (story 1): PASS, the queue, the
 * appeal, resubmission after a removed post, and what the public and the
 * contributor see of a removed post.
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown }));

vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/wallet/kit", () => ({
  signTransaction: async () => "",
  login: async () => undefined,
  logout: async () => undefined,
  WalletCancelled: class WalletCancelled extends Error {},
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  for (const name of ["X_CLIENT_ID", "X_CLIENT_SECRET", "X_REDIRECT_URI", "X_BEARER_TOKEN"]) vi.stubEnv(name, "");
});

const { decide, decideSchema, requestAppeal, reviewQueue } = await import("@/services/review");
const { checkSubmissionPost } = await import("@/services/post-check");
const { createSubmission, mySubmission, publicCampaign } = await import("@/services/submission");
const { mySubmissions } = await import("@/services/my-submissions");
const { default: VerifyPage } = await import("@/app/(public)/verify/[id]/page");
const { SubmissionPanel } = await import("@/components/site/submission-panel");
const { SubmissionsList } = await import("@/components/profile/submissions-list");
const { ReviewCard } = await import("@/components/review-card");
const { emptyDraft } = await import("@/components/review-state");

/** Lands every record it is given. */
class FakeLedger implements DecisionLedger {
  readonly signed: DecisionRecord[] = [];
  async serialize<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }
  async sign(record: DecisionRecord): Promise<SignedDecision> {
    this.signed.push(record);
    return { txHash: `tx_${this.signed.length}`, envelopeXdr: "env", expiresAt: new Date(Date.now() + 60_000) };
  }
  async submit(): Promise<void> {}
  async status(): Promise<DecisionTxStatus> {
    return "success";
  }
}

const REVIEWER = { pubkey: "G_REVIEWER" };
const CONTRIBUTOR = { pubkey: Keypair.random().publicKey() };
const X_USER = "111";
const POST = "1001";
const NEW_POST = "1002";
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const SPAM = { ...ALL_PASS, not_spam: false, content_original: false, follows_brief: false };

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;
let ledger: FakeLedger;
const reader = (id: string) => x.postAuthor(id);

const body = (signals = ALL_PASS, reasonCode = "R00_PASS") => decideSchema.parse({ submissionId: "sub_1", signals, reasonCode, note: "Looks fine", secondsTotal: 30 });
const pass = () => decide(body(), REVIEWER, ledger, conn, {}, reader);
const fail = () => decide(body(SPAM, "R06_SPAM"), REVIEWER, ledger, conn, {}, reader);
const sub = async (id = "sub_1") => (await conn.select().from(submissions).where(eq(submissions.id, id)))[0];
/** The first not-found, recorded long enough ago that the next one is final. */
const missingLongAgo = () => conn.update(submissions).set({ postMissingAt: new Date(Date.now() - POST_RECHECK_MS - 1000) }).where(eq(submissions.id, "sub_1"));

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  ledger = new FakeLedger();
  x = new FakeX();
  x.addPost(POST, X_USER);
  x.addPost(NEW_POST, X_USER);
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
  await conn.insert(submissions).values({
    id: "sub_1",
    shortId: "abc123",
    campaignId: "cmp_1",
    contributorPubkey: CONTRIBUTOR.pubkey,
    workUrl: `https://x.com/deniz/status/${POST}`,
    postId: POST,
  });
  await conn.insert(roleGrants).values({ pubkey: REVIEWER.pubkey, role: "reviewer" });
  await conn.insert(xAccounts).values({ pubkey: CONTRIBUTOR.pubkey, xUserId: X_USER });
});

afterEach(async () => {
  await close();
});

describe("PASS re-checks the post", () => {
  it("a live post: the decision proceeds, the check is recorded and a stale missing mark is cleared", async () => {
    await conn.update(submissions).set({ postMissingAt: new Date(Date.now() - 60_000) }).where(eq(submissions.id, "sub_1"));
    const d = await pass();
    expect(d.outcome).toBe("PASS");
    const s = await sub();
    expect(s).toMatchObject({ status: "decided", postMissingAt: null, postRemovedAt: null });
    expect(s?.postCheckedAt).toBeInstanceOf(Date);
    expect(x.lookedUp).toEqual([POST]);
  });

  it("a first not-found refuses the PASS, marks the post missing and signs nothing", async () => {
    x.removePost(POST);
    await expect(pass()).rejects.toMatchObject({ code: "CONFLICT", message: "Post not found on X. Try again after 10 minutes." });
    const s = await sub();
    expect(s?.postMissingAt).toBeInstanceOf(Date);
    expect(s).toMatchObject({ status: "pending", postRemovedAt: null });
    expect(ledger.signed).toEqual([]);
    expect(await conn.select().from(decisionIntents)).toEqual([]);
  });

  it("a second not-found 10 minutes later removes the post and rejects the submission", async () => {
    x.removePost(POST);
    await missingLongAgo();
    await expect(pass()).rejects.toMatchObject({ code: "CONFLICT", message: "Post deleted on X" });
    const s = await sub();
    expect(s?.postRemovedAt).toBeInstanceOf(Date);
    expect(s?.status).toBe("rejected");
    expect(ledger.signed).toEqual([]);
    expect(await conn.select().from(decisions)).toEqual([]);
  });

  it("a repost cannot pass: the card is told why, nothing is signed, and a FAIL still goes through", async () => {
    x.addRepost(POST, X_USER);
    await expect(pass()).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "post_repost" } });
    expect(ledger.signed).toEqual([]);
    expect(await conn.select().from(decisionIntents)).toEqual([]);
    expect(await sub()).toMatchObject({ status: "pending", postMissingAt: null, postRemovedAt: null });
    await expect(fail()).resolves.toMatchObject({ outcome: "FAIL" });
  });

  it("X down: nothing changes and the PASS is refused with a retry message", async () => {
    await conn.update(submissions).set({ postMissingAt: new Date(Date.now() - 60_000) }).where(eq(submissions.id, "sub_1"));
    const before = await sub();
    x.failPosts();
    await expect(pass()).rejects.toMatchObject({ code: "X", message: "couldn't check the post with X, try again" });
    expect(await sub()).toEqual(before);
    expect(ledger.signed).toEqual([]);
  });

  it("a held PASS intent is resumed without asking X, even when the post is gone", async () => {
    const record: DecisionRecord = {
      v: 2,
      rubric: RUBRIC_VERSION,
      submission: "abc123",
      campaign: "camp-1",
      reviewer: REVIEWER.pubkey,
      outcome: "PASS",
      reason: "R00_PASS",
      signals: ALL_PASS,
      appealOf: null,
      decidedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    };
    // A commit whose answer was lost: signed, sent, landed, never stored.
    await conn.insert(decisionIntents).values({
      submissionId: "sub_1",
      reviewerPubkey: REVIEWER.pubkey,
      canonicalJson: canonicalJson(record),
      input: { note: "Looks fine", appealOf: null, secondsTotal: 30, secondsPerSignal: {}, sharedFundingCount: null },
      txHash: "tx_landed",
      envelopeXdr: "env",
      envelopeExpiresAt: new Date(Date.now() - 60_000),
      createdAt: new Date(Date.now() - 5 * 60_000),
    });
    x.removePost(POST);
    await missingLongAgo();
    const d = await pass();
    expect(d).toMatchObject({ outcome: "PASS", txHash: "tx_landed" });
    expect(x.lookedUp).toEqual([]);
    expect(ledger.signed).toEqual([]);
    expect(await conn.select().from(decisionIntents)).toEqual([]);
    expect(await sub()).toMatchObject({ status: "decided", postRemovedAt: null });
  });

  it("a FAIL makes no X call", async () => {
    x.failPosts();
    const d = await fail();
    expect(d.outcome).toBe("FAIL");
    expect(x.lookedUp).toEqual([]);
  });
});

describe("review queue", () => {
  it("flags a missing post and leaves a removed one out", async () => {
    const since = new Date(Date.now() - 60_000);
    await conn.update(submissions).set({ postMissingAt: since }).where(eq(submissions.id, "sub_1"));
    expect((await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).map((q) => [q.submissionId, q.postMissingSince])).toEqual([["sub_1", since]]);
    await conn.update(submissions).set({ postRemovedAt: new Date() }).where(eq(submissions.id, "sub_1"));
    expect(await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).toEqual([]);
  });
});

describe("a protected or suspended author", () => {
  const HIDDEN_MESSAGE = "Post not visible on X (protected or suspended account)";

  it("refuses the PASS with its own message, marks the post hidden, signs nothing, and never removes it", async () => {
    x.hidePost(POST);
    // A first not-found long ago: a deletion would now be final, a hidden answer is not.
    await missingLongAgo();
    for (let i = 0; i < 3; i++) await expect(pass()).rejects.toMatchObject({ code: "CONFLICT", message: HIDDEN_MESSAGE });
    const s = await sub();
    expect(s?.postHiddenAt).toBeInstanceOf(Date);
    // The earlier not-found is kept for a later deletion, but a hidden answer never completes one.
    expect(s?.postMissingAt).toBeInstanceOf(Date);
    expect(s).toMatchObject({ status: "pending", postRemovedAt: null, withdrawnAt: null });
    expect(ledger.signed).toEqual([]);
    expect(await conn.select().from(decisionIntents)).toEqual([]);
  });

  it("a FAIL is still recorded while the post is hidden", async () => {
    x.hidePost(POST);
    expect((await fail()).outcome).toBe("FAIL");
  });

  it("once the account is visible again the PASS goes through and the mark is cleared", async () => {
    x.hidePost(POST);
    await expect(pass()).rejects.toMatchObject({ message: HIDDEN_MESSAGE });
    x.showPost(POST);
    expect((await pass()).outcome).toBe("PASS");
    expect(await sub()).toMatchObject({ status: "decided", postHiddenAt: null });
  });

  it("the contributor is told on the campaign page and in My submissions what the post is kept from, and the link stays", async () => {
    const list = async () => renderToStaticMarkup(createElement(SubmissionsList, { rows: await mySubmissions(CONTRIBUTOR.pubkey, conn) }));
    const render = async () => {
      const c = await publicCampaign("camp-1", conn);
      const mine = await mySubmission("cmp_1", CONTRIBUTOR.pubkey, conn);
      if (!c) throw new Error("campaign missing");
      return renderToStaticMarkup(
        createElement(SubmissionPanel, { c, stage: "open", signedIn: true, pubkey: CONTRIBUTOR.pubkey, mine, xConnected: true, xAvailable: true, xNote: null }),
      );
    };
    expect(await render()).not.toContain(HIDDEN_MESSAGE);
    expect(await list()).not.toContain(HIDDEN_MESSAGE);
    await conn.update(submissions).set({ postHiddenAt: new Date() }).where(eq(submissions.id, "sub_1"));
    const html = await render();
    expect(html).toContain(`${HIDDEN_MESSAGE}. It cannot pass a review until X shows it again.`);
    expect(await list()).toContain(`${HIDDEN_MESSAGE}. It cannot pass a review until X shows it again.`);
    expect(html).toContain(`status/${POST}`);
    // Passed since, and protected again: this campaign pays every pass, once X shows the post.
    await conn.update(submissions).set({ postHiddenAt: null }).where(eq(submissions.id, "sub_1"));
    await pass();
    await conn.update(submissions).set({ postHiddenAt: new Date() }).where(eq(submissions.id, "sub_1"));
    for (const page of [await render(), await list()]) expect(page).toContain(`${HIDDEN_MESSAGE}. It cannot be paid until X shows it again.`);
    // A payout that exists is released without asking X.
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", milestoneIndex: 1, amount: "5", status: "approved" });
    for (const page of [await render(), await list()]) expect(page).not.toContain(HIDDEN_MESSAGE);
  });

  it("the queue keeps the item and flags it hidden, and the card says why", async () => {
    const since = new Date(Date.now() - 60_000);
    await conn.update(submissions).set({ postHiddenAt: since }).where(eq(submissions.id, "sub_1"));
    const [q] = await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set());
    expect(q).toMatchObject({ submissionId: "sub_1", postHiddenSince: since, postMissingSince: null });
    if (!q) throw new Error("queue is empty");
    const html = renderToStaticMarkup(
      createElement(ReviewCard, {
        item: {
          ...q,
          submittedAt: q.submittedAt.toISOString(),
          postedAt: q.postedAt?.toISOString() ?? null,
          campaign: { ...q.campaign, deadlineAt: q.campaign.deadlineAt.toISOString(), createdAt: q.campaign.createdAt.toISOString() },
          priorDecision: null,
          postMissingSince: null,
          postHiddenSince: since.toISOString(),
        },
        draft: emptyDraft(),
        now: Date.now(),
        busy: false,
        error: null,
        onSignal: () => undefined,
        onDraft: () => undefined,
        onRecord: () => undefined,
      }),
    );
    expect(html).toContain(HIDDEN_MESSAGE);
    expect(html).not.toContain("Post not found on X");
  });
});

describe("appeal", () => {
  it("is refused on a FAIL whose post was later removed", async () => {
    await fail();
    await conn.update(submissions).set({ postRemovedAt: new Date() }).where(eq(submissions.id, "sub_1"));
    await expect(requestAppeal("sub_1", CONTRIBUTOR, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "post was removed from X" });
    expect((await sub())?.status).toBe("rejected");
  });
});

describe("after a removed post", () => {
  const resubmit = () =>
    createSubmission(
      { campaignSlug: "camp-1", workUrl: `https://x.com/deniz/status/${NEW_POST}` },
      CONTRIBUTOR,
      conn,
      async () => true,
      async () => null,
      reader,
    );

  async function removeFirst(): Promise<void> {
    x.removePost(POST);
    await missingLongAgo();
    await expect(pass()).rejects.toMatchObject({ message: "Post deleted on X" });
  }

  it("a live submission still blocks a second one", async () => {
    await expect(resubmit()).rejects.toMatchObject({ code: "CONFLICT", message: "you already submitted to this campaign" });
  });

  it("a FAIL whose post was later removed keeps the wallet's place: no retry after a FAIL", async () => {
    await fail();
    await conn.update(submissions).set({ postCheckedAt: new Date(), postMissingAt: new Date(Date.now() - POST_RECHECK_MS - 1000) }).where(eq(submissions.id, "sub_1"));
    x.removePost(POST);
    expect(await checkSubmissionPost("sub_1", reader, conn)).toBe("removed");
    expect(await sub()).toMatchObject({ status: "rejected", withdrawnAt: null });
    await expect(resubmit()).rejects.toMatchObject({ code: "CONFLICT", message: "you already submitted to this campaign" });
  });

  it("a paid row whose post was later removed keeps the wallet's place: no second payout", async () => {
    await conn.update(submissions).set({ status: "paid", postMissingAt: new Date(Date.now() - POST_RECHECK_MS - 1000) }).where(eq(submissions.id, "sub_1"));
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", milestoneIndex: 1, amount: "5", status: "released", releaseTxHash: "a".repeat(64), releasedAt: new Date() });
    x.removePost(POST);
    expect(await checkSubmissionPost("sub_1", reader, conn)).toBe("removed");
    expect(await sub()).toMatchObject({ status: "paid", withdrawnAt: null });
    await expect(resubmit()).rejects.toMatchObject({ code: "CONFLICT", message: "you already submitted to this campaign" });
  });

  it("the resubmitted row is not linked to the wallet's own withdrawn row, and a withdrawn row links nobody", async () => {
    const SOURCE = Keypair.random().publicKey();
    await conn.update(submissions).set({ fundingSource: SOURCE }).where(eq(submissions.id, "sub_1"));
    const other = Keypair.random().publicKey();
    await conn.insert(submissions).values({ id: "sub_o", shortId: "oth123", campaignId: "cmp_1", contributorPubkey: other, workUrl: "https://x.com/o/status/3003", postId: "3003", fundingSource: SOURCE });
    await removeFirst();
    const fresh = await createSubmission(
      { campaignSlug: "camp-1", workUrl: `https://x.com/deniz/status/${NEW_POST}` },
      CONTRIBUTOR,
      conn,
      async () => true,
      async () => SOURCE,
      reader,
    );
    const counts = new Map((await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).map((q) => [q.submissionId, q.sharedFundingCount]));
    // Each is linked to the other wallet only: the withdrawn row counts for neither.
    expect(counts.get(fresh.id)).toBe(1);
    expect(counts.get("sub_o")).toBe(1);
  });

  it("the contributor submits a new post: both rows exist, only the new one live, and it is the one shown", async () => {
    await removeFirst();
    const fresh = await resubmit();
    const rows = await conn.select().from(submissions).where(eq(submissions.campaignId, "cmp_1"));
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.postRemovedAt === null).map((r) => r.id)).toEqual([fresh.id]);
    expect(rows.find((r) => r.id === "sub_1")?.withdrawnAt).toBeInstanceOf(Date);
    expect((await mySubmission("cmp_1", CONTRIBUTOR.pubkey, conn))?.submission.id).toBe(fresh.id);
    // The removed post stays taken.
    await expect(
      createSubmission({ campaignSlug: "camp-1", workUrl: `https://x.com/deniz/status/${POST}` }, { pubkey: Keypair.random().publicKey() }, conn, async () => true, async () => null, reader),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("/verify shows no link to the removed post", async () => {
    const d = await fail();
    const render = async () => renderToStaticMarkup((await VerifyPage({ params: Promise.resolve({ id: d.id }) })) as ReactElement);
    expect(await render()).toContain(`href="https://x.com/deniz/status/${POST}"`);
    await conn.update(submissions).set({ postRemovedAt: new Date() }).where(eq(submissions.id, "sub_1"));
    const html = await render();
    expect(html).not.toContain(`status/${POST}`);
    expect(html).toContain("Post removed from X");
  });

  describe("the contributor's panel", () => {
    async function panel(open: boolean): Promise<string> {
      const c = await publicCampaign("camp-1", conn);
      const mine = await mySubmission("cmp_1", CONTRIBUTOR.pubkey, conn);
      if (!c) throw new Error("campaign missing");
      return renderToStaticMarkup(
        createElement(SubmissionPanel, {
          c,
          stage: open ? "open" : "ended",
          signedIn: true,
          pubkey: CONTRIBUTOR.pubkey,
          mine,
          xConnected: true,
          xAvailable: true,
          xNote: null,
        }),
      );
    }

    it("open campaign: the removal notice, then the submit flow", async () => {
      await removeFirst();
      const html = await panel(true);
      expect(html).toContain("Your post was removed from X on");
      expect(html).toContain("Submit a new post");
      expect(html).not.toContain(`status/${POST}`);
    });

    it("a removed post with a payout keeps its timeline: no resubmit, no link", async () => {
      await conn.update(submissions).set({ status: "decided", postRemovedAt: new Date() }).where(eq(submissions.id, "sub_1"));
      await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", milestoneIndex: 1, amount: "5", status: "approved" });
      const html = await panel(true);
      expect(html).toContain("Your submission");
      expect(html).toContain("Your post was removed from X on");
      expect(html).not.toContain("Submit a new post");
      expect(html).not.toContain(`status/${POST}`);
    });

    it("campaign not open: the notice only", async () => {
      await removeFirst();
      const html = await panel(false);
      expect(html).toContain("Your post was removed from X on");
      expect(html).not.toContain("Submit a new post");
      expect(html).not.toContain(`status/${POST}`);
    });
  });
});
