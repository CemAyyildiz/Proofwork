import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReceiptCard } from "@/components/review-queue";
import {
  commitResult,
  commitState,
  draftFor,
  emptyDraft,
  keyAction,
  nextAfter,
  openItems,
  postBadgeAfter,
  queueCounts,
  ReviewClock,
  roundKey,
  shortcutAllowed,
  signalForKey,
  stepFrom,
  toggled,
  withPostBadge,
  withSignal,
  type Draft,
  type KeyInput,
  type Receipt,
  type ReviewItem,
} from "@/components/review-state";
import { SIGNALS } from "@/domain/rubric";

const item = (id: string): ReviewItem => ({
  submissionId: id,
  shortId: id,
  workUrl: `https://x.com/a/status/${id}`,
  submittedAt: "2026-10-12T10:00:00.000Z",
  status: "pending",
  postedAt: "2026-10-12T09:00:00.000Z",
  campaign: { id: "c1", slug: "c1", title: "Title", brief: "brief", deadlineAt: "2026-10-20T18:00:00.000Z", createdAt: "2026-10-10T10:00:00.000Z" },
  priorDecision: null,
  sharedFundingCount: 0,
  funderCreatedWallet: false,
  removedPaidPosts: 0,
  postMissingSince: null,
  postHiddenSince: null,
  postLatestId: null,
  xOtherWallets: 0,
});

const key = (k: string, more: Partial<KeyInput> = {}): KeyInput => ({ key: k, repeat: false, metaKey: false, ctrlKey: false, altKey: false, target: { tagName: "BODY" }, ...more });

/** Every question answered yes. */
const passing = (): Draft => SIGNALS.reduce((d, s) => withSignal(d, s.id, true), emptyDraft());

/** Every question answered, three of them no: a FAIL draft. */
const failing = (): Draft => withSignal(withSignal(withSignal(passing(), "task_done", false), "not_spam", false), "content_original", false);

describe("review queue navigation", () => {
  it("steps through the queue and wraps at both ends", () => {
    const ids = ["a", "b", "c"];
    expect(stepFrom(ids, "a", 1)).toBe("b");
    expect(stepFrom(ids, "c", 1)).toBe("a");
    expect(stepFrom(ids, "a", -1)).toBe("c");
    expect(stepFrom(ids, "gone", 1)).toBe("a");
    expect(stepFrom([], "a", 1)).toBeNull();
  });

  it("moves on to the item that followed the one that left", () => {
    expect(nextAfter(["a", "b", "c"], "a")).toBe("b");
    expect(nextAfter(["a", "b", "c"], "b")).toBe("c");
    expect(nextAfter(["a", "b", "c"], "c")).toBe("a");
    expect(nextAfter(["a"], "a")).toBeNull();
  });

  it("skips every item leaving with it, as when a campaign closed", () => {
    expect(nextAfter(["a", "b", "c", "d"], "a", new Set(["b", "c"]))).toBe("d");
    expect(nextAfter(["a", "b", "c", "d"], "c", new Set(["d", "a"]))).toBe("b");
    expect(nextAfter(["a", "b"], "a", new Set(["b"]))).toBeNull();
  });

  it("reads N of M · K waiting, without counting an item someone else decided", () => {
    const items = ["a", "b", "c", "d"].map(item);
    const keys = (...ids: string[]) => new Set(ids.map((id) => roundKey(item(id))));
    const counts = (recorded: string[], gone: string[], current: string | null) => queueCounts(items, keys(...recorded), keys(...gone), current === null ? null : roundKey(item(current)));
    expect(counts([], [], "a")).toEqual({ position: 1, total: 4, waiting: 3 });
    expect(counts(["a"], [], "b")).toEqual({ position: 2, total: 4, waiting: 2 });
    // Skipped to the last open item.
    expect(counts(["a"], [], "d")).toEqual({ position: 4, total: 4, waiting: 2 });
    // "b" was decided elsewhere (409) and left the queue.
    expect(counts(["a"], ["b"], "c")).toEqual({ position: 2, total: 3, waiting: 1 });
    expect(counts(["a", "c", "d"], ["b"], null)).toEqual({ position: 0, total: 3, waiting: 0 });
  });
});

