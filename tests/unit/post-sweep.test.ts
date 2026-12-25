import { eq } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { ReviewCard } from "@/components/review-card";
import { emptyDraft } from "@/components/review-state";
import { campaigns, decisions, payouts, submissions } from "@/db/schema";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { AppError } from "@/lib/errors";
import { sweepPosts, type PostsStatusReader } from "@/services/post-check";
import { reviewQueue } from "@/services/review";
import { FakeX } from "@/x/fake";
import { asOwner, makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

const T0 = new Date("2026-12-10T10:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const at = (ms: number) => new Date(T0.getTime() + ms);

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;
const reader: PostsStatusReader = (ids) => x.postsStatus(ids);

type Status = "pending" | "decided" | "appealed" | "paid" | "rejected";

/** Submission `n`, post `100n`, live on X unless `onX` is false. */
async function sub(
  n: number,
  opts: { status?: Status; campaign?: string; checked?: Date | null; missing?: Date | null; hidden?: Date | null; removed?: Date | null; onX?: boolean } = {},
): Promise<string> {
  const id = `sub_${n}`;
  const post = `${100 + n}`;
  await conn.insert(submissions).values({
    id,
    shortId: `s${n}`,
    campaignId: opts.campaign ?? "cmp_open",
    contributorPubkey: `G_C${n}`,
    workUrl: `https://x.com/u/status/${post}`,
    postId: post,
    status: opts.status ?? "pending",
    postCheckedAt: opts.checked ?? null,
    postMissingAt: opts.missing ?? null,
    postHiddenAt: opts.hidden ?? null,
    postRemovedAt: opts.removed ?? null,
  });
  if (opts.onX !== false) x.addPost(post, "111");
  return id;
}

async function decide(submissionId: string, decidedAt: Date, outcome: "PASS" | "FAIL" = "PASS"): Promise<void> {
  await conn.insert(decisions).values({
    id: `dec_${submissionId}`,
    submissionId,
    reviewerPubkey: "G_REV",
    outcome,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:${submissionId}`,
    decidedAt,
  });
}

const row = async (id: string) => (await conn.select().from(submissions).where(eq(submissions.id, id)))[0];
/** Every post ID the sweep asked X about, in order. */
const asked = () => x.batches.flat();
const postOf = (n: number) => `${100 + n}`;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  const campaign = {
    title: "Campaign",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: at(7 * DAY),
    fundedAt: at(-DAY),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  };
  await conn.insert(campaigns).values([
    { id: "cmp_open", slug: "open", ...campaign },
    { id: "cmp_closed", slug: "closed", ...campaign, closedAt: at(-DAY) },
  ]);
  x = new FakeX();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

function captureLogs(): () => string {
  const lines: string[] = [];
  const keep = (chunk: unknown) => {
    lines.push(String(chunk));
    return true;
  };
  vi.spyOn(process.stdout, "write").mockImplementation(keep);
  vi.spyOn(process.stderr, "write").mockImplementation(keep);
  return () => lines.join("");
}

describe("sweepPosts: what is due", () => {
  it("an in-flight row of an open campaign: never checked or checked over 60 minutes ago", async () => {
    await sub(1);
    await sub(2, { checked: at(-61 * MIN) });
    await sub(3, { checked: at(-59 * MIN) });
    await sub(4, { status: "decided", checked: at(-61 * MIN) });
    await sub(5, { status: "appealed" });
    await sweepPosts(reader, conn, T0);
    expect(asked().sort()).toEqual([postOf(1), postOf(2), postOf(4), postOf(5)].sort());
  });

  it("an in-flight row of a closed campaign is left to the published pass", async () => {
    await sub(1, { campaign: "cmp_closed" });
    // Passed with no payout on a closed campaign, decided 2 days ago and checked 2 hours ago: not due daily yet.
    const passed = await sub(2, { status: "decided", campaign: "cmp_closed", checked: at(-2 * 60 * MIN) });
    await decide(passed, at(-2 * DAY));
    await sweepPosts(reader, conn, T0);
    expect(x.batches).toEqual([]);
  });

  it("a missing row: every run, whatever its last check", async () => {
    await sub(1, { status: "rejected", missing: at(-5 * MIN), checked: at(-MIN), onX: false });
    await sub(2, { campaign: "cmp_closed", status: "paid", missing: at(-5 * MIN), checked: at(-MIN), onX: false });
    await sweepPosts(reader, conn, T0);
    expect(asked().sort()).toEqual([postOf(1), postOf(2)]);
  });

  it("a decided row: daily while the latest decision is at most 30 days old, weekly after that", async () => {
    const fresh = await sub(1, { status: "rejected", checked: at(-25 * 60 * MIN) });
    await decide(fresh, at(-10 * DAY), "FAIL");
    const freshChecked = await sub(2, { status: "rejected", checked: at(-23 * 60 * MIN) });
    await decide(freshChecked, at(-10 * DAY), "FAIL");
    const old = await sub(3, { status: "paid", campaign: "cmp_closed", checked: at(-8 * DAY) });
    await decide(old, at(-40 * DAY));
    const oldChecked = await sub(4, { status: "paid", campaign: "cmp_closed", checked: at(-6 * DAY) });
    await decide(oldChecked, at(-40 * DAY));
    const never = await sub(5, { status: "paid", campaign: "cmp_closed" });
    await decide(never, at(-90 * DAY));
    await sweepPosts(reader, conn, T0);
    expect(asked().sort()).toEqual([postOf(1), postOf(3), postOf(5)]);
  });

  it("a rejected row without a decision and a removed row are never due", async () => {
    await sub(1, { status: "rejected" });
    await sub(2, { status: "rejected", missing: at(-20 * MIN), removed: at(-5 * MIN), onX: false });
    await sweepPosts(reader, conn, T0);
    expect(x.batches).toEqual([]);
  });

  it("in-flight rows of a campaign whose payout lease is live wait; its other rows and a lapsed lease do not", async () => {
    await conn.update(campaigns).set({ payoutLockToken: "lease_1", payoutLockUntil: at(5 * MIN) }).where(eq(campaigns.id, "cmp_open"));
    await sub(1);
    await sub(2, { status: "decided", missing: at(-20 * MIN), onX: false });
    const failed = await sub(3, { status: "rejected" });
    await decide(failed, at(-DAY), "FAIL");
    await sweepPosts(reader, conn, T0);
    expect(asked()).toEqual([postOf(3)]);
    expect((await row("sub_3"))?.postCheckedAt).toEqual(T0);
    expect((await row("sub_2"))?.status).toBe("decided");

    await conn.update(campaigns).set({ payoutLockUntil: at(-MIN) }).where(eq(campaigns.id, "cmp_open"));
    await sweepPosts(reader, conn, T0);
    expect(x.batches[1]?.sort()).toEqual([postOf(1), postOf(2)]);
  });

  it("over 1000 due: the 1000 least recently checked, never-checked first", async () => {
    const values = Array.from({ length: 1001 }, (_, i) => {
      const n = i + 1;
      const post = `${100 + n}`;
      x.addPost(post, "111");
      // Row 1001 was never checked; the others by age, row 1 the most recent.
      return {
        id: `sub_${n}`,
        shortId: `s${n}`,
        campaignId: "cmp_open",
        contributorPubkey: `G_C${n}`,
        workUrl: `https://x.com/u/status/${post}`,
        postId: post,
        postCheckedAt: n === 1001 ? null : at(-61 * MIN - n * 1000),
      };
    });
    await conn.insert(submissions).values(values);
    const counts = await sweepPosts(reader, conn, T0);
    expect(x.batches).toHaveLength(10);
    expect(asked()).toHaveLength(1000);
    expect(asked()).toContain(postOf(1001));
    expect(asked()).not.toContain(postOf(1));
    expect(counts).toEqual({ checked: 1000, live: 1000, missing: 0, hidden: 0, removed: 0, failed: 0 });
  });
});

