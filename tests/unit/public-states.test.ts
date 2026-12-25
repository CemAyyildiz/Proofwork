import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { canSubmitPost, payoutAhead, prizeStep, stageOf, timelineView, xExploreNotice, xNotice, type XNotice } from "@/components/contributor-state";
import { sealFor } from "@/components/hash-check";
import type { Decision, Payout, Submission } from "@/db/schema";
import type { MySubmission, PublicCampaign } from "@/services/submission";
import { submissionUrlSchema } from "@/domain/submission-url";
import { noCampaignPath, returnPath, showOtherWay, X_OUTCOMES, xOutcomeSchema } from "@/domain/x-connect";
import { budgetMeter } from "@/lib/format";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const { SubmitForm, urlGate } = await import("@/components/submit-form");
const { XConnectStep } = await import("@/components/x-connect");
const { SubmissionPanel, Timeline } = await import("@/components/site/submission-panel");

const HASH = "6a72919fdfbd4426a88b50a293779bede72201987328912e593acbffd721220f";

describe("budget meter", () => {
  it("reads 95 of 100 USDC left at 95%", () => {
    expect(budgetMeter("95", "100")).toEqual({ pct: 95, label: "95 of 100 USDC left" });
  });

  it("shows no meter when the balance read failed", () => {
    expect(budgetMeter(null, "100")).toBeNull();
  });

  it("clamps to 0–100 and shows no meter for a zero budget", () => {
    expect(budgetMeter("120", "100")?.pct).toBe(100);
    expect(budgetMeter("0", "100")?.pct).toBe(0);
    expect(budgetMeter("5", "0")).toBeNull();
  });
});

describe("verify seal", () => {
  it("is pending until the browser has a hash", () => {
    expect(sealFor(null, HASH)).toBeNull();
  });

  it("fails red when the recomputed hash differs", () => {
    expect(sealFor(`${HASH.slice(0, -1)}0`, HASH)).toEqual({ tone: "fail", title: "Does not match the recorded hash" });
  });

  it("claims only a match with the recorded hash, never an on-chain read", () => {
    expect(sealFor(HASH, HASH)).toEqual({ tone: "pass", title: "Matches the recorded hash" });
  });
});

describe("submit form", () => {
  it("starts with Submit disabled until the field holds an X status link", () => {
    const html = renderToStaticMarkup(createElement(SubmitForm, { campaignSlug: "c", payTo: "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A" }));
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*\bdisabled=""/);
  });

  it("says the post must come from the connected X account", () => {
    const html = renderToStaticMarkup(createElement(SubmitForm, { campaignSlug: "c", payTo: "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A" }));
    expect(html).toContain("with a post from your connected X account");
  });

  it("disables the link field while locked: the wallet cannot receive USDC yet, or has no X account to check the post against", () => {
    const html = renderToStaticMarkup(createElement(SubmitForm, { campaignSlug: "c", payTo: "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A", locked: true }));
    const input = html.match(/<input[^>]*name="workUrl"[^>]*>/)?.[0] ?? "";
    expect(input).toMatch(/\bdisabled=""/);
  });

  it("gates on the same schema the server enforces", () => {
    expect(submissionUrlSchema.safeParse("https://example.com/post").success).toBe(false);
    expect(submissionUrlSchema.safeParse("https://x.com/deniz_k/status/1841200000000000000").success).toBe(true);
  });
});

describe("submit gate", () => {
  it("enables for x.com and twitter.com status links", () => {
    expect(urlGate("https://x.com/deniz_k/status/1841200000000000000")).toEqual({ valid: true, wrong: false });
    expect(urlGate("https://twitter.com/deniz_k/status/1841200000000000000")).toEqual({ valid: true, wrong: false });
  });

  it("stays disabled with the hint for a URL that is not an X post", () => {
    expect(urlGate("https://example.com/not-an-x-post")).toEqual({ valid: false, wrong: true });
  });

  it("stays disabled without the hint while a short input is still being typed", () => {
    expect(urlGate("https://x.c")).toEqual({ valid: false, wrong: false });
    expect(urlGate("")).toEqual({ valid: false, wrong: false });
  });
});

