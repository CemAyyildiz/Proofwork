import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { boardRows, type BoardSource } from "@/components/workspace/board-rows";
import { SubmissionsBoard, type BoardRow, type PayLock } from "@/components/workspace/submissions-board";
import { FINAL_PICKS, pickLines, shownPicks } from "@/components/workspace/winner-picks";
import type { Decision, Payout, Submission } from "@/db/schema";
import { countSubmissions, NO_SUBMISSIONS, type SubmissionCounts } from "@/domain/campaign-status";
import { SIGNALS } from "@/domain/rubric";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

/** What a funder reads on the winner board before giving places that cannot be taken back. */

const NOW = new Date("2026-12-24T12:00:00Z");
/** A post ID written at `d`, as X builds them. */
const idAt = (d: string) => String((BigInt(new Date(d).getTime()) - 1288834974657n) << 22n);
const WALLET = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW";
const all = (value: boolean) => Object.fromEntries(SIGNALS.map((s) => [s.id, value]));

describe("boardRows", () => {
  const source = (sub: Partial<Submission>, latest: Partial<Decision> | null = {}, payout: Partial<Payout> | null = null): BoardSource =>
    ({
      submission: { id: "sub_1", shortId: "s1", workUrl: "https://x.com/a/status/1", postId: null, contributorPubkey: WALLET, submittedAt: NOW, status: "decided", postRemovedAt: null, postMissingAt: null, postHiddenAt: null, postLatestId: null, ...sub },
      latest: latest && { id: "dec_1", outcome: "PASS", reasonCode: "R00_PASS", note: "Fine.", signals: all(true), ...latest },
      payout,
    }) as BoardSource;
  const created = new Date("2026-12-01T00:00:00Z");
  const one = (s: BoardSource, over: Partial<Parameters<typeof boardRows>[1]> = {}): BoardRow => {
    const r = boardRows([s], { createdAt: created, now: NOW, shared: new Map(), xWallets: new Map(), blocked: new Set(), funderBlocked: false, lapsed: new Set(), over: () => false, ...over })[0];
    if (!r) throw new Error("no row");
    return r;
  };

  it("counts the Yes answers and names the ones answered No", () => {
    const r = one(source({}, { signals: { ...all(true), follows_brief: false, content_original: false } }));
    expect(r.score).toEqual({ yes: 4, of: 6 });
    expect(r.failedSignals).toEqual(["Content original", "Follows the brief"]);
  });

  it("treats an answer an old decision does not have as unknown, not as a No", () => {
    const { not_spam: missing, ...rest } = all(true);
    expect(missing).toBe(true);
    const r = one(source({}, { signals: { ...rest, follows_brief: false } }));
    expect(r.score).toBeNull();
    expect(r.failedSignals).toEqual(["Follows the brief"]);
    expect(one(source({ status: "pending" }, null))).toMatchObject({ score: null, failedSignals: [] });
  });

  it("dates a post that is older than the campaign, from the ID or the link, and says nothing about a newer one", () => {
    expect(one(source({ postId: idAt("2026-08-03T10:00:00Z") })).postedBefore).toBe("3 Aug 2026");
    expect(one(source({ workUrl: `https://x.com/a/status/${idAt("2026-11-30T23:59:59Z")}` })).postedBefore).toBe("30 Nov 2026");
    expect(one(source({ postId: idAt("2026-12-01T00:00:01Z") })).postedBefore).toBeNull();
    // An ID from before X put the time in it is as old as an ID can say.
    expect(one(source({ postId: "20" })).postedBefore).toBe("4 Nov 2010");
    expect(one(source({ postId: null, workUrl: "https://x.com/a" })).postedBefore).toBeNull();
  });

  it("carries the shared funding count and a sealed review that can no longer happen", () => {
    expect(one(source({}), { shared: new Map([["sub_1", 2]]) }).sharedFunding).toBe(2);
    expect(one(source({ status: "pending" }, null), { lapsed: new Set(["sub_1"]) }).unreviewed).toBe(true);
  });

  it("carries the other wallets the X account was connected to, and a block of the contributor's wallet", () => {
    expect(one(source({}))).toMatchObject({ xOtherWallets: 0, blocked: false });
    expect(one(source({}), { xWallets: new Map([["sub_1", 3]]), blocked: new Set([WALLET]) })).toMatchObject({ xOtherWallets: 3, blocked: true });
  });

  it("says that a block bars a submission without a payout from a prize, the contributor's block or the funder's own, and not one already given", () => {
    const given = source({}, {}, { status: "approved", place: 1 });
    expect(one(source({}))).toMatchObject({ barred: false });
    expect(one(source({}), { blocked: new Set([WALLET]) })).toMatchObject({ barred: true, blocked: true });
    expect(one(source({}), { funderBlocked: true })).toMatchObject({ barred: true, blocked: false });
    expect(one(given, { blocked: new Set([WALLET]) })).toMatchObject({ barred: false, blocked: true });
    expect(one(given, { funderBlocked: true })).toMatchObject({ barred: false });
  });
});

