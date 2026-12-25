import { Keypair } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReviewCard } from "@/components/review-card";
import { emptyDraft, type ReviewItem } from "@/components/review-state";
import type { Db } from "@/db/client";
import { campaigns, payouts, submissions } from "@/db/schema";
import { POST_DATE_EPOCH_MS, postWrittenAt, submissionWrittenAt } from "@/domain/post-date";
import { DISCLOSURE_GUIDANCE } from "@/domain/rubric";
import { reviewQueue, type QueueItem } from "@/services/review";
import { makeTestDb } from "./db";

/** What the reviewer's queue hands out, in which order, and what the card shows of it. */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = new Date("2026-12-24T10:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);

/** An X post ID that carries `d` as its time. */
const postIdAt = (d: Date, n = 0) => String((BigInt(d.getTime() - POST_DATE_EPOCH_MS) << 22n) + BigInt(n));

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
});

afterEach(async () => {
  await close();
});

const wallet = () => Keypair.random().publicKey();

async function campaign(id: string, over: Partial<typeof campaigns.$inferInsert> = {}): Promise<void> {
  await conn.insert(campaigns).values({
    id,
    slug: id,
    title: `Campaign ${id}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: at(7 * DAY),
    fundedAt: at(-DAY),
    createdAt: at(-DAY),
    funderPubkey: wallet(),
    disputeResolverPubkey: wallet(),
    ...over,
  });
}

let n = 0;
async function entry(campaignId: string, over: Partial<typeof submissions.$inferInsert> = {}): Promise<string> {
  n += 1;
  const id = over.id ?? `sub_${n}`;
  await conn.insert(submissions).values({ shortId: `short${n}`, campaignId, contributorPubkey: wallet(), workUrl: `https://x.com/a/status/${postIdAt(NOW, n)}`, ...over, id });
  return id;
}

const queue = (reviewer = "G_REVIEWER", publicSources: ReadonlySet<string> = new Set()) => reviewQueue({ pubkey: reviewer }, conn, publicSources, NOW);

describe("the order of the queue", () => {
  it("campaigns past their deadline first, then re-reviews, then the rest", async () => {
    await campaign("open");
    await campaign("ended", { deadlineAt: at(-HOUR) });
    for (let i = 0; i < 6; i++) await entry("open", { id: `open_new_${i}` });
    await entry("open", { id: "open_again", status: "appealed" });
    await entry("ended", { id: "ended_new" });
    await entry("ended", { id: "ended_again", status: "appealed" });

    const ids = (await queue()).map((q) => q.submissionId);
    expect(ids.slice(0, 3)).toEqual(["ended_again", "ended_new", "open_again"]);
    expect(ids).toHaveLength(9);
  });

  it("gives each reviewer an order of their own, the same one every time", async () => {
    await campaign("open");
    for (let i = 0; i < 12; i++) await entry("open");
    const first = (await queue("G_REVIEWER_A")).map((q) => q.submissionId);
    const second = (await queue("G_REVIEWER_B")).map((q) => q.submissionId);
    expect(second).not.toEqual(first);
    expect([...second].sort()).toEqual([...first].sort());
    expect((await queue("G_REVIEWER_A")).map((q) => q.submissionId)).toEqual(first);
  });
});

describe("the campaign of a queue item", () => {
  it("is one object for all posts of a campaign, so its brief goes to the browser once", async () => {
    await campaign("open");
    for (let i = 0; i < 3; i++) await entry("open");
    const items = await queue();
    expect(items).toHaveLength(3);
    expect(new Set(items.map((q) => q.campaign)).size).toBe(1);
  });
});

describe("postWrittenAt", () => {
  it("reads the time an X post ID carries", () => {
    // The post paid by the mainnet launch campaign.
    expect(postWrittenAt("2125492216470593551")?.toISOString().slice(0, 16)).toBe("2026-11-25T07:30");
    expect(postWrittenAt(postIdAt(NOW))).toEqual(NOW);
  });

  it("dates an ID from before X put a time in it to the day it began, never later", () => {
    expect(postWrittenAt("20")?.getTime()).toBe(POST_DATE_EPOCH_MS);
  });

  it("is null for what is not a post ID", () => {
    for (const id of ["", "abc", "0", "01", "-5", "99999999999999999999"]) expect(postWrittenAt(id)).toBeNull();
  });

  it("falls back to the ID in the link of a row stored without one", () => {
    const [id, other] = [postIdAt(NOW), postIdAt(new Date(NOW.getTime() - 60_000))];
    expect(submissionWrittenAt({ postId: id, workUrl: `https://x.com/a/status/${other}` })).toEqual(NOW);
    expect(submissionWrittenAt({ postId: null, workUrl: `https://x.com/a/status/${id}` })).toEqual(NOW);
    expect(submissionWrittenAt({ postId: null, workUrl: "https://x.com/a" })).toBeNull();
  });
});

describe("the post's own date", () => {
  it("comes from the stored post ID, or from the ID that ends the link on a row without one", async () => {
    await campaign("open");
    await entry("open", { id: "stored", postId: postIdAt(at(-5 * DAY)), workUrl: "https://x.com/a/status/1" });
    await entry("open", { id: "tail", postId: null, workUrl: `https://x.com/a/status/${postIdAt(at(-3 * DAY))}` });
    await entry("open", { id: "neither", postId: null, workUrl: "https://x.com/a" });
    const written = Object.fromEntries((await queue()).map((q) => [q.submissionId, q.postedAt]));
    expect(written).toEqual({ stored: at(-5 * DAY), tail: at(-3 * DAY), neither: null });
    expect((await queue())[0]?.campaign.createdAt).toEqual(at(-DAY));
  });
});

describe("a wallet the campaign's funder created", () => {
  it("is flagged with yes or no, without naming a wallet", async () => {
    const [FUNDER, OTHER] = [wallet(), wallet()];
    await campaign("open", { funderPubkey: FUNDER });
    await entry("open", { id: "from_funder", fundingSource: FUNDER });
    await entry("open", { id: "from_other", fundingSource: OTHER });
    await entry("open", { id: "unknown", fundingSource: null });
    const items = await queue();
    expect(Object.fromEntries(items.map((q) => [q.submissionId, q.funderCreatedWallet]))).toEqual({ from_funder: true, from_other: false, unknown: false });
    expect(JSON.stringify(items)).not.toMatch(/G[A-Z2-7]{55}/);
  });

  it("is not flagged when the funder is on the public list, as for the shared-funding count", async () => {
    const FUNDER = wallet();
    await campaign("open", { funderPubkey: FUNDER });
    await entry("open", { fundingSource: FUNDER });
    expect((await queue("G_REVIEWER", new Set([FUNDER])))[0]?.funderCreatedWallet).toBe(false);
  });
});

describe("earlier paid posts that were removed", () => {
  it("counts this wallet's paid posts that are gone from X, and nothing else", async () => {
    const [LEFT, STAYED] = [wallet(), wallet()];
    for (const id of ["past_1", "past_2", "past_3", "open"]) await campaign(id);
    const paid = async (campaignId: string, contributorPubkey: string, postRemovedAt: Date | null, status: "released" | "approved" = "released") => {
      const id = await entry(campaignId, { contributorPubkey, status: "paid", postRemovedAt });
      await conn.insert(payouts).values({ id: `pay_${id}`, submissionId: id, amount: "5", status, releasedAt: status === "released" ? at(-2 * HOUR) : null });
    };
    await paid("past_1", LEFT, at(-HOUR));
    await paid("past_2", LEFT, at(-HOUR));
    await paid("past_3", LEFT, null);
    await paid("past_1", STAYED, null);
    // Removed, but never paid.
    await entry("past_2", { contributorPubkey: STAYED, status: "rejected", postRemovedAt: at(-HOUR), withdrawnAt: at(-HOUR) });
    await entry("open", { id: "left", contributorPubkey: LEFT });
    await entry("open", { id: "stayed", contributorPubkey: STAYED });
    const items = await queue();
    expect(Object.fromEntries(items.map((q) => [q.submissionId, q.removedPaidPosts]))).toEqual({ left: 2, stayed: 0 });
  });
});

describe("the review card", () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  const toItem = (q: QueueItem): ReviewItem => ({
    ...q,
    submittedAt: q.submittedAt.toISOString(),
    postedAt: q.postedAt?.toISOString() ?? null,
    campaign: { ...q.campaign, deadlineAt: q.campaign.deadlineAt.toISOString(), createdAt: q.campaign.createdAt.toISOString() },
    priorDecision: null,
    postMissingSince: null,
    postHiddenSince: null,
  });
  const card = (item: ReviewItem) =>
    renderToStaticMarkup(createElement(ReviewCard, { item, draft: emptyDraft(), now: NOW.getTime(), busy: false, error: null, onSignal: () => undefined, onDraft: () => undefined, onRecord: () => undefined }));

  async function only(over: Partial<typeof submissions.$inferInsert>, campaignOver: Partial<typeof campaigns.$inferInsert> = {}): Promise<ReviewItem> {
    await campaign("open", campaignOver);
    await entry("open", over);
    const [q] = await queue();
    if (!q) throw new Error("queue is empty");
    return toItem(q);
  }

  it("shows when the post was written and when the campaign was created, with the year", async () => {
    const shown = text(card(await only({ postId: postIdAt(at(-HOUR)) })));
    expect(shown).toContain("Posted 24 Dec 2026, 09:00 UTC");
    expect(shown).toContain("Campaign created 23 Dec 2026, 10:00 UTC");
    expect(shown).not.toContain("Older than the campaign");
  });

  it("says when the post is older than the campaign, and changes no answer", async () => {
    const item = await only({ postId: postIdAt(at(-144 * DAY)) });
    const html = card(item);
    expect(text(html)).toContain("Older than the campaign: This post was written 143 days before the campaign was created.");
    expect(text(html)).toMatch(/Older than the campaign:[^.]*\.[^.]*no signal has been changed\./);
    expect(html).not.toContain('checked=""');
    expect(text(card({ ...item, postedAt: at(-DAY - HOUR).toISOString() }))).toContain("This post was written less than a day before the campaign was created.");
    expect(text(card({ ...item, postedAt: at(-2 * DAY - HOUR).toISOString() }))).toContain("This post was written 1 day before the campaign was created.");
  });

  it("the guide of signal 4 says what contributors are told about labelling the post", async () => {
    const item = await only({});
    const guide = (signal: "follows_brief" | "task_done") =>
      text(renderToStaticMarkup(createElement(ReviewCard, { item, draft: { ...emptyDraft(), guide: signal }, now: NOW.getTime(), busy: false, error: null, onSignal: () => undefined, onDraft: () => undefined, onRecord: () => undefined }))).replaceAll("&#x27;", "'").replaceAll("&quot;", '"');
    expect(guide("follows_brief")).toContain(DISCLOSURE_GUIDANCE);
    expect(guide("task_done")).not.toContain("Contributors are told");
  });

  it("leaves the date out when the link carries none", async () => {
    const shown = text(card({ ...(await only({})), postedAt: null }));
    expect(shown).not.toContain("Posted ");
    expect(shown).not.toContain("Older than the campaign");
  });

  it("notes that the funder created the wallet, only when it did", async () => {
    const FUNDER = wallet();
    const item = await only({ fundingSource: FUNDER }, { funderPubkey: FUNDER });
    const html = card(item);
    expect(text(html)).toMatch(/Wallet created by the funder:[^:]*no signal has been changed\./);
    expect(html).not.toMatch(/G[A-Z2-7]{55}/);
    expect(html).not.toContain('checked=""');
    expect(text(card({ ...item, funderCreatedWallet: false }))).not.toContain("created by the funder");
  });

  it("notes earlier paid posts that are gone from X, as a count", async () => {
    const item = await only({});
    expect(text(card({ ...item, removedPaidPosts: 1 }))).toMatch(/Paid post removed: 1 earlier post of this contributor won a prize and is no longer on X\.[^:]*no signal has been changed\./);
    expect(text(card({ ...item, removedPaidPosts: 2 }))).toContain("2 earlier posts of this contributor won a prize and are no longer on X.");
    expect(text(card(item))).not.toContain("Paid post removed");
  });
});