describe("sweepPosts: answers", () => {
  it("found: live, checked now, missing cleared", async () => {
    await sub(1, { missing: at(-5 * MIN), checked: at(-5 * MIN) });
    const counts = await sweepPosts(reader, conn, T0);
    expect(await row("sub_1")).toMatchObject({ postCheckedAt: T0, postMissingAt: null, postRemovedAt: null, status: "pending" });
    expect(counts).toEqual({ checked: 1, live: 1, missing: 0, hidden: 0, removed: 0, failed: 0 });
  });

  it("not found: missing first, removed and withdrawn when missing for 10 minutes or more", async () => {
    await sub(1, { onX: false });
    await sub(2, { status: "decided", missing: at(-POST_RECHECK_MS), checked: at(-POST_RECHECK_MS), onX: false });
    await sub(3, { status: "appealed", missing: at(-POST_RECHECK_MS + 1), checked: at(-MIN), onX: false });
    const counts = await sweepPosts(reader, conn, T0);
    expect(await row("sub_1")).toMatchObject({ postCheckedAt: T0, postMissingAt: T0, postRemovedAt: null, status: "pending", withdrawnAt: null });
    expect(await row("sub_2")).toMatchObject({ postRemovedAt: T0, status: "rejected", withdrawnAt: T0 });
    expect(await row("sub_3")).toMatchObject({ postRemovedAt: null, status: "appealed", withdrawnAt: null });
    expect(counts).toEqual({ checked: 3, live: 0, missing: 2, hidden: 0, removed: 1, failed: 0 });
  });

  it("edited: the newest version is stored; an unedited post and one submitted as its edited version store none", async () => {
    await sub(1);
    await sub(2);
    await sub(3, { onX: false });
    x.editPost(postOf(1), "9001");
    x.editPost(postOf(1), "9002");
    // Post 3 was submitted as the edited version of an older post.
    x.addPost("9100", "111");
    x.editPost("9100", postOf(3));
    const counts = await sweepPosts(reader, conn, T0);
    expect(counts).toEqual({ checked: 3, live: 3, missing: 0, hidden: 0, removed: 0, failed: 0 });
    expect(await row("sub_1")).toMatchObject({ postLatestId: "9002", status: "pending" });
    expect((await row("sub_2"))?.postLatestId).toBeNull();
    expect((await row("sub_3"))?.postLatestId).toBeNull();
  });

  it("removal of a paid or payout-approved row records the removal only", async () => {
    const paid = await sub(1, { status: "paid", campaign: "cmp_closed", missing: at(-20 * MIN), onX: false });
    await conn.insert(payouts).values({ id: "pay_1", submissionId: paid, milestoneIndex: 0, amount: "5", status: "released" });
    const approved = await sub(2, { status: "decided", missing: at(-20 * MIN), onX: false });
    await conn.insert(payouts).values({ id: "pay_2", submissionId: approved, milestoneIndex: 1, amount: "5", status: "approved" });
    await sweepPosts(reader, conn, T0);
    expect(await row(paid)).toMatchObject({ postRemovedAt: T0, status: "paid", withdrawnAt: null });
    expect(await row(approved)).toMatchObject({ postRemovedAt: T0, status: "decided", withdrawnAt: null });
  });

  it("an ID X returns in neither list is unchanged and counted failed", async () => {
    await sub(1, { missing: at(-20 * MIN), checked: at(-20 * MIN), onX: false });
    await sub(2);
    const before = await row("sub_1");
    const silent: PostsStatusReader = async (ids) => {
      const out = await x.postsStatus(ids);
      out.delete(postOf(1));
      return out;
    };
    const counts = await sweepPosts(silent, conn, T0);
    expect(await row("sub_1")).toEqual(before);
    expect(counts).toEqual({ checked: 1, live: 1, missing: 0, hidden: 0, removed: 0, failed: 1 });
  });

  it("X failing a batch changes nothing in it, and the next batch still runs", async () => {
    for (let n = 1; n <= 150; n++) await sub(n, { onX: false });
    let calls = 0;
    const flaky: PostsStatusReader = async (ids) => {
      calls += 1;
      if (calls === 1) throw new AppError("X", "x posts request failed", { step: "posts", reason: "status", status: 503 });
      return x.postsStatus(ids);
    };
    const counts = await sweepPosts(flaky, conn, T0);
    expect(calls).toBe(2);
    expect(counts).toEqual({ checked: 50, live: 0, missing: 50, hidden: 0, removed: 0, failed: 100 });
    const rows = await conn.select().from(submissions);
    expect(rows.filter((r) => r.postCheckedAt === null)).toHaveLength(100);
    expect(rows.filter((r) => r.postMissingAt?.getTime() === T0.getTime())).toHaveLength(50);
  });

  it("a 429 stops the run: that batch and the ones after it are unchanged", async () => {
    for (let n = 1; n <= 250; n++) await sub(n);
    let calls = 0;
    const limited: PostsStatusReader = async (ids) => {
      calls += 1;
      if (calls === 2) throw new AppError("X", "x posts request failed", { step: "posts", reason: "status", status: 429, resetAt: 1 });
      return x.postsStatus(ids);
    };
    const counts = await sweepPosts(limited, conn, T0);
    expect(calls).toBe(2);
    expect(counts).toEqual({ checked: 100, live: 100, missing: 0, hidden: 0, removed: 0, failed: 150 });
    expect((await conn.select().from(submissions)).filter((r) => r.postCheckedAt === null)).toHaveLength(150);
  });

  it("X not configured: every row failed, nothing changed", async () => {
    await sub(1);
    const off: PostsStatusReader = async () => {
      throw new AppError("X", "x is not configured", { step: "posts", reason: "not_configured" });
    };
    expect(await sweepPosts(off, conn, T0)).toEqual({ checked: 0, live: 0, missing: 0, hidden: 0, removed: 0, failed: 1 });
    expect((await row("sub_1"))?.postCheckedAt).toBeNull();
  });

  it("a payout lease taken while X answers keeps the sweep off that campaign's in-flight rows", async () => {
    await sub(1, { status: "decided", missing: at(-20 * MIN), checked: at(-20 * MIN), onX: false });
    const before = await row("sub_1");
    const racing: PostsStatusReader = async (ids) => {
      // An approval run takes the lease while the sweep waits on X.
      await conn.update(campaigns).set({ payoutLockToken: "lease_1", payoutLockUntil: at(10 * MIN) }).where(eq(campaigns.id, "cmp_open"));
      return x.postsStatus(ids);
    };
    await sweepPosts(racing, conn, T0);
    expect(await row("sub_1")).toEqual(before);
  });

  it("a row whose post was checked by a decision point meanwhile keeps that answer", async () => {
    await sub(1, { onX: false });
    const racing: PostsStatusReader = async (ids) => {
      await conn.update(submissions).set({ postCheckedAt: at(-MIN) }).where(eq(submissions.id, "sub_1"));
      return x.postsStatus(ids);
    };
    await sweepPosts(racing, conn, T0);
    expect(await row("sub_1")).toMatchObject({ postCheckedAt: at(-MIN), postMissingAt: null });
  });

  it.each(["0123", "1".repeat(20)])("a legacy link ending in %s, which X would not take, is counted failed and its batch-mates still checked", async (tail) => {
    await sub(1);
    await conn.update(submissions).set({ postId: null, workUrl: `https://x.com/u/status/${tail}` }).where(eq(submissions.id, "sub_1"));
    await sub(2);
    await sub(3);
    const before = await row("sub_1");
    const counts = await sweepPosts(reader, conn, T0);
    expect(asked().sort()).toEqual([postOf(2), postOf(3)]);
    expect(await row("sub_1")).toEqual(before);
    expect(counts).toEqual({ checked: 2, live: 2, missing: 0, hidden: 0, removed: 0, failed: 1 });
  });

  it("two rows on one post ID: the ID is sent once and both rows are stamped", async () => {
    await sub(1);
    // A legacy row the backfill skipped: same post under another handle, no stored ID.
    await sub(2);
    await conn.update(submissions).set({ postId: null, workUrl: `https://x.com/other/status/${postOf(1)}` }).where(eq(submissions.id, "sub_2"));
    const counts = await sweepPosts(reader, conn, T0);
    expect(x.batches).toEqual([[postOf(1)]]);
    expect((await row("sub_1"))?.postCheckedAt).toEqual(T0);
    expect((await row("sub_2"))?.postCheckedAt).toEqual(T0);
    expect(counts).toEqual({ checked: 2, live: 2, missing: 0, hidden: 0, removed: 0, failed: 0 });
  });

  it("a row whose write throws is counted failed, logged by short ID, and the run goes on", async () => {
    await sub(1);
    await sub(2);
    const vanishing: PostsStatusReader = async (ids) => {
      // The row disappears while X answers: its guarded write finds nothing.
      await asOwner(conn, async () => void (await conn.delete(submissions).where(eq(submissions.id, "sub_1"))));
      return x.postsStatus(ids);
    };
    const logs = captureLogs();
    const counts = await sweepPosts(vanishing, conn, T0);
    expect(counts).toEqual({ checked: 1, live: 1, missing: 0, hidden: 0, removed: 0, failed: 1 });
    expect((await row("sub_2"))?.postCheckedAt).toEqual(T0);
    expect(logs()).toContain('"msg":"post sweep row failed","submission":"s1","kind":"NOT_FOUND"');
  });

  it("logs each removal by short ID and whether it withdrew the row", async () => {
    await sub(1, { missing: at(-20 * MIN), onX: false });
    const paid = await sub(2, { status: "paid", campaign: "cmp_closed", missing: at(-20 * MIN), onX: false });
    await conn.insert(payouts).values({ id: "pay_1", submissionId: paid, milestoneIndex: 0, amount: "5", status: "released" });
    const logs = captureLogs();
    await sweepPosts(reader, conn, T0);
    expect(logs()).toContain('"msg":"post removed by sweep","submission":"s1","withdrawn":true');
    expect(logs()).toContain('"msg":"post removed by sweep","submission":"s2","withdrawn":false');
  });

  it("no batch starts once the time budget is spent; its rows wait unchanged", async () => {
    for (let n = 1; n <= 250; n++) await sub(n);
    let clock = 0;
    const slow: PostsStatusReader = async (ids) => {
      clock += 30_000;
      return x.postsStatus(ids);
    };
    const counts = await sweepPosts(slow, conn, T0, { budgetMs: 45_000, clock: () => clock });
    expect(x.batches).toHaveLength(2);
    expect(counts).toEqual({ checked: 200, live: 200, missing: 0, hidden: 0, removed: 0, failed: 0 });
    expect((await conn.select().from(submissions)).filter((r) => r.postCheckedAt === null)).toHaveLength(50);
  });

  it("a legacy row without a stored post ID is asked about by the ID ending its link", async () => {
    await sub(1);
    await conn.update(submissions).set({ postId: null }).where(eq(submissions.id, "sub_1"));
    await sweepPosts(reader, conn, T0);
    expect(asked()).toEqual([postOf(1)]);
    expect((await row("sub_1"))?.postCheckedAt).toEqual(T0);
  });
});

