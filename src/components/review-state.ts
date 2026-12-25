import type { ReviewRefusal } from "@/domain/review-refusal";
import { completeSignals, evaluate, MAX_SIGNAL_SECONDS, SIGNALS, UNANSWERED, type Answers, type Outcome, type ReasonCode, type SignalId, type Signals } from "@/domain/rubric";
import { capital, clause } from "@/lib/format";

/** A queue item as the review page hands it to the browser: dates as ISO strings. */
export interface ReviewItem {
  submissionId: string;
  shortId: string;
  workUrl: string;
  submittedAt: string;
  status: string;
  /** When the post was written, from its ID (ISO); null when the link carries none. */
  postedAt: string | null;
  campaign: { id: string; slug: string; title: string; brief: string; deadlineAt: string; createdAt: string };
  priorDecision: { outcome: string; reasonCode: string; note: string } | null;
  /** Other submissions in the campaign linked by funding source; null = not checked. */
  sharedFundingCount: number | null;
  /** The campaign's funder created this contributor's wallet. */
  funderCreatedWallet: boolean;
  /** Paid posts of this contributor that X no longer has. */
  removedPaidPosts: number;
  /** X did not find the post at its last check, since this time (ISO); it is re-checked before a PASS. Null = found. */
  postMissingSince: string | null;
  /** X answered that the post's author is protected or suspended, since this time (ISO): PASS is refused while it lasts. Null = not hidden. */
  postHiddenSince: string | null;
  /** The post's newest version when it was edited on X after submission; null = not edited. */
  postLatestId: string | null;
  /** Other wallets the submission's X account has been bound to; 0 = none. */
  xOtherWallets: number;
}

/**
 * One round of review: a submission is reviewed once, and once more after the
 * contributor asks. Everything the page keeps while it stays open (answers,
 * clock, what was recorded) is kept under this key, so a re-review of a post
 * decided on the same page is open again and starts empty.
 */
export function roundKey(item: Pick<ReviewItem, "submissionId" | "status">): string {
  return `${item.submissionId}:${item.status}`;
}

/** The items still to decide: not recorded here, and not taken out of the queue (`gone`). Both hold round keys. */
export function openItems(items: readonly ReviewItem[], recorded: ReadonlySet<string>, gone: ReadonlySet<string>): ReviewItem[] {
  return items.filter((i) => !recorded.has(roundKey(i)) && !gone.has(roundKey(i)));
}

/** What a recorded decision leaves behind. `txHash` null: stored without an on-chain reference to show. */
export interface Receipt {
  submissionId: string;
  shortId: string;
  campaignId: string;
  outcome: Outcome;
  reasonCode: string;
  decisionId: string;
  txHash: string | null;
  /** The decision an earlier attempt had already sent, recorded in place of the answers just given. */
  resumed: boolean;
}

/** The note rule the server enforces (`decideSchema`): at least this many characters after trimming. */
export const NOTE_MIN = 3;

/** Seconds the server accepts for one review (`decideSchema.secondsTotal`). */
const MAX_REVIEW_SECONDS = 24 * 3600;

/** One round's unrecorded answers. Kept per round (`roundKey`) by the queue, so Skip and Previous lose nothing. */
export interface Draft {
  signals: Answers;
  reason: ReasonCode | "";
  note: string;
  /** The signal whose "fails when" text the guide shows. */
  guide: SignalId;
}

/** Every question starts unanswered on every card: what is recorded is what the reviewer answered. A funding warning informs and never presets an answer. */
export function emptyDraft(): Draft {
  return {
    signals: { ...UNANSWERED },
    reason: "",
    note: "",
    guide: SIGNALS[0].id,
  };
}

export function draftFor(drafts: ReadonlyMap<string, Draft>, round: string): Draft {
  return drafts.get(round) ?? emptyDraft();
}

/** Sets one signal and points the guide at it. Changing an answer clears the chosen reason: the failed set moved. */
export function withSignal(draft: Draft, id: SignalId, value: boolean): Draft {
  if (draft.signals[id] === value) return { ...draft, guide: id };
  return { ...draft, signals: { ...draft.signals, [id]: value }, reason: "", guide: id };
}

export interface CommitState {
  /** The answers as they are recorded; null while a question is open. */
  answers: Signals | null;
  /** What the answers come to; null while a question is open. */
  outcome: Outcome | null;
  /** The yeses so far. */
  passCount: number;
  /** Reason codes the reviewer may pick: the failed signals' codes. Empty on PASS. */
  failedCodes: ReasonCode[];
  /** What is recorded: R00_PASS on PASS, the picked failed-signal code on FAIL, "" while none is picked. */
  reasonCode: ReasonCode | "";
  /** Why the decision cannot be recorded yet; null when it can. */
  blocker: string | null;
}