const row = (over: Partial<BoardRow> = {}): BoardRow => ({
  submissionId: "sub_1", shortId: "s1", workUrl: "https://x.com/a/status/1", contributor: WALLET, submitted: "10 Dec", status: "decided", outcome: "PASS", reasonCode: "R00_PASS",
  note: null, decisionId: "dec_1", payoutStatus: null, releaseTxHash: null, milestoneIndex: null, place: null, postRemoved: false, postMissing: false, postHidden: false, postLatestId: null,
  unreviewed: false, score: null, failedSignals: [], postedBefore: null, sharedFunding: null, xOtherWallets: 0, blocked: false, barred: false, ...over,
});
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
const PRIZES = ["25", "15"];
const board = (rows: BoardRow[], counts: SubmissionCounts = countSubmissions(rows.map((r) => ({ status: r.status, payoutStatus: r.payoutStatus, payoutAmount: null })), { places: 2, picking: true }), picking = true, over: { closed?: boolean; ended?: boolean; payLock?: PayLock } = {}) =>
  renderToStaticMarkup(
    createElement(SubmissionsBoard, { campaignId: "c", funderPubkey: WALLET, rows, counts, closed: false, escrow: { budget: "40", reward: "25" }, winners: { prizes: PRIZES, picking, deadline: "20 Dec" }, ...over }),
  );

describe("a prize that is over on the escrow and open in the records", () => {
  const over = (n: number) => row({ submissionId: `sub_${n}`, shortId: `s${n}`, payoutStatus: "unrecorded", place: n });
  const note = (rows: BoardRow[], closed = false) => /\d+ prizes? (?:was|were) already released.*?recorded\./.exec(visible(board(rows, undefined, true, { closed })))?.[0];

  it("has nothing to tick, and the board says why and who records it", () => {
    for (const closed of [false, true]) {
      expect(note([over(1)], closed)).toBe("1 prize was already released or settled on the escrow, and its transaction is not recorded here. Nothing is left to sign for it. Write to @proofworkapp on X to have it recorded.");
      expect(note([over(1), over(2)], closed)).toBe("2 prizes were already released or settled on the escrow, and their transactions are not recorded here. Nothing is left to sign for them. Write to @proofworkapp on X to have them recorded.");
    }
    expect(board([over(1)])).not.toContain('aria-label="Select');
    expect(note([row({ payoutStatus: "approved", place: 1 })])).toBeUndefined();
  });

  it("is under no filter of its own, and keeps its place", () => {
    const text = visible(board([over(1), row({ submissionId: "sub_2", shortId: "s2" })]));
    expect(text).toContain("Awaiting signature 0 Paid 0");
    expect(board([over(1), row({ submissionId: "sub_2", shortId: "s2" })])).toMatch(/<option value="1" disabled="">/);
  });
});