describe("drafts", () => {
  it("Skip then Previous shows the same signals, reason and note", () => {
    const ids = ["a", "b", "c"];
    const edited: Draft = { ...failing(), reason: "R03_TASK", note: "Reads like a template." };
    let drafts: ReadonlyMap<string, Draft> = new Map([["a", edited]]);
    const skipped = stepFrom(ids, "a", 1);
    expect(skipped).toBe("b");
    expect(draftFor(drafts, "b")).toEqual(emptyDraft());
    drafts = new Map(drafts).set("b", { ...emptyDraft(), note: "other" });
    const back = stepFrom(ids, skipped, -1);
    expect(back).toBe("a");
    expect(draftFor(drafts, "a")).toEqual(edited);
    expect(commitState(draftFor(drafts, "a"))).toMatchObject({ outcome: "FAIL", reasonCode: "R03_TASK", blocker: null });
  });

  it("starts every signal unanswered, and changing an answer clears the reason", () => {
    expect(emptyDraft().signals).toEqual(Object.fromEntries(SIGNALS.map((s) => [s.id, null])));
    const picked: Draft = { ...failing(), reason: "R02_ORIGINAL" };
    expect(withSignal(picked, "follows_brief", false).reason).toBe("");
    // Re-setting the same answer only moves the guide.
    expect(withSignal(picked, "task_done", false)).toEqual({ ...picked, guide: "task_done" });
  });
});

describe("record rule", () => {
  it("is ready only with a note of at least 3 characters and a reason set", () => {
    expect(commitState({ ...passing(), note: "ok, real task" })).toMatchObject({ outcome: "PASS", reasonCode: "R00_PASS", blocker: null });
    expect(commitState({ ...passing(), note: " ok " }).blocker).toMatch(/note/);
    expect(commitState({ ...failing(), note: "Reads like a template." }).blocker).toBe("Pick a primary reason to record.");
    expect(commitState(failing()).blocker).toBe("Pick a primary reason and write a note to record.");
    expect(commitState({ ...failing(), reason: "R03_TASK", note: "Tell us one thing you tried." }).blocker).toBeNull();
  });

  it("a note alone records nothing: every question needs the reviewer's own answer first", () => {
    const untouched = commitState({ ...emptyDraft(), note: "Looks good to me." });
    expect(untouched).toMatchObject({ outcome: null, answers: null, passCount: 0, reasonCode: "", blocker: "6 questions still to answer." });

    // Four yeses are enough to pass, but the record carries all six answers, so the last one is still asked for.
    const five = SIGNALS.slice(0, 5).reduce((d, s) => withSignal(d, s.id, true), emptyDraft());
    expect(commitState({ ...five, note: "Looks good to me." })).toMatchObject({ outcome: null, answers: null, passCount: 5, reasonCode: "", blocker: "1 question still to answer." });

    const six = withSignal(five, "not_spam", false);
    expect(commitState({ ...six, note: "Looks good to me." })).toMatchObject({
      outcome: "PASS",
      answers: { ...Object.fromEntries(SIGNALS.map((s) => [s.id, true])), not_spam: false },
      passCount: 5,
      reasonCode: "R00_PASS",
      blocker: null,
    });
  });

  it("never records a reason that is not one of the failed signals", () => {
    const stale: Draft = { ...failing(), reason: "R01_ACCOUNT", note: "Reads like a template." };
    expect(commitState(stale)).toMatchObject({ reasonCode: "", blocker: "Pick a primary reason to record." });
    expect(commitState(failing()).failedCodes).toEqual(["R02_ORIGINAL", "R03_TASK", "R06_SPAM"]);
  });
});