/**
 * Whether a draft can be recorded, and what would be recorded. The record
 * button and the ⌘/Ctrl + ↵ shortcut both go through this: a decision is sent
 * only with every question answered, a note of at least NOTE_MIN characters
 * and a reason set.
 */
export function commitState(draft: Draft): CommitState {
  const answers = completeSignals(draft.signals);
  if (answers === null) {
    const open = SIGNALS.filter((s) => draft.signals[s.id] === null).length;
    return {
      answers,
      outcome: null,
      passCount: SIGNALS.filter((s) => draft.signals[s.id] === true).length,
      failedCodes: [],
      reasonCode: "",
      blocker: `${open} ${open === 1 ? "question" : "questions"} still to answer.`,
    };
  }
  const { outcome, passCount, failed } = evaluate(answers);
  const failedCodes = SIGNALS.filter((s) => failed.includes(s.id)).map((s) => s.failCode as ReasonCode);
  const reasonCode: ReasonCode | "" = outcome === "PASS" ? "R00_PASS" : draft.reason !== "" && failedCodes.includes(draft.reason) ? draft.reason : "";
  const noteShort = draft.note.trim().length < NOTE_MIN;
  const blocker =
    reasonCode === "" && noteShort
      ? "Pick a primary reason and write a note to record."
      : reasonCode === ""
        ? "Pick a primary reason to record."
        : noteShort
          ? `Write a note of at least ${NOTE_MIN} characters to record.`
          : null;
  return { answers, outcome, passCount, failedCodes, reasonCode, blocker };
}

/**
 * The id `delta` steps from `current` in `ids`, wrapping at either end. A
 * current id that is not in the list starts from the first item. Null for an
 * empty list.
 */
export function stepFrom(ids: readonly string[], current: string | null, delta: number): string | null {
  if (ids.length === 0) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at === -1) return ids[0] ?? null;
  const n = ids.length;
  return ids[(((at + delta) % n) + n) % n] ?? null;
}

/**
 * Which item comes after `left` once it leaves the list, together with any
 * ids in `alsoLeaving`: the first one that stays, scanning on from `left` and
 * wrapping. Null when nothing else is open.
 */
export function nextAfter(ids: readonly string[], left: string, alsoLeaving: ReadonlySet<string> = new Set()): string | null {
  const leaving = (id: string) => id === left || alsoLeaving.has(id);
  const at = ids.indexOf(left);
  const n = ids.length;
  for (let step = 1; step <= n; step++) {
    const id = ids[(at + step + n) % n];
    if (id !== undefined && !leaving(id)) return id;
  }
  return null;
}

/**
 * The queue line "N of M · K waiting". M counts what this session was given,
 * less what left because someone else decided it; N is the current item's
 * place after the ones already recorded; K is what is still open besides it.
 * Server order is kept: nothing is re-sorted. The sets and the current item
 * are round keys.
 */
export function queueCounts(
  items: readonly ReviewItem[],
  recorded: ReadonlySet<string>,
  gone: ReadonlySet<string>,
  current: string | null,
): { position: number; total: number; waiting: number } {
  const inQueue = openItems(items, new Set(), gone);
  const open = openItems(inQueue, recorded, gone);
  const at = current === null ? -1 : open.findIndex((i) => roundKey(i) === current);
  return {
    position: at === -1 ? 0 : inQueue.length - open.length + at + 1,
    total: inQueue.length,
    waiting: open.length - (at === -1 ? 0 : 1),
  };
}

/** What a number key does to an answer: the first press answers yes, each one after that switches it. */
export function toggled(answer: boolean | null): boolean {
  return answer !== true;
}

/** The signal a number key toggles: "1" is the first rubric row. */
export function signalForKey(key: string): SignalId | null {
  if (!/^[1-9]$/.test(key)) return null;
  return SIGNALS[Number(key) - 1]?.id ?? null;
}

export interface ShortcutTarget {
  tagName: string;
  type?: string;
  isContentEditable?: boolean;
}

/**
 * Whether a single-key shortcut (1–6, O) should fire for a keydown on this
 * element. Typing in the note, a text field or a select keeps its keys; a
 * focused rubric radio does not, so the number keys work while tabbing
 * through the rows.
 */
export function shortcutAllowed(target: ShortcutTarget | null): boolean {
  if (!target) return true;
  if (target.isContentEditable) return false;
  const tag = target.tagName.toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return false;
  if (tag === "INPUT") return target.type === "radio" || target.type === "checkbox";
  return true;
}

export type KeyAction = { kind: "record" } | { kind: "toggle"; signal: SignalId } | { kind: "open" };

export interface KeyInput {
  key: string;
  repeat: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  target: ShortcutTarget | null;
}

