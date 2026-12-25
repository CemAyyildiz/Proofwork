import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CampaignList, slotParts, tallyOf } from "@/components/workspace/campaign-list";
import { SubmissionsBoard, type BoardRow } from "@/components/workspace/submissions-board";
import type { Campaign } from "@/db/schema";
import { countSubmissions, winnerWindow, type CountRow } from "@/domain/campaign-status";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

const NOW = new Date("2026-12-24T12:00:00Z");
const DAY = 86_400_000;
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

const contest = (over: Partial<Campaign> = {}): Campaign =>
  ({
    id: "cmp_1",
    slug: "contest",
    title: "A contest",
    budget: "50.0000000",
    rewardAmount: "25.0000000",
    prizes: ["25", "15", "10"],
    deadlineAt: at(-3),
    escrowContractId: "CA",
    fundedAt: at(-9),
    closedAt: null,
    remainderTxHash: null,
    funderPubkey: "GFUNDER",
    disputeResolverPubkey: "GRESOLVER",
    ...over,
  }) as Campaign;

const pass: CountRow = { status: "decided", payoutStatus: null, payoutAmount: null };
const paid: CountRow = { status: "paid", payoutStatus: "released", payoutAmount: "25" };
const review: CountRow = { status: "pending", payoutStatus: null, payoutAmount: null };
/** Given a place, disputed and settled on the escrow without paying it. */
const lost: CountRow = { status: "decided", payoutStatus: "failed", payoutAmount: "15" };
const countsOf = (c: Campaign, rows: CountRow[]) => countSubmissions(rows, winnerWindow(c, NOW), c.closedAt !== null);
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const list = (c: Campaign, rows: CountRow[]) => text(renderToStaticMarkup(createElement(CampaignList, { items: [{ campaign: c, counts: countsOf(c, rows) }], now: NOW, viewer: "GFUNDER" })));

describe("what a campaign row says about its passes", () => {
  it("never calls a pass ready to pay on a closed campaign: it was not selected", () => {
    const closed = contest({ closedAt: at(-1) });
    const html = list(closed, [paid, pass, pass]);
    expect(html).toContain("3 submissions · 1 paid · 2 not selected");
    expect(html).not.toMatch(/ready to pay/i);
    expect(html).not.toMatch(/to approve/i);
  });

  it("says not paid on a closed per-post campaign, whose slot reads unused", () => {
    const closed = contest({ prizes: null, rewardAmount: "5", closedAt: at(-1) });
    expect(tallyOf(closed, countsOf(closed, [pass]))).toBe("1 submission · 1 not paid");
    expect(slotParts(closed, countsOf(closed, [pass]), NOW).parts).toContainEqual({ key: "left", n: 10, label: "unused" });
  });

  it("counts as ready to pay no more than the places to give, and names the rest eligible", () => {
    const c = contest();
    const html = list(c, Array.from({ length: 20 }, () => pass));
    expect(html).toContain("20 submissions · 20 eligible");
    expect(html).toMatch(/ 3 ready to pay/);
    expect(html).not.toMatch(/20 ready to pay/);
  });

  it("names the passes of a running contest eligible while the reviewer works on the rest", () => {
    const c = contest({ deadlineAt: at(2) });
    expect(tallyOf(c, countsOf(c, [pass, review, review]))).toBe("3 submissions · 2 in review · 1 eligible");
  });

  it("keeps the passes of an ended contest eligible while a post is still in review, and shows nothing to pay yet", () => {
    const html = list(contest(), [pass, pass, review]);
    expect(html).toContain("3 submissions · 1 in review · 2 eligible");
    expect(html).toMatch(/ 0 ready to pay/);
    expect(html).toContain("Review 1");
    expect(html).toContain("Reviewer");
    expect(html).not.toContain("not selected");
  });

  it("does not call a post nobody can review any more eligible", () => {
    expect(tallyOf(contest(), countsOf(contest(), [pass, { ...review, reviewLapsed: true }]))).toBe("2 submissions · 1 eligible · 1 not reviewed");
  });

  it("counts one place in the singular", () => {
    const last = (c: Campaign, rows: CountRow[]) => slotParts(c, countsOf(c, rows), NOW).parts.at(-1);
    expect(last(contest(), [paid, paid])).toEqual({ key: "left", n: 1, label: "place not given" });
    expect(last(contest({ deadlineAt: at(2) }), [paid, paid])).toEqual({ key: "left", n: 1, label: "place open" });
    expect(last(contest(), [paid])).toEqual({ key: "left", n: 2, label: "places not given" });
  });

  it("names a prize that was given and settled without paying it as not paid, not as a place nobody got", () => {
    for (const c of [contest(), contest({ closedAt: at(-1) })]) {
      const counts = countsOf(c, [paid, lost, pass]);
      expect(slotParts(c, counts, NOW).parts.filter((p) => p.n > 0)).toEqual([
        { key: "paid", n: 1, label: "paid" },
        { key: "lost", n: 1, label: "not paid" },
        { key: "left", n: 1, label: "place not given" },
      ]);
    }
    const closed = contest({ closedAt: at(-1) });
    expect(tallyOf(closed, countsOf(closed, [paid, lost, pass]))).toBe("3 submissions · 1 paid · 1 not selected · 1 not paid");
    expect(tallyOf(contest(), countsOf(contest(), [paid, lost, pass]))).toBe("3 submissions · 1 eligible · 1 paid · 1 not paid");
  });

  it("waits for nobody with a prize that is still open in the records of a closed campaign: it is over on the escrow, and only its transaction is not recorded", () => {
    const approved: CountRow = { status: "decided", payoutStatus: "approved", payoutAmount: "15" };
    const closed = contest({ closedAt: at(-1) });
    const taken = (c: Campaign, rows: CountRow[]) => slotParts(c, countsOf(c, rows), NOW).parts.filter((p) => p.n > 0);
    expect(taken(closed, [paid, approved, pass])).toEqual([
      { key: "paid", n: 1, label: "paid" },
      { key: "unrecorded", n: 1, label: "not recorded" },
      { key: "left", n: 1, label: "place not given" },
    ]);
    const html = list(closed, [paid, approved, pass]);
    expect(html).toContain("3 submissions · 1 paid · 1 not selected · 1 not recorded");
    expect(html).not.toMatch(/to release|awaiting your signature/);
    expect(taken(contest({ prizes: null, rewardAmount: "5", closedAt: at(-1) }), [approved])).toEqual([
      { key: "unrecorded", n: 1, label: "not recorded" },
      { key: "left", n: 9, label: "unused" },
    ]);
  });

  it("counts a per-post reward settled without paying it as used, not as free", () => {
    const c = contest({ prizes: null, rewardAmount: "5", deadlineAt: at(2) });
    expect(slotParts(c, countsOf(c, [lost]), NOW).parts.filter((p) => p.n > 0)).toEqual([
      { key: "lost", n: 1, label: "not paid" },
      { key: "left", n: 9, label: "free" },
    ]);
    expect(tallyOf(c, countsOf(c, [lost]))).toBe("1 submission · 1 not paid");
  });
});