describe("review keyboard", () => {
  it("maps 1–6 to the rubric rows in order and nothing else", () => {
    expect(["1", "2", "3", "4", "5", "6"].map(signalForKey)).toEqual(SIGNALS.map((s) => s.id));
    expect(signalForKey("7")).toBeNull();
    expect(signalForKey("0")).toBeNull();
    expect(signalForKey("o")).toBeNull();
  });

  it("leaves keys to the note and selects but not to a focused rubric radio", () => {
    expect(shortcutAllowed({ tagName: "TEXTAREA" })).toBe(false);
    expect(shortcutAllowed({ tagName: "SELECT" })).toBe(false);
    expect(shortcutAllowed({ tagName: "INPUT", type: "text" })).toBe(false);
    expect(shortcutAllowed({ tagName: "DIV", isContentEditable: true })).toBe(false);
    expect(shortcutAllowed({ tagName: "INPUT", type: "radio" })).toBe(true);
    expect(shortcutAllowed({ tagName: "BODY" })).toBe(true);
    expect(shortcutAllowed(null)).toBe(true);
  });

  it("a number key answers yes first, then switches the answer", () => {
    expect(toggled(null)).toBe(true);
    expect(toggled(true)).toBe(false);
    expect(toggled(false)).toBe(true);
  });

  it("a held key acts once: repeats of 2 and of ⌘↵ do nothing", () => {
    expect(keyAction(key("2"))).toEqual({ kind: "toggle", signal: "content_original" });
    expect(keyAction(key("2", { repeat: true }))).toBeNull();
    expect(keyAction(key("Enter", { metaKey: true }))).toEqual({ kind: "record" });
    expect(keyAction(key("Enter", { metaKey: true, repeat: true }))).toBeNull();
    expect(keyAction(key("o", { repeat: true }))).toBeNull();
  });

  it("records with ⌘ or Ctrl + ↵ from the note, and types single keys there", () => {
    const note = { tagName: "TEXTAREA" };
    expect(keyAction(key("Enter", { ctrlKey: true, target: note }))).toEqual({ kind: "record" });
    expect(keyAction(key("Enter", { target: note }))).toBeNull();
    expect(keyAction(key("3", { target: note }))).toBeNull();
    expect(keyAction(key("o", { target: { tagName: "INPUT", type: "text" } }))).toBeNull();
    expect(keyAction(key("O"))).toEqual({ kind: "open" });
    expect(keyAction(key("2", { altKey: true }))).toBeNull();
  });
});