describe("what a row tells the funder", () => {
  it("prints the score on the chip and the answers that were No, without a click", () => {
    const text = visible(board([row({ score: { yes: 5, of: 6 }, failedSignals: ["Follows the brief"] })]));
    expect(text).toContain("PASS 5/6");
    expect(text).toContain("Answered No: Follows the brief");
    const old = visible(board([row()]));
    expect(old).toMatch(/PASS verify/);
    expect(old).not.toContain("Answered No");
  });

  it("marks a post older than the campaign, and one whose wallet shares its funding with others", () => {
    const text = visible(board([row({ postedBefore: "3 Aug 2026", sharedFunding: 2 })]));
    expect(text).toContain("Older post · 3 Aug 2026");
    expect(text).toContain("It was written before this campaign was created.");
    expect(text).toContain("Shared funding · 2");
    expect(text).toContain("the same person");
    const plain = visible(board([row({ sharedFunding: 0 })]));
    expect(plain).not.toContain("Older post");
    expect(plain).not.toContain("Shared funding");
  });

  it("puts the marks of a row on a line of their own across the table, so that they never push the payout column out of view", () => {
    const cells = (r: BoardRow) =>
      [...board([r]).matchAll(/<td([^>]*)>(.*?)<\/td>/gs)].map((m) => ({ span: Number(/colspan="(\d)"/i.exec(m[1] ?? "")?.[1] ?? 1), text: visible(m[2] ?? "").trim() }));
    const marked = cells(row({ postedBefore: "3 Aug 2026", sharedFunding: 2, xOtherWallets: 1, blocked: true, postMissing: true, failedSignals: ["Follows the brief"] }));
    // Submission, review and payout; then the line under them; then what "Why" opens.
    expect(marked.map((c) => c.span)).toEqual([1, 1, 1, 3, 3]);
    expect(marked[1]?.text).toBe("PASS verify → , verify decision Why ▾ s1");
    for (const mark of ["Answered No: Follows the brief", "Post not found on X", "Older post", "Shared funding · 2", "Shared X account · 1", "Wallet blocked"]) expect(marked[3]?.text).toContain(mark);
    expect(cells(row()).map((c) => c.span)).toEqual([1, 1, 1]);
  });

  it("keeps the payout's words short enough for the narrowest table: a place in front, and at most 18 letters", () => {
    for (const [status, words] of [["approved", "2nd · Awaiting signature"], ["delivered", "2nd · Approve again"], ["failed", "2nd · Not paid"], ["unrecorded", "2nd · Not recorded"]] as const) {
      expect(visible(board([row({ payoutStatus: status, place: 2 })]))).toContain(words);
    }
    expect(visible(board([row({ postRemoved: true, status: "rejected", outcome: null })]))).toContain("Post removed");
  });

  it("marks an X account that was connected to other wallets", () => {
    const text = visible(board([row({ xOtherWallets: 2 })]));
    expect(text).toContain("Shared X account · 2");
    expect(text).toContain("This X account has also been connected to 2 other wallets.");
    expect(visible(board([row({ xOtherWallets: 1 })]))).toContain("connected to 1 other wallet.");
    expect(visible(board([row()]))).not.toContain("Shared X account");
  });

  it("marks a contributor whose wallet is blocked and offers it no place: the server would refuse it", () => {
    const html = board([row({ blocked: true, barred: true }), row({ submissionId: "sub_2", shortId: "s2" })]);
    const text = visible(html);
    expect(text).toContain("Wallet blocked");
    expect(text).toContain("Proofwork blocked this contributor's wallet, so it can be given no new prize.");
    expect(text).toContain("Not payable");
    expect([...html.matchAll(/<select[^>]*aria-label="Place for ([^"]*)"/g)].map((m) => m[1])).toEqual(["s2"]);
    expect(visible(board([row()]))).not.toContain("Wallet blocked");
  });

  it("still finishes and releases a prize that was given before the block", () => {
    const started = board([row({ blocked: true, payoutStatus: "delivered", place: 1 })]);
    expect(visible(started)).toContain("Approve 1 winner");
    expect(board([row({ blocked: true, payoutStatus: "approved", place: 1 })])).toContain('aria-label="Select s1"');
  });

  it("calls a post whose sealed review lapsed not reviewed", () => {
    expect(visible(board([row({ status: "pending", outcome: null, reasonCode: null, decisionId: null, unreviewed: true })]))).toContain("Not reviewed");
  });
});

describe("a board without a submission", () => {
  it("expects one only while a post can still come in: not after the deadline, nor once the campaign is closed", () => {
    expect(visible(board([], undefined, false))).toContain(" No submissions yet. ");
    expect(visible(board([], undefined, true, { ended: true }))).toContain(" No submissions. ");
    expect(visible(board([], undefined, false, { closed: true }))).toContain(" No submissions. ");
  });
});

describe("the line in the action bar", () => {
  const said = (html: string) => visible(/<span role="status"[^>]*>(.*?)<\/span>/s.exec(html)?.[1] ?? "").trim();
  const review = row({ submissionId: "sub_9", shortId: "s9", status: "pending", outcome: null, reasonCode: null, decisionId: null });

  it.each<[string, BoardRow[], boolean, string]>([
    ["a pass can be given a place", [row()], true, "Give places to the winners"],
    ["a payout stopped half way keeps its place", [row({ payoutStatus: "delivered", place: 1 }), review], true, "1 selected"],
    ["an approved prize waits for its release and nothing else", [row({ payoutStatus: "approved", place: 1 })], true, "Tick rows to act on them"],
    ["a post is still in review", [row(), review], true, "Places come after the last review"],
    ["the deadline is still ahead", [row()], false, "Winners are picked after the deadline, 20 Dec"],
    ["a block keeps the only pass from a prize", [row({ blocked: true, barred: true })], true, "Nothing to approve or release"],
    ["every place is given and paid", [row({ status: "paid", payoutStatus: "released", place: 1 }), row({ submissionId: "s3", status: "paid", payoutStatus: "released", place: 2 }), row({ submissionId: "s4" })], true, "Nothing to approve or release"],
    ["everything was rejected", [row({ status: "rejected", outcome: "FAIL" })], true, "Nothing to approve or release"],
  ])("says what can be done when %s", (_, rows, picking, words) => {
    expect(said(board(rows, undefined, picking))).toBe(words);
  });
});

describe("places while posts are still in review", () => {
  const rows = [row(), row({ submissionId: "sub_2", shortId: "s2", status: "pending", outcome: null, reasonCode: null, decisionId: null })];

  it("keeps the place picker off, says why, and does not send the funder to the review page that would refuse it", () => {
    const html = board(rows);
    expect(html).toMatch(/<select[^>]*disabled=""[^>]*>/);
    const text = visible(html);
    expect(text).toContain("After the last review");
    expect(text).toContain("1 submission is still with the reviewer. You can give the places once it is decided.");
    expect(text).not.toContain("give a place");
    expect(html).not.toContain('href="/review"');
  });

  it("offers the places once the last review is done", () => {
    const html = board([row()]);
    expect(html).not.toMatch(/<select[^>]*disabled=""/);
    expect(visible(html)).toContain("Give a place…");
  });

  it("still lets a payout that was already started be finished", () => {
    const html = board([row({ payoutStatus: "delivered", place: 1 }), ...rows.slice(1)]);
    expect(html).not.toMatch(/<select[^>]*disabled=""/);
    expect(visible(html)).toContain("Approve 1 winner");
  });

  it("on a founder-sealed campaign names no reviewer and promises the funder no place to give", () => {
    const text = visible(board(rows, undefined, true, { payLock: { founder: WALLET, sealedHref: "/review/sealed" } }));
    expect(text).toContain("1 submission is still in sealed review.");
    expect(text).not.toContain("reviewer");
    expect(text).not.toContain("You can give the places");
  });

  it("before the deadline speaks of the deadline, not of the reviews", () => {
    const text = visible(board(rows, { ...NO_SUBMISSIONS, total: 2, inReview: 1 }, false));
    expect(text).toContain("After the deadline");
    expect(text).toContain("1 submission is still with the reviewer.");
    expect(text).not.toContain("You can give the places once");
  });
});

describe("the picks above the approve button", () => {
  const a = row({ submissionId: "a", shortId: "aaaa" });
  const b = row({ submissionId: "b", shortId: "bbbb", workUrl: "https://x.com/b/status/2" });
  const started = row({ submissionId: "c", shortId: "cccc", place: 1, payoutStatus: "delivered" });

  it("lists place, prize, wallet and post for each winner, first place first", () => {
    expect(pickLines([a, b], new Map([["a", 2], ["b", 1]]), PRIZES)).toEqual([
      { submissionId: "b", shortId: "bbbb", postUrl: "https://x.com/b/status/2", place: "1st", prize: "25 USDC", wallet: "GABC…TUVW", started: false },
      { submissionId: "a", shortId: "aaaa", postUrl: "https://x.com/a/status/1", place: "2nd", prize: "15 USDC", wallet: "GABC…TUVW", started: false },
    ]);
  });

  it("leaves out rows without a place, and links no post that was removed", () => {
    expect(pickLines([a, b], new Map([["a", 1]]), PRIZES).map((l) => l.submissionId)).toEqual(["a"]);
    expect(pickLines([{ ...a, postRemoved: true }], new Map([["a", 1]]), PRIZES)[0]?.postUrl).toBeNull();
  });

  it("marks a place that was already given", () => {
    expect(pickLines([started], new Map(), PRIZES)).toMatchObject([{ place: "1st", started: true }]);
  });

  it("drops the places of rows a filter hides, so an approval never covers what is out of sight", () => {
    const picks = new Map([["a", 1], ["b", 2]]);
    expect(shownPicks(picks, [a])).toEqual(new Map([["a", 1]]));
    // Nothing hidden: the same map, so nothing is drawn again.
    expect(shownPicks(picks, [a, b])).toBe(picks);
  });

  it("says before the click that a place is final and what it means for the close", () => {
    expect(FINAL_PICKS).toBe("A place cannot be changed after you approve it. The campaign can close only when every winner you approved is released.");
    const text = visible(board([started]));
    expect(text).toContain("Your winners");
    expect(text).toContain("1st 25 USDC GABC…TUVW cccc");
    expect(text).toContain(FINAL_PICKS);
    expect(visible(board([a]))).not.toContain(FINAL_PICKS);
  });
});