/**
 * What a keydown does on the review card, or null. A held key (`repeat`)
 * never acts again: one press, one toggle. ⌘/Ctrl + ↵ records from anywhere,
 * the note included; it is still subject to `commitState`. Single keys are
 * left to text fields and selects.
 */
export function keyAction(e: KeyInput): KeyAction | null {
  if (e.repeat) return null;
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return { kind: "record" };
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (!shortcutAllowed(e.target)) return null;
  const signal = signalForKey(e.key);
  if (signal) return { kind: "toggle", signal };
  if (e.key === "o" || e.key === "O") return { kind: "open" };
  return null;
}

/** What the server answered for a decision, as `record` received it. */
export interface CommitResponse {
  /** HTTP status; 0 when no response arrived. */
  status: number;
  /** The parsed JSON body, or {} when there was none. */
  body: unknown;
}

export type CommitResult =
  | { kind: "recorded"; receipt: Receipt }
  /** The item is no longer this reviewer's to decide. `campaign`: every open item of its campaign leaves with it. */
  | { kind: "left"; scope: "item" | "campaign"; notice: string }
  /**
   * Nothing was recorded; the card stays open with its answers. `postMissing`: X did not find the post, so the card shows the missing badge.
   * `postHidden`: X answered that the author is protected or suspended, so the card shows the not-visible badge.
   */
  | { kind: "error"; message: string; postMissing?: true; postHidden?: true };

/** No answer, or a server that gave up midway: the decision may be on Stellar by then. The next try is told so (`decided_by_you`). */
const NO_ANSWER = "Proofwork did not answer, so this decision may or may not be recorded. Record it again: if it was, the card says so.";

const REFUSED_BY_STELLAR = "Stellar refused the transaction, so nothing was recorded. Try again.";

/** A server message as a sentence: capital first, one period last. */
const sentence = (message: string) => `${capital(clause(message))}.`;

/**
 * What the server says about the ledger: the lock is busy, Stellar did not
 * answer, the account is low on XLM, or the decision was sent and is not
 * confirmed yet. A refusal carries the network's own code, which helps no reviewer.
 */
function ledgerMessage(body: Record<string, unknown>, message: string | null): string | null {
  if (message === null || (body["error"] !== "LEDGER" && body["error"] !== "UNAVAILABLE")) return null;
  return message.startsWith("decision commit rejected") ? REFUSED_BY_STELLAR : sentence(message);
}

/** What a reviewer or funder reads when X did not answer a post re-check. */
export const X_CHECK_FAILED = "Couldn't check the post with X. Try again.";

/** `details.reason` of a refusal, when the server gave one this card knows. */
function refusalOf(body: Record<string, unknown>): ReviewRefusal | null {
  const details = body["details"];
  const reason = typeof details === "object" && details !== null ? (details as Record<string, unknown>)["reason"] : undefined;
  return typeof reason === "string" ? (reason as ReviewRefusal) : null;
}

/** What the server does not take in the note, or null. The card's other fields cannot be sent wrong. */
function noteRefusal(body: Record<string, unknown>): string | null {
  const issue = (body["details"] as { issues?: Array<{ path: unknown[]; message: string }> } | null | undefined)?.issues?.[0];
  return issue?.path[0] === "note" ? issue.message : null;
}

/**
 * What a repost, sent in before the app refused them, fails. The server lets
 * none pass, and one No would still be a PASS.
 */
const REPOST_FAILS: readonly SignalId[] = ["content_original", "task_done", "follows_brief"];

const repostAdvice = () => {
  const [a, b, c] = REPOST_FAILS.map((id) => `“${SIGNALS.find((s) => s.id === id)?.label}”`);
  return `A FAIL takes three No answers: nothing in a repost was written by this person, so answer No to ${a}, ${b} and ${c}.`;
};