describe("commit result", () => {
  const sub = item("s1");
  const result = (status: number, body: unknown = {}) => commitResult({ status, body }, sub, "R00_PASS");
  /** The decision may be on Stellar and public by then (review-no-answer.test.ts). */
  const NO_ANSWER = "Proofwork did not answer, so this decision may or may not be recorded. Record it again: if it was, the card says so.";
  const ok = { id: "dec_1", outcome: "PASS", reasonCode: "R00_PASS", ledgerKey: "pw:s1" };

  it("a 200 becomes a receipt that carries a tx hash only when one came back", () => {
    expect(result(200, { ...ok, txHash: "abc123" })).toEqual({
      kind: "recorded",
      receipt: { submissionId: "s1", shortId: "s1", campaignId: "c1", outcome: "PASS", reasonCode: "R00_PASS", decisionId: "dec_1", txHash: "abc123", resumed: false },
    });
    // The server finished an earlier attempt instead of recording this one.
    expect(result(200, { ...ok, outcome: "FAIL", reasonCode: "R06_SPAM", txHash: "abc123", resumed: true })).toMatchObject({
      kind: "recorded",
      receipt: { outcome: "FAIL", reasonCode: "R06_SPAM", resumed: true },
    });
    for (const txHash of [null, "", 42, undefined]) {
      expect(result(200, { ...ok, txHash })).toMatchObject({ kind: "recorded", receipt: { txHash: null } });
    }
  });

  it("a 200 without a decision id is not shown as recorded", () => {
    expect(result(200, {})).toEqual({ kind: "error", message: NO_ANSWER });
  });

  it("says that nothing was recorded only when Stellar refused the transaction, and that it does not know when no answer came", () => {
    expect(result(502, { error: "LEDGER", message: 'decision commit rejected: {"transaction":"tx_bad_seq"}' })).toEqual({ kind: "error", message: "Stellar refused the transaction, so nothing was recorded. Try again." });
    expect(result(504, "<html>Gateway Timeout</html>")).toEqual({ kind: "error", message: NO_ANSWER });
    expect(result(500, { error: "INTERNAL", message: "internal error" })).toEqual({ kind: "error", message: NO_ANSWER });
    expect(result(0)).toEqual({ kind: "error", message: NO_ANSWER });
    expect(result(502, { error: "X", message: "couldn't check the post with X, try again" })).toEqual({ kind: "error", message: "Couldn't check the post with X. Try again." });
    expect(result(429, { message: "too many requests" })).toEqual({ kind: "error", message: "Too many decisions in a short time. Wait a few minutes." });
    expect(result(400, { message: "reason must be one of the failed signals: R03_TASK" })).toEqual({ kind: "error", message: "Reason must be one of the failed signals: R03_TASK." });
  });

  it("says what the server says when the ledger is busy, low or has not confirmed yet", () => {
    expect(result(502, { error: "LEDGER", message: "the decision was sent but the network has not confirmed it yet; try again in two minutes" })).toEqual({
      kind: "error",
      message: "The decision was sent but the network has not confirmed it yet; try again in two minutes.",
    });
    expect(result(503, { error: "UNAVAILABLE", message: "busy, try again in a minute" })).toEqual({ kind: "error", message: "Busy, try again in a minute." });
  });

  /** An answer as the server gives it: the reason is what the card goes by, so the wording here is deliberately not the server's. */
  const refused = (status: number, reason: string | null, message = "worded some other way") =>
    result(status, { error: status === 403 ? "FORBIDDEN" : "CONFLICT", message, details: reason === null ? null : { reason } });

  it("asks to connect again on 401, keeping the answers", () => {
    expect(result(401, { error: "UNAUTHENTICATED", message: "authentication required" })).toEqual({
      kind: "error",
      message: "Your sign-in ended. Press Connect wallet, then record again; your answers are kept.",
    });
  });

  it("a wallet that lost the reviewer role is sent to the operator, not to sign in again", () => {
    expect(refused(403, "reviewer_role")).toEqual({ kind: "error", message: "This wallet no longer has the reviewer role, so nothing was recorded. Ask the operator; your answers are kept while this page stays open." });
  });

  it("a campaign the reviewer has a part in takes its posts out of the queue, with the server's reason", () => {
    expect(refused(403, "own_campaign", "you entered this campaign, so you cannot review its submissions")).toEqual({
      kind: "left",
      scope: "campaign",
      notice: "You entered this campaign, so you cannot review its submissions. The campaign's submissions left your queue.",
    });
  });

  it("any other 403 gives the server's own words", () => {
    expect(refused(403, "blocked", "this wallet is blocked")).toEqual({ kind: "error", message: "This wallet is blocked." });
    expect(refused(403, null, "not allowed")).toEqual({ kind: "error", message: "Not allowed." });
  });

  it("an item decided elsewhere leaves with a notice; one this reviewer decided before says so", () => {
    expect(refused(409, "already_decided")).toEqual({ kind: "left", scope: "item", notice: "Already decided by another reviewer. The submission left the queue." });
    expect(refused(409, "decided_by_you")).toEqual({ kind: "left", scope: "item", notice: "Your decision on this submission is already recorded. It is in the review log." });
  });

  it("a deleted post leaves the queue with a notice; a missing one stays with its message and the badge", () => {
    expect(refused(409, "post_removed")).toEqual({ kind: "left", scope: "item", notice: "The post was removed from X. The submission left the queue." });
    expect(refused(409, "post_missing", "Post not found on X. Try again after 10 minutes.")).toEqual({
      kind: "error",
      message: "Post not found on X. Try again after 10 minutes.",
      postMissing: true,
    });
  });

  it("a repost stays with its answers and says how to record the FAIL it can only be", () => {
    expect(refused(409, "post_repost", "This is a repost of another post, so it cannot pass or win a prize")).toEqual({
      kind: "error",
      message:
        "This is a repost of another post, so it cannot pass or win a prize. A FAIL takes three No answers: nothing in a repost was written by this person, so answer No to “Content original”, “Task actually done” and “Follows the brief”.",
    });
  });

  it("a post whose author is protected or suspended stays with its message and the not-visible badge, never leaves as deleted", () => {
    expect(refused(409, "post_hidden", "Post not visible on X (protected or suspended account)")).toEqual({
      kind: "error",
      message: "Post not visible on X (protected or suspended account).",
      postHidden: true,
    });
  });

  it("a closed campaign takes all its items out; a missing submission leaves; any other 409 stays with its message", () => {
    expect(refused(409, "campaign_closed")).toEqual({ kind: "left", scope: "campaign", notice: "This campaign is closed. Its submissions left the queue." });
    expect(result(404, { message: "submission not found" })).toEqual({ kind: "left", scope: "item", notice: "This submission no longer exists." });
    expect(refused(409, null, "appealed submission has no prior decision")).toEqual({ kind: "error", message: "Appealed submission has no prior decision." });
    // A reason this card does not know is not guessed at.
    expect(refused(409, "something_new", "try again later")).toEqual({ kind: "error", message: "Try again later." });
  });
});