describe("sweepPosts: X answering not found for most of a lookup", () => {
  it("holds those rows back unchanged, records the posts X still finds, and logs an error", async () => {
    // Six in-flight rows already missing for 15 minutes: one more not-found answer would remove and withdraw each.
    for (let n = 1; n <= 6; n++) await sub(n, { missing: at(-15 * MIN), checked: at(-15 * MIN), onX: false });
    await sub(7);
    await sub(8);
    const logs = captureLogs();
    const counts = await sweepPosts(reader, conn, T0);
    // X did answer, so the run is no failure: only what it said is not acted on yet.
    expect(counts).toEqual({ checked: 8, live: 2, missing: 6, hidden: 0, removed: 0, failed: 0 });
    for (let n = 1; n <= 6; n++) {
      expect(await row(`sub_${n}`)).toMatchObject({ status: "pending", postRemovedAt: null, withdrawnAt: null, postMissingAt: at(-15 * MIN), postCheckedAt: at(-15 * MIN) });
    }
    expect((await row("sub_7"))?.postCheckedAt).toEqual(T0);
    expect(logs()).toContain('"msg":"post sweep held back removals: X reported most of a lookup not found","batch":0,"gone":6,"answered":8');
  });

  it("removes them once X has not found them for a day", async () => {
    const DAY = 24 * 60 * MIN;
    for (let n = 1; n <= 3; n++) await sub(n, { missing: at(-DAY), checked: at(-15 * MIN), onX: false });
    for (let n = 4; n <= 6; n++) await sub(n, { missing: at(-DAY + 1), checked: at(-15 * MIN), onX: false });
    expect(await sweepPosts(reader, conn, T0)).toMatchObject({ removed: 3, missing: 3, failed: 0 });
    expect(await row("sub_1")).toMatchObject({ postRemovedAt: T0 });
    expect(await row("sub_4")).toMatchObject({ postRemovedAt: null });
  });

  it("a few deletions among many live posts are still removed", async () => {
    for (let n = 1; n <= 4; n++) await sub(n, { missing: at(-15 * MIN), checked: at(-15 * MIN), onX: false });
    for (let n = 5; n <= 12; n++) await sub(n);
    const counts = await sweepPosts(reader, conn, T0);
    expect(counts).toMatchObject({ removed: 4, live: 8, failed: 0 });
    expect(await row("sub_1")).toMatchObject({ status: "rejected", withdrawnAt: T0 });
  });

  it("fewer than five not-found rows are never held, even when they are the whole lookup", async () => {
    for (let n = 1; n <= 4; n++) await sub(n, { missing: at(-15 * MIN), checked: at(-15 * MIN), onX: false });
    expect(await sweepPosts(reader, conn, T0)).toMatchObject({ removed: 4, failed: 0 });
  });
});