/** What a decision post did, from the response. */
export function commitResult(res: CommitResponse, item: ReviewItem, reasonCode: ReasonCode): CommitResult {
  const body = typeof res.body === "object" && res.body !== null ? (res.body as Record<string, unknown>) : {};
  const message = typeof body["message"] === "string" ? body["message"] : null;
  const ok = res.status >= 200 && res.status < 300;
  if (ok && typeof body["id"] === "string") {
    const txHash = body["txHash"];
    return {
      kind: "recorded",
      receipt: {
        submissionId: item.submissionId,
        shortId: item.shortId,
        campaignId: item.campaign.id,
        outcome: body["outcome"] === "PASS" ? "PASS" : "FAIL",
        reasonCode: typeof body["reasonCode"] === "string" ? body["reasonCode"] : reasonCode,
        decisionId: body["id"],
        txHash: typeof txHash === "string" && txHash !== "" ? txHash : null,
        resumed: body["resumed"] === true,
      },
    };
  }
  // X did not answer the post re-check before a PASS: nothing was written, and Stellar was never asked.
  if (!ok && body["error"] === "X") return { kind: "error", message: X_CHECK_FAILED };
  if (ok || res.status === 0 || res.status >= 500) return { kind: "error", message: ledgerMessage(body, message) ?? NO_ANSWER };
  if (res.status === 404) return { kind: "left", scope: "item", notice: "This submission no longer exists." };
  const said = sentence(message ?? `The decision was refused (${res.status})`);
  switch (refusalOf(body)) {
    case "campaign_closed":
      return { kind: "left", scope: "campaign", notice: "This campaign is closed. Its submissions left the queue." };
    case "own_campaign":
      return { kind: "left", scope: "campaign", notice: `${said} The campaign's submissions left your queue.` };
    case "already_decided":
      return { kind: "left", scope: "item", notice: "Already decided by another reviewer. The submission left the queue." };
    case "decided_by_you":
      return { kind: "left", scope: "item", notice: "Your decision on this submission is already recorded. It is in the review log." };
    case "post_removed":
      return { kind: "left", scope: "item", notice: "The post was removed from X. The submission left the queue." };
    case "post_missing":
      return { kind: "error", message: said, postMissing: true };
    case "post_hidden":
      return { kind: "error", message: said, postHidden: true };
    case "post_repost":
      return { kind: "error", message: `${said} ${repostAdvice()}` };
    case "reviewer_role":
      return { kind: "error", message: "This wallet no longer has the reviewer role, so nothing was recorded. Ask the operator; your answers are kept while this page stays open." };
    case null:
      break;
  }
  // The wallet button turns into Connect wallet in place (lib/signed-out.ts), so the answers are still here afterwards.
  if (res.status === 401) return { kind: "error", message: "Your sign-in ended. Press Connect wallet, then record again; your answers are kept." };
  if (res.status === 429) return { kind: "error", message: "Too many decisions in a short time. Wait a few minutes." };
  const note = noteRefusal(body);
  return { kind: "error", message: note === null ? said : `Your note: ${clause(note)}.` };
}

/**
 * The post badge a failed decision in this session left on an item: `missing`
 * (X did not find the post) or `hidden` (its author is protected or
 * suspended), since when (ISO), or `none` when the failure was anything else.
 */
export type PostBadge = { kind: "missing" | "hidden"; since: string } | { kind: "none" };

/** The badge after a failed decision at `now` (ISO): the earlier time when the badge is unchanged. */
export function postBadgeAfter(result: Extract<CommitResult, { kind: "error" }>, before: PostBadge | undefined, now: string): PostBadge {
  const kind = result.postHidden ? "hidden" : result.postMissing ? "missing" : "none";
  if (kind === "none") return { kind };
  return before?.kind === kind ? before : { kind, since: now };
}

/**
 * The item with the badge this session's latest failed decision left, which
 * is newer than the server's list: it replaces the other badge, and `none`
 * clears both. The same item when this session left none.
 */
export function withPostBadge(item: ReviewItem, badge: PostBadge | undefined): ReviewItem {
  if (badge === undefined) return item;
  if (badge.kind === "none") return { ...item, postMissingSince: null, postHiddenSince: null };
  if (badge.kind === "hidden") return { ...item, postMissingSince: null, postHiddenSince: item.postHiddenSince ?? badge.since };
  return { ...item, postHiddenSince: null, postMissingSince: item.postMissingSince ?? badge.since };
}

/**
 * Review time for the log, counted only while the item is on screen: time
 * spent on a skipped item does not count against it. Callers pass the clock
 * reading so this stays deterministic.
 */
export class ReviewClock {
  private spentMs = 0;
  private since: number | null = null;
  private lastTick = 0;
  readonly perSignal: Record<string, number> = {};

  resume(now: number): void {
    if (this.since !== null) return;
    this.since = now;
    this.lastTick = now;
  }

  pause(now: number): void {
    if (this.since === null) return;
    this.spentMs += now - this.since;
    this.since = null;
  }

  /** Seconds since the last answer (or since the item came on screen), booked to this signal. */
  lap(id: SignalId, now: number): void {
    if (this.since === null) return;
    // A clock that moved backwards books nothing: the server refuses negative seconds,
    // and more than a day on one signal (a card left open overnight).
    const booked = (this.perSignal[id] ?? 0) + Math.max(0, Math.round((now - this.lastTick) / 1000));
    this.perSignal[id] = Math.min(MAX_SIGNAL_SECONDS, booked);
    this.lastTick = now;
  }

  totalSeconds(now: number): number {
    const ms = this.spentMs + (this.since === null ? 0 : now - this.since);
    return Math.min(MAX_REVIEW_SECONDS, Math.max(0, Math.round(ms / 1000)));
  }
}