describe("a re-review of a post decided in the same open page", () => {
  const first = item("a");
  const again: ReviewItem = { ...first, status: "appealed", priorDecision: { outcome: "FAIL", reasonCode: "R03_TASK", note: "No specifics." } };

  it("is open again, although its first round was recorded or left the queue here", () => {
    const done = new Set([roundKey(first)]);
    expect(openItems([first], done, new Set())).toEqual([]);
    expect(openItems([again], done, new Set())).toEqual([again]);
    expect(openItems([again], new Set(), done)).toEqual([again]);
    expect(queueCounts([again], done, new Set(), roundKey(again))).toEqual({ position: 1, total: 1, waiting: 0 });
  });

  it("starts with an empty draft: the first round's answers belong to that round", () => {
    const drafts = new Map([[roundKey(first), { ...failing(), reason: "R03_TASK" as const, note: "No specifics." }]]);
    expect(draftFor(drafts, roundKey(first)).note).toBe("No specifics.");
    expect(draftFor(drafts, roundKey(again))).toEqual(emptyDraft());
  });
});

describe("receipt", () => {
  const receipt = (txHash: string | null, resumed = false): Receipt => ({
    submissionId: "sub_1",
    shortId: "q4t9xw2m",
    campaignId: "cmp_1",
    outcome: "FAIL",
    reasonCode: "R03_TASK",
    decisionId: "dec_1",
    txHash,
    resumed,
  });
  const render = (txHash: string | null, resumed = false) =>
    renderToStaticMarkup(createElement(ReceiptCard, { receipt: receipt(txHash, resumed), hasNext: true, onNext: () => undefined, advanceMs: 1500 }));

  it("says so when an earlier attempt was recorded instead, and does not move on by itself", () => {
    const html = render("a".repeat(64), true);
    expect(html).toContain("An earlier attempt had already been sent to Stellar, so that decision was recorded. The answers you just gave were not.");
    expect(html).not.toContain("animate-grow");
    const own = render("a".repeat(64));
    expect(own).not.toContain("earlier attempt");
    expect(own).toContain("animate-grow");
  });

  it("says on-chain and links the explorer only with a tx hash", () => {
    const html = render("a".repeat(64));
    expect(html).toContain("Recorded on-chain");
    expect(html).toContain(`https://stellar.expert/explorer/testnet/tx/${"a".repeat(64)}`);
    expect(html).toContain('href="/verify/dec_1"');
    expect(html).not.toContain("/review-log");
  });

  it("without a tx hash says recorded and links the review log instead", () => {
    const html = render(null);
    expect(html).toContain(">Recorded<");
    expect(html).not.toContain("on-chain");
    expect(html).not.toContain("stellar.expert");
    expect(html).toContain('href="/api/campaigns/cmp_1/review-log"');
    expect(html).toContain('href="/verify/dec_1"');
  });
});

