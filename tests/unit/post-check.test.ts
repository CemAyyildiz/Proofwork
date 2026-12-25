import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, payouts, submissions } from "@/db/schema";
import { POST_RECHECK_MS } from "@/domain/post-state";
import { applyPostAnswer, checkSubmissionPost, postRefusal } from "@/services/post-check";
import type { PostAuthorReader } from "@/services/submission";
import { FakeX } from "@/x/fake";
import { asOwner, makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

const POST = "1234567890";
const T0 = new Date("2026-12-10T10:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

let conn: Db;
let close: () => Promise<void>;
let x: FakeX;
const reader: PostAuthorReader = (id) => x.postAuthor(id);

const row = async () => (await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0];
const postColumns = async () => {
  const r = await row();
  return { postCheckedAt: r?.postCheckedAt, postMissingAt: r?.postMissingAt, postRemovedAt: r?.postRemovedAt, withdrawnAt: r?.withdrawnAt, status: r?.status };
};

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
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
  await conn.insert(submissions).values({ id: "sub_1", shortId: "abc123", campaignId: "cmp_1", contributorPubkey: "G_C", workUrl: `https://x.com/u/status/${POST}`, postId: POST });
  x = new FakeX();
  x.addPost(POST, "111");
});

afterEach(async () => {
  await close();
});

