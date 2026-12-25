import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { abandonText } from "@/components/escrow-actions";
import { describeStep, linkHint, unpaidLine } from "@/components/workspace/campaign-phase";
import { ClosePanel } from "@/components/workspace/close-panel";
import { TeamStart } from "@/components/workspace/team-start";
import { countSubmissions, type CloseBlocker, type CountRow } from "@/domain/campaign-status";
import { goLiveRefusal } from "@/domain/go-live";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, push: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

const contest = { budget: "50", rewardAmount: "25", prizes: ["25", "15", "10"] };
const perPost = { budget: "50", rewardAmount: "5", prizes: null };
const pass: CountRow = { status: "decided", payoutStatus: null, payoutAmount: null };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the next step in words", () => {
  it("while posts are in review, says that a contest's places wait for them", () => {
    expect(describeStep({ kind: "review", count: 2, owner: "reviewer" }, contest).body).toBe(
      "A reviewer scores each post against the rubric. You give the places after the deadline, once every post is decided.",
    );
    expect(describeStep({ kind: "review", count: 2, owner: "reviewer" }, perPost).body).toContain("Passes come back here to pay.");
    // Every place is given, or the funder is blocked: a pass brings no prize.
    expect(describeStep({ kind: "review", count: 1, owner: "reviewer", noPrize: true }, contest).body).toBe("A reviewer scores each post against the rubric.");
  });

  it("of a founder-sealed campaign, says that it can go live no more, and names who reviews the posts of one that did", () => {
    const sealed = { ...contest, founderSealedReview: true };
    expect(describeStep({ kind: "barred", owner: null, why: goLiveRefusal({ ...sealed, disputeResolverPubkey: "G_R" }, "G_R")! }, sealed)).toEqual({
      title: "Cannot go live",
      body: "Founder-sealed review takes no new campaigns, so this one can no longer be deployed or funded.",
    });
    expect(describeStep({ kind: "review", count: 1, owner: "funder" }, sealed)).toEqual({
      title: "Review 1",
      body: "This campaign uses founder-sealed review: you and the founder wallet each review every post, sealed until both are in. Only you can open the sealed round of a post.",
    });
  });

  it("of a funder without funder access, says that nothing new can be put in", () => {
    expect(describeStep({ kind: "revoked", owner: null }, contest)).toEqual({
      title: "No funder access",
      body: "The funder's wallet no longer has funder access. Without it this campaign can't be deployed or funded.",
    });
  });

  it("before a close, promises no money back: a contest that paid every prize leaves none", () => {
    expect(describeStep({ kind: "close", owner: "funder" }, contest).body).toBe(
      "Review and payouts are finished. Closing records the end on Stellar; anything left in the escrow can then go back to your wallet.",
    );
    const panel = text(renderToStaticMarkup(createElement(ClosePanel, { campaignId: "c", funderPubkey: "G", blockers: [], unpaid: null, ended: true }))).replaceAll("&#x27;", "'");
    expect(panel).toContain("Submissions are shut. Closing records the end on Stellar; the dispute resolver then returns anything left in the escrow to the funder's wallet.");
  });

  it("asks for a second press of a step that was sent and is not recorded, not for a second transaction", () => {
    expect(describeStep({ kind: "deploy", owner: "funder", sent: true }, contest)).toEqual({
      title: "Deploy escrow",
      body: "The deploy transaction was sent and is not recorded yet. Press Deploy escrow again: it is looked up first and not sent twice.",
    });
    expect(describeStep({ kind: "fund", owner: "funder", sent: true }, contest)).toEqual({
      title: "Fund 50 USDC",
      body: "The fund transaction was sent and is not recorded yet. Press Fund budget again: it is looked up first and not sent twice.",
    });
  });

  it("asks to finish an approval that stopped half way, not to pick winners again", () => {
    expect(describeStep({ kind: "approve", count: 1, owner: "funder", finish: true }, contest)).toEqual({
      title: "Finish approving",
      body: "1 prize was started on chain and stopped before its approval. Approve it again on the board; its place stays the same.",
    });
    expect(describeStep({ kind: "approve", count: 2, owner: "funder" }, contest)).toEqual({
      title: "Pick winners",
      body: "2 passes are eligible. Give each winner a place on the board; the place sets the prize.",
    });
  });
});