const NOW = Date.UTC(2026, 9, 1);

describe("stageOf", () => {
  it("is open when the campaign is open", () => {
    expect(stageOf({ open: true, closedAt: null, deadlineAt: new Date(NOW + 1) }, NOW)).toBe("open");
  });
  it("is closed when closedAt is set", () => {
    expect(stageOf({ open: false, closedAt: new Date(NOW - 1), deadlineAt: new Date(NOW - 2) }, NOW)).toBe("closed");
  });
  it("is ended when the deadline has passed", () => {
    expect(stageOf({ open: false, closedAt: null, deadlineAt: new Date(NOW - 1) }, NOW)).toBe("ended");
  });
  it("is unfunded when not open with a future deadline", () => {
    expect(stageOf({ open: false, closedAt: null, deadlineAt: new Date(NOW + 1) }, NOW)).toBe("unfunded");
    expect(stageOf({ open: false, closedAt: null, deadlineAt: new Date(NOW + 1), funded: false }, NOW)).toBe("unfunded");
  });
  it("is barred when it was never funded and nobody can fund it any more, until its deadline is over too", () => {
    const c = { open: false, closedAt: null, deadlineAt: new Date(NOW + 1), funded: false, barred: true };
    expect(stageOf(c, NOW)).toBe("barred");
    expect(stageOf({ ...c, deadlineAt: new Date(NOW) }, NOW)).toBe("ended");
    expect(stageOf({ ...c, closedAt: new Date(NOW) }, NOW)).toBe("closed");
  });
  it("is paused when the money is in and the deadline ahead, yet no post is taken", () => {
    expect(stageOf({ open: false, closedAt: null, deadlineAt: new Date(NOW + 1), funded: true }, NOW)).toBe("paused");
  });
});