describe("checkSubmissionPost", () => {
  it("a live post: checked now, nothing missing", async () => {
    expect(await checkSubmissionPost("sub_1", reader, conn, T0)).toBe("live");
    expect(await postColumns()).toEqual({ postCheckedAt: T0, postMissingAt: null, postRemovedAt: null, withdrawnAt: null, status: "pending" });
    expect(x.lookedUp).toEqual([POST]);
  });

  it("a post edited after submission: the newest version is stored and the decision point goes on", async () => {
    x.editPost(POST, "1234567891");
    x.editPost(POST, "1234567892");
    expect(await checkSubmissionPost("sub_1", reader, conn, T0)).toBe("live");
    expect(await row()).toMatchObject({ postLatestId: "1234567892", postCheckedAt: T0, status: "pending" });
  });

  it("a post never edited, or submitted as its edited version, stores no newest version", async () => {
    expect(await checkSubmissionPost("sub_1", reader, conn, T0)).toBe("live");
    expect((await row())?.postLatestId).toBeNull();
    await conn.update(submissions).set({ postId: "1234567891", workUrl: "https://x.com/u/status/1234567891" }).where(eq(submissions.id, "sub_1"));
    x.editPost(POST, "1234567891");
    expect(await checkSubmissionPost("sub_1", reader, conn, at(60_000))).toBe("live");
    expect((await row())?.postLatestId).toBeNull();
  });

  it("a repost: answered as one, refused at a decision, and never counted as removed", async () => {
    x.addRepost(POST, "111");
    const state = await checkSubmissionPost("sub_1", reader, conn, T0);
    expect(state).toBe("repost");
    expect(postRefusal(state, "abc123")).toMatchObject({ code: "CONFLICT", message: "abc123: This is a repost of another post, so it cannot pass or win a prize" });
    expect(await postColumns()).toEqual({ postCheckedAt: T0, postMissingAt: null, postRemovedAt: null, withdrawnAt: null, status: "pending" });
  });

  it("a not-found answer keeps the newest version already stored", async () => {
    x.editPost(POST, "1234567891");
    await checkSubmissionPost("sub_1", reader, conn, T0);
    x.removePost(POST);
    expect(await checkSubmissionPost("sub_1", reader, conn, at(60_000))).toBe("missing");
    expect((await row())?.postLatestId).toBe("1234567891");
  });

  it("a first not-found marks the post missing and keeps the status", async () => {
    x.removePost(POST);
    expect(await checkSubmissionPost("sub_1", reader, conn, T0)).toBe("missing");
    expect(await postColumns()).toEqual({ postCheckedAt: T0, postMissingAt: T0, postRemovedAt: null, withdrawnAt: null, status: "pending" });
  });

  it("found again clears the missing mark", async () => {
    x.removePost(POST);
    await checkSubmissionPost("sub_1", reader, conn, T0);
    x.addPost(POST, "111");
    expect(await checkSubmissionPost("sub_1", reader, conn, at(60_000))).toBe("live");
    expect(await postColumns()).toMatchObject({ postMissingAt: null, postRemovedAt: null });
  });

  it("a second not-found under 10 minutes later stays missing; at 10 minutes the post is removed and the row rejected and withdrawn", async () => {
    x.removePost(POST);
    await checkSubmissionPost("sub_1", reader, conn, T0);
    expect(await checkSubmissionPost("sub_1", reader, conn, at(POST_RECHECK_MS - 1))).toBe("missing");
    expect(await postColumns()).toMatchObject({ postMissingAt: T0, postRemovedAt: null, status: "pending" });
    expect(await checkSubmissionPost("sub_1", reader, conn, at(POST_RECHECK_MS))).toBe("removed");
    expect(await postColumns()).toEqual({
      postCheckedAt: at(POST_RECHECK_MS),
      postMissingAt: T0,
      postRemovedAt: at(POST_RECHECK_MS),
      withdrawnAt: at(POST_RECHECK_MS),
      status: "rejected",
    });
  });

  it("removal rejects and withdraws an appealed or passed row without a payout", async () => {
    for (const status of ["appealed", "decided"] as const) {
      await conn.update(submissions).set({ status, postCheckedAt: T0, postMissingAt: T0, postRemovedAt: null, withdrawnAt: null }).where(eq(submissions.id, "sub_1"));
      x.removePost(POST);
      expect(await checkSubmissionPost("sub_1", reader, conn, at(POST_RECHECK_MS))).toBe("removed");
      expect(await postColumns()).toMatchObject({ status: "rejected", withdrawnAt: at(POST_RECHECK_MS) });
    }
  });

  it("a payout lease taken while the removal is written leaves no half-removed row", async () => {
    await conn.update(submissions).set({ postMissingAt: T0, postCheckedAt: T0 }).where(eq(submissions.id, "sub_1"));
    // Stands in for the approval run of another connection, whose lease commits as soon as the row is first written.
    await asOwner(conn, async () => {
      await conn.execute(sql`create function take_lease() returns trigger language plpgsql as $$ begin update campaign set payout_lock_until = now() + interval '1 day'; return null; end $$`);
      await conn.execute(sql`create trigger take_lease after update on submission for each row execute function take_lease()`);
    });
    const before = await row();
    if (!before) throw new Error("no row");
    expect(await applyPostAnswer(before, { found: false, hidden: false }, conn, at(POST_RECHECK_MS), { skipWhilePayoutRuns: true })).toBe("removed");
    expect(await postColumns()).toMatchObject({ postRemovedAt: at(POST_RECHECK_MS), withdrawnAt: at(POST_RECHECK_MS), status: "rejected" });
  });

  it("removal of a FAIL row records the removal only: it stays rejected and keeps its place", async () => {
    await conn.update(submissions).set({ status: "rejected", postCheckedAt: T0, postMissingAt: T0 }).where(eq(submissions.id, "sub_1"));
    x.removePost(POST);
    expect(await checkSubmissionPost("sub_1", reader, conn, at(POST_RECHECK_MS))).toBe("removed");
    expect(await postColumns()).toMatchObject({ postRemovedAt: at(POST_RECHECK_MS), withdrawnAt: null, status: "rejected" });
  });

  it("removal leaves the status of a row with a payout alone", async () => {
    await conn.update(submissions).set({ status: "decided", postMissingAt: T0 }).where(eq(submissions.id, "sub_1"));
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", milestoneIndex: 1, amount: "5", status: "approved" });
    x.removePost(POST);
    expect(await checkSubmissionPost("sub_1", reader, conn, at(POST_RECHECK_MS))).toBe("removed");
    expect(await postColumns()).toMatchObject({ postRemovedAt: at(POST_RECHECK_MS), withdrawnAt: null, status: "decided" });
  });

  it("a removed row is final and X is not asked again", async () => {
    await conn.update(submissions).set({ status: "rejected", postMissingAt: T0, postRemovedAt: at(POST_RECHECK_MS) }).where(eq(submissions.id, "sub_1"));
    expect(await checkSubmissionPost("sub_1", reader, conn, at(2 * POST_RECHECK_MS))).toBe("removed");
    expect(x.lookedUp).toEqual([]);
  });

  it("an X error changes nothing and asks for a retry", async () => {
    await conn.update(submissions).set({ postMissingAt: T0 }).where(eq(submissions.id, "sub_1"));
    const before = await postColumns();
    x.failPosts();
    await expect(checkSubmissionPost("sub_1", reader, conn, at(POST_RECHECK_MS))).rejects.toMatchObject({ code: "X", message: "couldn't check the post with X, try again" });
    expect(await postColumns()).toEqual(before);
  });

  it("a row without a stored post ID is looked up by the ID ending its link", async () => {
    await conn.update(submissions).set({ postId: null }).where(eq(submissions.id, "sub_1"));
    expect(await checkSubmissionPost("sub_1", reader, conn, T0)).toBe("live");
    expect(x.lookedUp).toEqual([POST]);
  });

  it("a check that lost a race on the check time alone does not write over the other one", async () => {
    const racing: PostAuthorReader = async (id) => {
      // Another check found the post while this one waited on X.
      await conn.update(submissions).set({ postCheckedAt: at(500) }).where(eq(submissions.id, "sub_1"));
      return x.postAuthor(id);
    };
    expect(await checkSubmissionPost("sub_1", racing, conn, at(1000))).toBe("live");
    expect((await row())?.postCheckedAt).toEqual(at(500));
  });

  it("a check that lost a race returns the state the other check wrote", async () => {
    x.removePost(POST);
    const racing: PostAuthorReader = async (id) => {
      // Another check marks the post missing while this one waits on X.
      await conn.update(submissions).set({ postMissingAt: T0, postCheckedAt: T0 }).where(eq(submissions.id, "sub_1"));
      return x.postAuthor(id);
    };
    expect(await checkSubmissionPost("sub_1", racing, conn, at(1000))).toBe("missing");
    expect(await postColumns()).toMatchObject({ postMissingAt: T0, postCheckedAt: T0 });
  });
});