describe("the contributor link", () => {
  it("says what the page is good for now, and asks to share it only while a post can still come in", () => {
    const running = { expired: false, paused: false };
    const before = "Share it once the budget is in escrow: the page takes posts from then on.";
    expect(linkHint("draft", running)).toBe(before);
    expect(linkHint("awaiting_funding", running)).toBe(before);
    expect(linkHint("open", running)).toBe("Share it where contributors will see it. The page takes posts until the deadline.");
    for (const [stage, state] of [
      ["awaiting_funding", { expired: true, paused: false }],
      ["open", { expired: false, paused: true }],
      ["draft", { expired: false, paused: true }],
      ["awaiting_funding", { expired: false, paused: false, barred: true }],
      ["reviewing_and_paying", running],
      ["ready_to_close", running],
      ["closed_awaiting_return", running],
      ["settled", running],
      ["abandoned", running],
    ] as const) {
      expect.soft(linkHint(stage, state), stage).not.toMatch(/share/i);
    }
    expect(linkHint("ready_to_close", running)).toContain("takes no new posts");
    expect(linkHint("settled", running)).toContain("stays public");
    expect(linkHint("open", { expired: false, paused: true })).toContain("while the funder's wallet is blocked");
    expect(linkHint("draft", { ...running, barred: true })).toBe("The page takes no posts: this campaign can't be funded.");
  });
});

describe("why Close is off", () => {
  it("says what helps when a winner's wallet cannot take the prize any more", () => {
    const panel = (blockers: CloseBlocker[]) =>
      text(renderToStaticMarkup(createElement(ClosePanel, { campaignId: "c", funderPubkey: "G", blockers, unpaid: null, ended: true })));
    expect(panel([{ kind: "release", count: 1 }])).toContain("1 approved payout not yet released");
    expect(panel([{ kind: "release", count: 1 }]).replaceAll("&#x27;", "'")).toContain(
      "If a release is refused because the winner's wallet cannot take the USDC, ask the winner to add USDC to that wallet again, or to raise its USDC limit, then release. If that does not help, or the prize is in dispute, write to @proofworkapp on X.",
    );
    expect(panel([{ kind: "review", count: 1 }])).not.toContain("release is refused");
  });
});

describe("what a close leaves unpaid", () => {
  it("on a contest speaks of places not given, not of every pass as payable", () => {
    const counts = countSubmissions(Array.from({ length: 40 }, () => pass), { places: 3, picking: true });
    expect(unpaidLine(counts, contest.prizes)).toBe("40 posts are eligible for 3 free places. Give the places and release the prizes first if you mean to pay them.");
    expect(unpaidLine(countSubmissions([pass], { places: 1, picking: true }), ["5"])).toBe("1 post is eligible for 1 free place. Give the places and release the prizes first if you mean to pay them.");
  });

  it("on a per-post campaign counts the passes, and says nothing when none is left", () => {
    expect(unpaidLine(countSubmissions([pass, pass]), null)).toBe("2 passed submissions stay unpaid; approve and release them first if you mean to pay.");
    expect(unpaidLine(countSubmissions([pass]), null, true)).toBe("1 passed submission stays unpaid: the escrow has no room for another reward.");
    expect(unpaidLine(countSubmissions([]), null)).toBeNull();
    expect(unpaidLine(countSubmissions([]), ["5"])).toBeNull();
    // Of three places one is paid and one was settled without its winner: one is left to give.
    const lost = countSubmissions([{ status: "paid", payoutStatus: "released", payoutAmount: "50" }, { status: "decided", payoutStatus: "failed", payoutAmount: "30" }, pass, pass], { places: 3, picking: true });
    expect(unpaidLine(lost, ["50", "30", "20"])).toBe("2 posts are eligible for 1 free place. Give the places and release the prizes first if you mean to pay them.");
  });

  it("says that a pass held back by a block stays unpaid, and does not ask to pay it first", () => {
    const barred = { ...pass, blocked: true };
    expect(unpaidLine(countSubmissions([barred], { places: 1, picking: true }), ["5"])).toBe("1 passed submission stays unpaid: a blocked wallet can neither give nor get a new prize.");
    expect(unpaidLine(countSubmissions([barred, pass]), null)).toBe(
      "1 passed submission stays unpaid; approve and release it first if you mean to pay. 1 passed submission stays unpaid: a blocked wallet can neither give nor get a new prize.",
    );
  });
});

describe("abandoning a campaign", () => {
  it("does not claim that no fund was sent when one was sent and failed", () => {
    expect(abandonText(false)).toContain("no fund transaction was ever sent for it");
    expect(abandonText(true)).toContain("the fund transaction sent earlier failed and can no longer land");
    expect(abandonText(true)).not.toContain("ever sent");
  });
});

describe("how a team starts", () => {
  it("names the approval, the limits in force and what the team signs, before anything is asked of it", () => {
    const html = renderToStaticMarkup(createElement(TeamStart, { limits: { maxOpenCampaigns: 2, maxOpenBudget: "100" } }));
    const said = text(html);
    expect(said).toContain("Proofwork approves each team by hand");
    expect(said).toContain("up to 2 campaigns open at a time, with 100 USDC of budget between them");
    expect(said).toContain("Your wallet signs the escrow, the budget, each prize and the close.");
    expect(html).toContain('href="/custody"');
    expect(text(renderToStaticMarkup(createElement(TeamStart, { limits: { maxOpenCampaigns: 1, maxOpenBudget: "50" } })))).toContain("1 campaign open at a time, with up to 50 USDC of budget");
  });
});