function submission(status: Submission["status"]): Submission {
  return { id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/1", postId: "1", fundingSource: null, status, submittedAt: new Date(NOW), postCheckedAt: null, postMissingAt: null, postHiddenAt: null, postRemovedAt: null, postLatestId: null, withdrawnAt: null, xUserId: null };
}

function decision(id: string, outcome: "PASS" | "FAIL", txHash: string | null): Decision {
  return {
    id,
    submissionId: "sub_1",
    reviewerPubkey: "G_REV",
    outcome,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
    signals: {},
    note: "n",
    appealOf: null,
    canonicalJson: "{}",
    decisionHash: "h",
    ledgerKey: `pw:${id}`,
    txHash,
    decidedAt: new Date(NOW),
  };
}

function payout(status: Payout["status"], releaseTxHash: string | null): Payout {
  return { id: "pay_1", submissionId: "sub_1", milestoneIndex: 1, place: null, amount: "5", status, releaseTxHash, releasedAt: null, createdAt: new Date(NOW) };
}

function mine(status: Submission["status"], decisions: Decision[], p: Payout | null = null): MySubmission {
  return { submission: submission(status), decisions, payout: p };
}

describe("timelineView", () => {
  it("is not paid when released without a release tx", () => {
    expect(timelineView(mine("decided", [decision("d1", "PASS", "tx")], payout("released", null)), true).paid).toBeNull();
  });

  it("is not paid when only approved", () => {
    expect(timelineView(mine("decided", [decision("d1", "PASS", "tx")], payout("approved", null)), true).paid).toBeNull();
  });

  it("is paid when released with a release tx", () => {
    expect(timelineView(mine("paid", [decision("d1", "PASS", "tx")], payout("released", "rtx")), true).paid?.releaseTxHash).toBe("rtx");
  });

  it("does not show a decision without a tx hash as decided", () => {
    const v = timelineView(mine("pending", [decision("d1", "FAIL", null)]), true);
    expect(v.recorded).toHaveLength(0);
    expect(v.unrecorded).toBe(true);
    expect(v.canAppeal).toBe(false);
  });

  it("offers a re-review on a recorded FAIL with one decision while open", () => {
    expect(timelineView(mine("rejected", [decision("d1", "FAIL", "tx")]), true).canAppeal).toBe(true);
  });

  it("offers no re-review when the campaign is closed or after two decisions", () => {
    expect(timelineView(mine("rejected", [decision("d1", "FAIL", "tx")]), false).canAppeal).toBe(false);
    const failed = mine("rejected", [decision("d1", "FAIL", "tx")]);
    // The server refuses one for a post that was deleted on X.
    expect(timelineView({ ...failed, submission: { ...failed.submission, postRemovedAt: new Date() } }, true).canAppeal).toBe(false);
    expect(timelineView(mine("rejected", [decision("d1", "FAIL", "tx"), decision("d2", "FAIL", "tx2")]), true).canAppeal).toBe(false);
  });
});

describe("canSubmitPost", () => {
  const withdrawn = (): MySubmission => ({ ...mine("rejected", []), submission: { ...submission("rejected"), withdrawnAt: new Date(NOW), postRemovedAt: new Date(NOW) } });

  it("lets in who has no submission, and who has only one that was withdrawn", () => {
    expect(canSubmitPost("open", null)).toBe(true);
    expect(canSubmitPost("open", withdrawn())).toBe(true);
  });

  it("keeps out a wallet whose submission holds its place, a removed post that failed or was paid included", () => {
    expect(canSubmitPost("open", mine("pending", []))).toBe(false);
    expect(canSubmitPost("open", { ...mine("rejected", []), submission: { ...submission("rejected"), postRemovedAt: new Date(NOW) } })).toBe(false);
  });

  it("is only ever true on an open campaign", () => {
    for (const stage of ["paused", "ended", "closed", "unfunded"] as const) {
      expect(canSubmitPost(stage, null)).toBe(false);
      expect(canSubmitPost(stage, withdrawn())).toBe(false);
    }
  });
});

describe("prizeStep (winner campaign)", () => {
  const open = { closedAt: null, deadlineAt: new Date(NOW + 86_400_000), placesLeft: 3 };
  const ended = { closedAt: null, deadlineAt: new Date(NOW - 60_000), placesLeft: 3 };
  const closed = { closedAt: new Date(NOW), deadlineAt: new Date(NOW - 60_000), placesLeft: 3 };
  const step = (m: MySubmission, c: { closedAt: Date | null; deadlineAt: Date; placesLeft: number; inReview?: number }) => prizeStep(m, timelineView(m, false), c, NOW);
  const won = (status: Payout["status"], tx: string | null): Payout => ({ ...payout(status, tx), place: 2, amount: "30" });

  it("a pass waits for the deadline, then for the funder's pick, and is not selected once closed without a place", () => {
    const m = mine("decided", [decision("d1", "PASS", "tx")]);
    expect(step(m, open)).toEqual({ kind: "after-deadline" });
    expect(step(m, ended)).toEqual({ kind: "picking" });
    expect(step(m, closed)).toEqual({ kind: "not-selected" });
  });

  it("after the deadline a pass waits for the reviews first: the funder can give no place while a post is in review", () => {
    const pass = mine("decided", [decision("d1", "PASS", "tx")]);
    const reviewing = { ...ended, inReview: 1 };
    expect(step(pass, reviewing)).toEqual({ kind: "reviews-first" });
    // Before the deadline nobody is picked anyway, and what rules a prize out is said first.
    expect(step(pass, { ...open, inReview: 1 })).toEqual({ kind: "after-deadline" });
    expect(step(pass, { ...reviewing, placesLeft: 0 })).toEqual({ kind: "not-selected" });
    expect(prizeStep(pass, timelineView(pass, false), { ...reviewing, blocked: true }, NOW)).toEqual({ kind: "blocked" });
    expect(prizeStep(pass, timelineView(pass, false), { ...reviewing, funderBlocked: true }, NOW)).toEqual({ kind: "on-hold" });
    const placed = mine("decided", [decision("d1", "PASS", "tx")], won("approved", null));
    expect(step(placed, reviewing)).toMatchObject({ kind: "won" });
  });

  it("after the deadline with every place given, a pass without one is not selected even before close", () => {
    expect(step(mine("decided", [decision("d1", "PASS", "tx")]), { ...ended, placesLeft: 0 })).toEqual({ kind: "not-selected" });
  });

  it("names the place won, and the release once it is on chain", () => {
    expect(step(mine("decided", [decision("d1", "PASS", "tx")], won("approved", null)), { ...ended, placesLeft: 0 })).toEqual({ kind: "won", place: 2, amount: "30" });
    expect(step(mine("paid", [decision("d1", "PASS", "tx")], won("released", "rtx")), closed)).toEqual({ kind: "paid", place: 2, amount: "30", releaseTxHash: "rtx" });
  });

  it("a prize that is still open in the records after the close, or while one is on its way, waits for no signature", () => {
    const m = mine("decided", [decision("d1", "PASS", "tx")], won("approved", null));
    expect(step(m, closed)).toEqual({ kind: "unrecorded", place: 2, amount: "30" });
    expect(prizeStep(m, timelineView(m, false), { ...ended, closing: true }, NOW)).toEqual({ kind: "unrecorded", place: 2, amount: "30" });
  });

  it("a prize whose dispute was settled without this wallet is not paid, before and after the close", () => {
    const m = mine("decided", [decision("d1", "PASS", "tx")], won("failed", null));
    for (const c of [ended, closed]) expect(step(m, c)).toEqual({ kind: "not-paid", place: 2 });
  });

  it("a fail is never not selected, and a post in review only might be", () => {
    expect(step(mine("rejected", [decision("d1", "FAIL", "tx")]), closed)).toEqual({ kind: "needs-pass" });
    expect(step(mine("pending", []), open)).toEqual({ kind: "if-passes" });
    expect(step(mine("pending", []), ended)).toEqual({ kind: "if-passes-now" });
  });

  it("with every place given, a fail that can still ask and a pending re-review learn that a pass wins nothing", () => {
    const full = { ...ended, placesLeft: 0 };
    const fail = mine("rejected", [decision("d1", "FAIL", "tx")]);
    expect(prizeStep(fail, timelineView(fail, true), full, NOW)).toEqual({ kind: "none-left" });
    expect(step(mine("appealed", [decision("d1", "FAIL", "tx")]), full)).toEqual({ kind: "none-left" });
    expect(step(mine("pending", []), full)).toEqual({ kind: "none-left" });
    // No re-review left to ask for, or places still free: nothing changes.
    const final = mine("rejected", [decision("d1", "FAIL", "tx"), decision("d2", "FAIL", "tx2")]);
    expect(prizeStep(final, timelineView(final, true), full, NOW)).toEqual({ kind: "needs-pass" });
    expect(prizeStep(fail, timelineView(fail, true), ended, NOW)).toEqual({ kind: "needs-pass" });
    // Before the deadline no place can be given, whatever the count says.
    expect(step(mine("pending", []), { ...open, placesLeft: 0 })).toEqual({ kind: "if-passes" });
  });

  it("a blocked wallet without a place cannot win one; a place it already has stays", () => {
    const pass = mine("decided", [decision("d1", "PASS", "tx")]);
    for (const c of [open, ended]) expect(prizeStep(pass, timelineView(pass, false), { ...c, blocked: true }, NOW)).toEqual({ kind: "blocked" });
    expect(prizeStep(mine("pending", []), timelineView(mine("pending", []), false), { ...open, blocked: true }, NOW)).toEqual({ kind: "blocked" });
    expect(prizeStep(pass, timelineView(pass, false), { ...closed, blocked: true }, NOW)).toEqual({ kind: "not-selected" });
    const placed = mine("decided", [decision("d1", "PASS", "tx")], won("approved", null));
    expect(prizeStep(placed, timelineView(placed, false), { ...ended, blocked: true }, NOW)).toMatchObject({ kind: "won" });
  });

  it("while the funder is blocked no prize can be given, so nobody reads that winners are being picked", () => {
    const pass = mine("decided", [decision("d1", "PASS", "tx")]);
    for (const c of [open, ended]) expect(prizeStep(pass, timelineView(pass, false), { ...c, funderBlocked: true }, NOW)).toEqual({ kind: "on-hold" });
    expect(prizeStep(pass, timelineView(pass, false), { ...ended, placesLeft: 0, funderBlocked: true }, NOW)).toEqual({ kind: "not-selected" });
  });
});

describe("payoutAhead", () => {
  const open = { prizes: null, closedAt: null, deadlineAt: new Date(Date.now() + 60_000), placesLeft: 0 };
  const ended = { ...open, prizes: ["5"], deadlineAt: new Date(Date.now() - 60_000) };
  const ahead = (m: MySubmission, c: Parameters<typeof payoutAhead>[1]) => payoutAhead(m, c);
  const pass = mine("decided", [decision("d1", "PASS", "tx")]);

  it("is true while a pass can still be paid, or a payout is on its way", () => {
    expect(ahead(pass, open)).toBe(true);
    expect(ahead(pass, { ...ended, placesLeft: 1 })).toBe(true);
    expect(ahead(mine("decided", [decision("d1", "PASS", "tx")], payout("approved", null)), ended)).toBe(true);
  });

  it("is false once paid, without a pass, or when nothing more can be paid", () => {
    expect(ahead(mine("paid", [decision("d1", "PASS", "tx")], payout("released", "rtx")), open)).toBe(false);
    expect(ahead(mine("pending", []), open)).toBe(false);
    expect(ahead(mine("rejected", [decision("d1", "FAIL", "tx")]), open)).toBe(false);
    expect(ahead(pass, { ...open, closedAt: new Date() })).toBe(false);
    expect(ahead(pass, ended)).toBe(false);
    for (const c of [open, { ...ended, placesLeft: 1 }]) expect(ahead(mine("decided", [decision("d1", "PASS", "tx")], payout("failed", null)), c)).toBe(false);
  });

  it("is false for a payout that is over on the escrow, as each is once the campaign can be closed", () => {
    const given = mine("decided", [decision("d1", "PASS", "tx")], payout("approved", null));
    for (const c of [open, ended]) {
      expect(ahead(given, { ...c, closedAt: new Date() })).toBe(false);
      expect(ahead(given, { ...c, closing: true })).toBe(false);
    }
  });

  it("is false for a pass without a prize while the campaign is being closed: no new one is given", () => {
    expect(ahead(pass, { ...open, closing: true })).toBe(false);
    expect(ahead(pass, { ...ended, placesLeft: 1, closing: true })).toBe(false);
  });

  it("is false for a blocked wallet, unless its payout already exists", () => {
    expect(ahead(pass, { ...open, blocked: true })).toBe(false);
    expect(ahead(pass, { ...ended, placesLeft: 1, blocked: true })).toBe(false);
    expect(ahead(mine("decided", [decision("d1", "PASS", "tx")], payout("approved", null)), { ...ended, blocked: true })).toBe(true);
  });
});

describe("Timeline on a winner campaign", () => {
  const prizes = ["50", "30", "20"];
  const timeline = (m: MySubmission, c: { closedAt: Date | null; deadlineAt: Date }, placesLeft: number | null = null) =>
    renderToStaticMarkup(createElement(Timeline, { mine: m, campaign: { open: false, prizes, ...c }, placesLeft }));
  const ended = { closedAt: null, deadlineAt: new Date(Date.now() - 60_000) };
  const closed = { closedAt: new Date(), deadlineAt: new Date(Date.now() - 60_000) };
  const won = (status: Payout["status"], tx: string | null): Payout => ({ ...payout(status, tx), place: 2, amount: "30" });

  it("a won place waiting for release names the place and the prize, with no Paid row", () => {
    const html = timeline(mine("decided", [decision("d1", "PASS", "tx")], won("approved", null)), ended);
    expect(html).toContain("Won 2nd place · 30 USDC");
    expect(html).not.toMatch(/>Paid</);
    // The same submission on a per-post campaign has the Paid row this one leaves out.
    const legacy = renderToStaticMarkup(createElement(Timeline, { mine: mine("decided", [decision("d1", "PASS", "tx")]), campaign: { open: false, prizes: null, ...ended } }));
    expect(legacy).toMatch(/>Paid</);
  });

  it("a payout settled on the escrow without this wallet says so, and promises no release, on both kinds", () => {
    const m = mine("decided", [decision("d1", "PASS", "tx")], won("failed", null));
    const legacy = renderToStaticMarkup(createElement(Timeline, { mine: { ...m, payout: payout("failed", null) }, campaign: { open: false, prizes: null, ...ended } }));
    for (const html of [timeline(m, ended), legacy]) {
      expect(html).toMatch(/>(2nd place · )?Not paid</);
      expect(html).toContain("disputed on the escrow contract and settled without paying this wallet");
      expect(html).not.toContain("once the funder signs");
    }
  });

  it("a released prize shows the place, the amount and its transaction", () => {
    const html = timeline(mine("paid", [decision("d1", "PASS", "tx")], won("released", "rtx")), closed);
    expect(html).toContain("Won 2nd place");
    expect(html).toContain("30 USDC");
    expect(html).toContain("released");
    expect(html).not.toMatch(/>Paid</);
  });

  it("a pass without a place reads Not selected once closed, or once no place is left", () => {
    const m = mine("decided", [decision("d1", "PASS", "tx")]);
    for (const html of [timeline(m, closed), timeline(m, ended, 0)]) {
      expect(html).toContain("Not selected");
      expect(html).not.toMatch(/>Paid</);
    }
    expect(timeline(m, ended, 1)).toContain("The funder is picking the winners");
  });
});

describe("X connect step", () => {
  const signedIn = { signedIn: true, connected: false };
  const step = (props: { connected: boolean; available?: boolean; notice?: XNotice | null }) =>
    renderToStaticMarkup(createElement(XConnectStep, { campaignSlug: "camp-1", wallet: "G_ME", available: true, notice: null, ...props }));

  it("offers a plain link that starts the flow for this campaign, and shows no account detail", () => {
    const html = step({ connected: false });
    expect(html).toMatch(/<a[^>]*href="\/api\/x\/connect\?slug=camp-1&amp;wallet=G_ME"[^>]*>Connect X<\/a>/);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("X account connected");
  });

  it("says what X will ask for and what Proofwork reads", () => {
    const html = step({ connected: false });
    // X's own page names both for the scopes the app asks (docs/screenshots/live-07-sign-in-with-x.jpg).
    expect(html).toContain("every post and every account you can view, protected ones too");
    expect(html).toContain("Proofwork reads only the account&#x27;s ID");
    expect(html).not.toContain("no access to post");
  });

  it("says, before connecting, that submitting needs the connection and a post from that account", () => {
    const html = step({ connected: false });
    expect(html).toContain("You can submit once it is connected, and only a post written by that account is accepted.");
  });

  it("says connected, with no link to connect again", () => {
    const html = step({ connected: true });
    expect(html).toContain("X account connected");
    expect(html).not.toContain("/api/x/connect");
  });

  it("says, once connected, that the post must be written by this account", () => {
    const html = step({ connected: true });
    expect(html).toContain("Submit a post written by this account.");
    expect(html).toContain("a post from another account is refused");
  });

  it("says where to see or change the connected account", () => {
    expect(step({ connected: true })).toMatch(/Wrong account\?.*<a[^>]*href="\/profile\?tab=settings&amp;section=connections"[^>]*>Settings<\/a>/);
  });

  it("links what Proofwork stores next to the connect link", () => {
    expect(step({ connected: false })).toMatch(/href="\/data"/);
    expect(step({ connected: false })).toContain("keeps that and when it was connected");
    expect(step({ connected: true })).not.toContain('href="/data"');
  });

  it("offers another way only after the person tapped the link, came back and is still not connected", () => {
    expect(showOtherWay({ tapped: true, back: true, refreshing: false })).toBe(true);
    // The page is asked again first: when it finds the connection, the link and this hint are gone.
    expect(showOtherWay({ tapped: true, back: true, refreshing: true })).toBe(false);
    expect(showOtherWay({ tapped: true, back: false, refreshing: false })).toBe(false);
    expect(showOtherWay({ tapped: false, back: true, refreshing: false })).toBe(false);
    expect(step({ connected: false })).not.toContain("computer");
  });

  it("explains a return to another browser, signed in there or not", () => {
    expect(xNotice("elsewhere", { signedIn: false, connected: false })).toEqual({
      tone: "fail",
      text: "X brought you back in a different browser or after more than 10 minutes, so nothing is connected yet. Stay in this browser: connect the same wallet here, then press Connect X again.",
    });
    expect(xNotice("elsewhere", signedIn)).toEqual({
      tone: "fail",
      text: "X brought you back in a different browser or after more than 10 minutes, so nothing is connected yet. Stay in this browser: check that this is the same wallet, then press Connect X again.",
    });
  });

  it("shows that explanation on the campaign page to a visitor who is signed out there", () => {
    const c = { slug: "camp-1", prizes: null, closedAt: null, deadlineAt: new Date(Date.now() + 86_400_000), open: true } as PublicCampaign;
    const notice = xNotice("elsewhere", { signedIn: false, connected: false });
    const html = renderToStaticMarkup(createElement(SubmissionPanel, { c, stage: "open", signedIn: false, pubkey: null, mine: null, xConnected: false, xAvailable: true, xNote: notice }));
    expect(html).toMatch(/<p role="alert" class="[^"]*text-fail[^"]*">X brought you back in a different browser/);
  });

  it("shows a failed attempt as an alert under the link", () => {
    const html = step({ connected: false, notice: xNotice("taken", signedIn) });
    expect(html).toMatch(/<p role="alert" class="[^"]*text-fail[^"]*">This X account is or was connected to another wallet\. Disconnect it in that wallet&#x27;s settings first\. If you cannot, write to @proofworkapp on X\.<\/p>/);
    expect(html).toContain("Connect X");
  });

  it("shows a cancelled attempt as a status, not an alert", () => {
    const html = step({ connected: false, notice: xNotice("cancelled", signedIn) });
    expect(html).toMatch(/<p role="status" class="[^"]*text-muted[^"]*">The X connection was cancelled\. Nothing was saved\.<\/p>/);
    expect(html).not.toContain('role="alert"');
  });

  it("keeps the connected state and says the wallet already has an account", () => {
    const html = step({ connected: true, notice: xNotice("wallet_bound", { signedIn: true, connected: true }) });
    expect(html).toContain("X account connected");
    expect(html).toMatch(/<p role="alert"[^>]*>This wallet already has an X account\. It stays connected to that one\.<\/p>/);
    expect(html).not.toContain("/api/x/connect");
  });

  it("is muted with nothing to press, and no red message, when X is not configured", () => {
    const html = step({ connected: false, available: false, notice: xNotice("unavailable", signedIn) });
    expect(html).toContain("Connect your X account");
    expect(html).toContain("Not available yet.");
    expect(html).toContain("Submissions aren&#x27;t possible until Proofwork can check with X who wrote a post.");
    expect(html).not.toContain("<a");
    expect(html).not.toContain("/api/x/connect");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("text-fail");
  });

  it("still says connected when X is not configured any more, and that submissions are not possible", () => {
    const html = step({ connected: true, available: false });
    expect(html).toContain("X account connected");
    expect(html).toContain("Submissions aren&#x27;t possible until Proofwork can check with X who wrote a post.");
    expect(html).not.toContain("Submit a post written by this account.");
    expect(html).not.toContain("/api/x/connect");
  });

  it("has a message and a tone for every outcome a failed attempt can return with", () => {
    expect(xNotice("taken", signedIn)).toEqual({ tone: "fail", text: "This X account is or was connected to another wallet. Disconnect it in that wallet's settings first. If you cannot, write to @proofworkapp on X." });
    expect(xNotice("cancelled", signedIn)).toEqual({ tone: "muted", text: "The X connection was cancelled. Nothing was saved." });
    expect(xNotice("retry", signedIn)).toEqual({ tone: "fail", text: "That X sign-in could not be completed. Try again." });
    expect(xNotice("x_failed", signedIn)).toEqual({ tone: "fail", text: "X did not answer. Try again in a moment." });
    expect(xNotice("unavailable", signedIn)).toEqual({ tone: "fail", text: "X sign-in is not available right now." });
    expect(xNotice("rate_limited", signedIn)).toEqual({ tone: "fail", text: "Too many attempts. Try again in a few minutes." });
    expect(xNotice("other_wallet", signedIn)).toEqual({
      tone: "fail",
      text: "The page was open for another wallet than the one signed in to this browser now, so nothing was connected. It shows the wallet signed in now: if that is the right one, press Connect X again.",
    });
    expect(xNotice("wallet_bound", { signedIn: true, connected: true })).toEqual({
      tone: "fail",
      text: "This wallet already has an X account. It stays connected to that one.",
    });
    expect(xNotice("signin", { signedIn: false, connected: false })).toEqual({
      tone: "muted",
      text: "Connect your wallet first, then connect your X account.",
    });
  });

  it("never claims a connection from the URL: connected comes from the database alone", () => {
    expect(xNotice("connected", signedIn)).toBeNull();
    expect(xNotice("connected", { signedIn: false, connected: false })).toBeNull();
    expect(xNotice(null, signedIn)).toBeNull();
    expect(xExploreNotice("connected")).toBeNull();
  });

  it("drops a message that no longer fits the wallet", () => {
    for (const outcome of X_OUTCOMES) {
      if (outcome !== "wallet_bound") expect(xNotice(outcome, { signedIn: true, connected: true })).toBeNull();
      if (outcome !== "signin" && outcome !== "elsewhere") expect(xNotice(outcome, { signedIn: false, connected: false })).toBeNull();
    }
    expect(xNotice("signin", signedIn)).toBeNull();
    expect(xNotice("wallet_bound", signedIn)).toBeNull();
  });

  it("has a message on the campaign list for an attempt that names no campaign", () => {
    expect(xExploreNotice("retry")).toEqual({ tone: "fail", text: "That X sign-in could not be completed. Open the campaign and try again." });
    expect(xExploreNotice("signin")).toEqual({ tone: "muted", text: "Connect your wallet on the campaign page first, then connect your X account." });
    expect(xExploreNotice("x_failed")).toEqual({ tone: "fail", text: "The X sign-in did not go through. Open the campaign and try again in a moment." });
    expect(xExploreNotice("rate_limited")).toEqual({ tone: "fail", text: "Too many attempts. Try again in a few minutes." });
    for (const outcome of ["connected", "taken", "wallet_bound", "cancelled", "unavailable"] as const) expect(xExploreNotice(outcome)).toBeNull();
    expect(xExploreNotice(null)).toBeNull();
  });

  it("reads only the fixed outcome codes from the URL and returns only to this site's own paths", () => {
    expect(xOutcomeSchema.safeParse("taken").success).toBe(true);
    for (const bad of ["", "TAKEN", "<script>", ["taken", "retry"], undefined]) expect(xOutcomeSchema.safeParse(bad).success).toBe(false);
    // The anchor puts the submit panel, where the message is, in view.
    expect(returnPath({ slug: "camp-1" }, "taken")).toBe("/c/camp-1?x=taken#submit");
    expect(noCampaignPath("retry")).toBe("/explore?x=retry");
  });
});