describe("sweepPosts: acceptance", () => {
  it("250 due posts: X is called 3 times and every answered row is checked now", async () => {
    for (let n = 1; n <= 250; n++) await sub(n);
    const counts = await sweepPosts(reader, conn, T0);
    expect(x.batches.map((b) => b.length)).toEqual([100, 100, 50]);
    expect(new Set(asked()).size).toBe(250);
    const rows = await conn.select().from(submissions);
    expect(rows.every((r) => r.postCheckedAt?.getTime() === T0.getTime())).toBe(true);
    expect(counts).toEqual({ checked: 250, live: 250, missing: 0, hidden: 0, removed: 0, failed: 0 });
  });

  it("a post deleted on X: two sweeps 15 minutes apart remove it and it leaves the review queue", async () => {
    await sub(1);
    expect((await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).map((q) => q.submissionId)).toEqual(["sub_1"]);
    x.removePost(postOf(1));

    await sweepPosts(reader, conn, T0);
    expect(await row("sub_1")).toMatchObject({ postMissingAt: T0, postRemovedAt: null });

    const counts = await sweepPosts(reader, conn, at(15 * MIN));
    expect(counts).toMatchObject({ checked: 1, removed: 1 });
    expect(await row("sub_1")).toMatchObject({ postRemovedAt: at(15 * MIN), status: "rejected", withdrawnAt: at(15 * MIN) });
    expect(await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).toEqual([]);
  });

  it("a post edited on X: the next sweep puts 'Edited after submission' on the review card, linking the newest version", async () => {
    await sub(1);
    const card = async (): Promise<string> => {
      const [q] = await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set());
      if (!q) throw new Error("queue is empty");
      const item = {
        ...q,
        submittedAt: q.submittedAt.toISOString(),
        postedAt: q.postedAt?.toISOString() ?? null,
        campaign: { ...q.campaign, deadlineAt: q.campaign.deadlineAt.toISOString(), createdAt: q.campaign.createdAt.toISOString() },
        priorDecision: null,
        postMissingSince: q.postMissingSince?.toISOString() ?? null,
        postHiddenSince: q.postHiddenSince?.toISOString() ?? null,
      };
      const props = { item, draft: emptyDraft(), now: T0.getTime(), busy: false, error: null, onSignal: () => undefined, onDraft: () => undefined, onRecord: () => undefined };
      return renderToStaticMarkup(createElement(ReviewCard, props));
    };
    expect(await card()).not.toContain("Edited after submission");

    x.editPost(postOf(1), "1841300000000000000");
    await sweepPosts(reader, conn, T0);
    const html = await card();
    expect(html).toContain("Edited after submission");
    expect(html).toContain('href="https://x.com/i/status/1841300000000000000"');
  });
});