describe("review clock", () => {
  it("counts only the time an item is on screen", () => {
    const clock = new ReviewClock();
    clock.resume(0);
    clock.lap("task_done", 4_000);
    clock.pause(10_000);
    // Skipped for a minute, then back.
    clock.resume(70_000);
    clock.lap("not_spam", 73_000);
    expect(clock.totalSeconds(75_000)).toBe(15);
    expect(clock.perSignal).toEqual({ task_done: 4, not_spam: 3 });
  });

  it("caps a review at 24 hours, the most the server accepts", () => {
    const clock = new ReviewClock();
    clock.resume(0);
    expect(clock.totalSeconds(25 * 3_600_000)).toBe(86_400);
  });

  it("caps one signal at 24 hours, the most the server accepts per signal", () => {
    const clock = new ReviewClock();
    clock.resume(0);
    clock.lap("task_done", 25 * 3_600_000);
    expect(clock.perSignal["task_done"]).toBe(86_400);
  });

  it("books nothing when the clock moves backwards", () => {
    const clock = new ReviewClock();
    clock.resume(10_000);
    clock.lap("task_done", 4_000);
    clock.lap("task_done", 6_000);
    expect(clock.perSignal["task_done"]).toBe(2);
    expect(clock.totalSeconds(5_000)).toBe(0);
  });
});

describe("post badges", () => {
  const T = "2026-12-10T10:00:00.000Z";
  const error = (more: { postMissing?: true; postHidden?: true } = {}) => ({ kind: "error" as const, message: "m", ...more });

  it("postBadgeAfter: missing or hidden since now, the earlier time when unchanged, none for any other failure", () => {
    expect(postBadgeAfter(error({ postMissing: true }), undefined, T)).toEqual({ kind: "missing", since: T });
    expect(postBadgeAfter(error({ postMissing: true }), { kind: "missing", since: "earlier" }, T)).toEqual({ kind: "missing", since: "earlier" });
    expect(postBadgeAfter(error({ postHidden: true }), { kind: "missing", since: "earlier" }, T)).toEqual({ kind: "hidden", since: T });
    expect(postBadgeAfter(error(), { kind: "hidden", since: "earlier" }, T)).toEqual({ kind: "none" });
  });

  it("withPostBadge: the session's badge replaces the other one, and none clears both, the server's included", () => {
    expect(withPostBadge(item("a"), undefined)).toEqual(item("a"));
    expect(withPostBadge(item("a"), { kind: "missing", since: T })).toMatchObject({ postMissingSince: T, postHiddenSince: null });
    expect(withPostBadge({ ...item("a"), postMissingSince: T }, { kind: "hidden", since: "later" })).toMatchObject({ postMissingSince: null, postHiddenSince: "later" });
    expect(withPostBadge({ ...item("a"), postHiddenSince: T }, { kind: "hidden", since: "later" })).toMatchObject({ postHiddenSince: T });
    expect(withPostBadge({ ...item("a"), postHiddenSince: T, postMissingSince: T }, { kind: "none" })).toMatchObject({ postMissingSince: null, postHiddenSince: null });
  });
});