describe("the submissions board of a closed per-post campaign", () => {
  const row = {
    submissionId: "sub_1", shortId: "0a1b2c3d", url: "https://x.com/someone/status/1", contributor: "GCONTRIBUTOR", submittedAt: "19 Dec", status: "decided", outcome: "PASS",
    reasonCode: "R00_PASS", note: "Good.", decisionId: "dec_1", payoutStatus: null, releaseTxHash: null, milestoneIndex: null, place: null, postRemoved: false, postMissing: false, postHidden: false, postLatestId: null,
    unreviewed: false, score: null, failedSignals: [], postedBefore: null, sharedFunding: null, xOtherWallets: 0, blocked: false, barred: false,
  } as unknown as BoardRow;
  const board = (closed: boolean, r: BoardRow = row) =>
    text(
      renderToStaticMarkup(
        createElement(SubmissionsBoard, {
          campaignId: "cmp_1", funderPubkey: "GFUNDER", rows: [r], closed, escrow: { budget: "50", reward: "5" },
          counts: countSubmissions([{ status: "decided", payoutStatus: r.payoutStatus, payoutAmount: null }], null, closed),
        }),
      ),
    );

  it("shows a pass it left over as not paid", () => {
    expect(board(false)).toMatch(/Ready to pay/);
    expect(board(true)).toContain("Not paid");
    expect(board(true)).not.toMatch(/PASS verify .*Ready to pay/);
  });

  it("names the filter for them after what happened, with the rows it shows", () => {
    expect(board(false)).toContain("Ready to pay 1");
    expect(board(true)).toContain("Not paid 1");
    expect(board(true)).not.toContain("Ready to pay");
    const winners = text(
      renderToStaticMarkup(
        createElement(SubmissionsBoard, {
          campaignId: "cmp_1", funderPubkey: "GFUNDER", rows: [row, { ...row, submissionId: "sub_2" }], closed: true, escrow: { budget: "50", reward: "25" },
          counts: countSubmissions([pass, pass], { places: 3, picking: true }, true),
          winners: { prizes: ["25", "15", "10"], picking: true, deadline: "21 Dec" },
        }),
      ),
    );
    expect(winners).toContain("Not selected 2");
    expect(winners).not.toContain("Eligible");
  });

  it("keeps a winner whose prize was settled without paying in the filter for what was not paid", () => {
    const failed = { ...row, submissionId: "sub_2", payoutStatus: "failed", place: 2 } as BoardRow;
    const winners = text(
      renderToStaticMarkup(
        createElement(SubmissionsBoard, {
          campaignId: "cmp_1", funderPubkey: "GFUNDER", rows: [row, failed], closed: true, escrow: { budget: "50", reward: "25" },
          counts: countSubmissions([pass, lost], { places: 3, picking: true }, true),
          winners: { prizes: ["25", "15", "10"], picking: true, deadline: "21 Dec" },
        }),
      ),
    );
    // It was selected, so the filter that holds both kinds says what is true of both.
    expect(winners).toContain("Not paid 2");
    expect(winners).toContain("2nd · Not paid");
  });

  it("a payout settled without the contributor is not paid, and asks for nothing", () => {
    const failed = { ...row, payoutStatus: "failed" } as BoardRow;
    for (const closed of [false, true]) {
      expect(board(closed, failed)).toContain("Not paid");
      expect(board(closed, failed)).not.toContain("approve again");
    }
    // The closed campaign's filter for what was not paid counts it, the open one's filter for what can still be paid does not.
    expect(board(true, failed)).toContain("Not paid 1");
    expect(board(false, failed)).toContain("Ready to pay 0");
  });
});