describe("sweepPosts: a protected or suspended author", () => {
  it("is hidden, not missing: never removed or withdrawn however long it lasts, and found again it is live", async () => {
    await sub(1, { status: "decided" });
    await sub(2, { status: "appealed", missing: at(-POST_RECHECK_MS), checked: at(-POST_RECHECK_MS) });
    x.hidePost(postOf(1));
    x.hidePost(postOf(2));

    expect(await sweepPosts(reader, conn, T0)).toEqual({ checked: 2, live: 0, missing: 0, hidden: 2, removed: 0, failed: 0 });
    expect(await row("sub_1")).toMatchObject({ postCheckedAt: T0, postHiddenAt: T0, postMissingAt: null, postRemovedAt: null, status: "decided", withdrawnAt: null });
    // The not-found before the hidden answer is kept, and nothing is removed while X answers not-authorized.
    expect(await row("sub_2")).toMatchObject({ postCheckedAt: T0, postHiddenAt: T0, postMissingAt: at(-POST_RECHECK_MS), postRemovedAt: null, status: "appealed", withdrawnAt: null });

    // Days of hourly runs: still hidden since the first answer, nothing removed.
    for (const hours of [1, 3, 24, 72]) {
      const now = at(hours * 60 * MIN + MIN);
      expect((await sweepPosts(reader, conn, now)).hidden).toBe(2);
      expect(await row("sub_1")).toMatchObject({ postCheckedAt: now, postHiddenAt: T0, postRemovedAt: null, status: "decided" });
    }

    x.showPost(postOf(1));
    await sweepPosts(reader, conn, at(100 * 60 * MIN));
    expect(await row("sub_1")).toMatchObject({ postHiddenAt: null, postMissingAt: null, postRemovedAt: null, status: "decided" });
  });

  it("a hidden post that is then deleted starts the two not-found answers from the first of them", async () => {
    await sub(1, { hidden: at(-2 * 60 * MIN), checked: at(-2 * 60 * MIN), onX: false });
    expect((await sweepPosts(reader, conn, T0)).missing).toBe(1);
    expect(await row("sub_1")).toMatchObject({ postHiddenAt: null, postMissingAt: T0, postRemovedAt: null, status: "pending" });
    await sweepPosts(reader, conn, at(POST_RECHECK_MS));
    expect(await row("sub_1")).toMatchObject({ postRemovedAt: at(POST_RECHECK_MS), status: "rejected" });
  });

  it("X alternating not-found and not-authorized still completes a deletion", async () => {
    await sub(1, { status: "decided", onX: false });
    await sweepPosts(reader, conn, T0);
    x.addPost(postOf(1), "111");
    x.hidePost(postOf(1));
    await sweepPosts(reader, conn, at(5 * MIN));
    expect(await row("sub_1")).toMatchObject({ postMissingAt: T0, postHiddenAt: at(5 * MIN), postRemovedAt: null });
    x.showPost(postOf(1));
    x.removePost(postOf(1));
    await sweepPosts(reader, conn, at(2 * 60 * MIN));
    expect(await row("sub_1")).toMatchObject({ postRemovedAt: at(2 * 60 * MIN), status: "rejected" });
  });

  it("an in-flight hidden row on an open campaign is due hourly, even with an earlier not-found; checked within the hour it waits", async () => {
    await sub(1, { hidden: at(-DAY), missing: at(-DAY), checked: at(-61 * MIN) });
    await sub(2, { hidden: at(-DAY), missing: at(-DAY), checked: at(-59 * MIN) });
    x.hidePost(postOf(1));
    await sweepPosts(reader, conn, T0);
    expect(asked()).toEqual([postOf(1)]);
    expect(await row("sub_1")).toMatchObject({ postCheckedAt: T0, postHiddenAt: at(-DAY), postRemovedAt: null });
  });

  it("a hidden row that is not in flight on an open campaign keeps the normal cadence, not hourly", async () => {
    // A rejected row with no decision is never due; a decided one on a closed campaign daily for 30 days after the decision.
    await sub(1, { status: "rejected", hidden: at(-DAY), missing: at(-DAY), checked: at(-2 * 60 * MIN) });
    const recent = await sub(2, { status: "paid", campaign: "cmp_closed", hidden: at(-DAY), checked: at(-2 * 60 * MIN) });
    await decide(recent, at(-DAY));
    const due = await sub(3, { status: "paid", campaign: "cmp_closed", hidden: at(-DAY), checked: at(-DAY - MIN) });
    await decide(due, at(-DAY));
    await sweepPosts(reader, conn, T0);
    expect(asked()).toEqual([postOf(3)]);
  });
});
