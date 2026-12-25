"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { createContext, useContext, useId, useState, useTransition, type ReactNode } from "react";
import { APPROVE_CHUNK, approveInChunks, ApproveStopped, type ApproveChunkResult } from "@/components/approve-flow";
import { finishedOf, payoutsCall } from "@/components/money-call";
import { X_CHECK_FAILED } from "@/components/review-state";
import { describeRelease, releaseSelected, type PreparedRelease, type ReleasedPayout, type ReleaseResult } from "@/components/release-flow";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { Pill, type PillTone } from "@/components/ui/pill";
import { useSaid } from "@/components/use-form-error";
import { isStale } from "@/components/wallet-step";
import { publicEnv } from "@/config/public-env";
import type { Submission } from "@/db/schema";
import { isInReview, isReadyToPay, unrecordedLine, type PayoutState, type SubmissionCounts } from "@/domain/campaign-status";
import { POST_HIDDEN } from "@/domain/post-state";
import { ordinal } from "@/domain/prizes";
import { reasonLabel } from "@/domain/rubric";
import { postVersionUrl } from "@/domain/submission-url";
import { capital, formatUsdc } from "@/lib/format";
import { makesStale } from "@/lib/send-json";
import { signTransaction } from "@/wallet/kit";
import { plural } from "./campaign-phase";
import { freeSlots, Label } from "./kit";
import { approvable, FINAL_PICKS, pickLines, placeOf, shownPicks, type PickLine } from "./winner-picks";

export interface BoardRow {
  submissionId: string;
  shortId: string;
  workUrl: string;
  contributor: string;
  /** Formatted on the server, so the table renders the same on both sides. */
  submitted: string;
  status: Submission["status"];
  outcome: "PASS" | "FAIL" | null;
  reasonCode: string | null;
  note: string | null;
  decisionId: string | null;
  /** The Yes answers of the latest decision; null when it is missing or an answer in it is unknown. */
  score: { yes: number; of: number } | null;
  /** The questions the latest decision answered No, by name. */
  failedSignals: string[];
  /** Nobody can review it any more: its sealed review lapsed. */
  unreviewed: boolean;
  payoutStatus: PayoutState | null;
  releaseTxHash: string | null;
  /** The payout's milestone on chain, once one is appended. */
  milestoneIndex: number | null;
  /** The place this submission's payout won, on a winner campaign. */
  place: number | null;
  /** The post was deleted on X: the row stays, the link to it does not. */
  postRemoved: boolean;
  /** X did not find the post at its last check; one more not-found 10 minutes later removes it. */
  postMissing: boolean;
  /** X answered that the post's author is protected or suspended: not a deletion, but it cannot pass or be approved while this lasts. */
  postHidden: boolean;
  /** The post's newest version when X last found it edited after submission; null when it was not. */
  postLatestId: string | null;
  /** The day the post was written, when that was before the campaign was created; null otherwise, or when its ID does not tell. */
  postedBefore: string | null;
  /** Other submissions of this campaign whose wallets share a funding account with this one's; null when it was not checked. */
  sharedFunding: number | null;
  /** How many other wallets this submission's X account was ever connected to. */
  xOtherWallets: number;
  /** The operator blocked the contributor's wallet: it can be given no new prize, and what it was given is still paid. */
  blocked: boolean;
  /** It has no payout and can be given none while a block lasts, the contributor's or the funder's own. */
  barred: boolean;
}

/**
 * A winner campaign as the board needs it. Its passes are not ticked but
 * given a place each, and only once the deadline has passed.
 */
export interface WinnerBoard {
  /** The prize for each place, place 1 first. Decimal strings. */
  prizes: string[];
  /** The deadline has passed, so places can be given. */
  picking: boolean;
  /** The deadline as the page shows it, for the notice before it. */
  deadline: string;
}

type Tab = "all" | "review" | "ready" | "signature" | "paid" | "rejected";

/** What the "Ready to pay" filter holds on a closed campaign: the passes left over, and what a dispute left unpaid. */
const leftUnpaid = (r: BoardRow) => (isReadyToPay(r) && r.outcome === "PASS") || r.payoutStatus === "failed";

const TABS: Array<{ id: Tab; label: string; count: (c: SubmissionCounts) => number; match: (r: BoardRow) => boolean }> = [
  { id: "all", label: "All", count: (c) => c.total, match: () => true },
  { id: "review", label: "In review", count: (c) => c.inReview, match: (r) => isInReview({ status: r.status, reviewLapsed: r.unreviewed }) },
  { id: "ready", label: "Ready to pay", count: (c) => c.readyToPay, match: approvable },
  { id: "signature", label: "Awaiting signature", count: (c) => c.awaitingSignature, match: (r) => r.payoutStatus === "approved" },
  { id: "paid", label: "Paid", count: (c) => c.paid, match: (r) => r.payoutStatus === "released" },
  { id: "rejected", label: "Rejected", count: (c) => c.rejected, match: (r) => r.status === "rejected" },
];

/** Who may approve and release on a founder-sealed campaign, for a viewer who is not that wallet. */
export interface PayLock {
  /** The campaign's release signer, the only wallet the payouts route accepts for rewards; null when none is set. */
  founder: string | null;
  /** The sealed review page, when the feature is on. */
  sealedHref: string | null;
}

/** The escrow's shape as the page knows it: the budget funded into it and the reward each milestone pays. Decimal strings. */
export interface EscrowShape {
  budget: string;
  reward: string;
}

/**
 * The rows the bar can act on: passes to approve and approved payouts to
 * release. Nothing once the campaign is closed, nothing for a viewer the
 * payouts route would refuse (`locked`: a founder-sealed campaign seen by
 * anyone but its founder wallet), and no new prize where a block forbids it.
 */
function actionable(rows: readonly BoardRow[], closed: boolean, locked: boolean): { eligible: BoardRow[]; releasable: BoardRow[] } {
  // A payout that stopped before its approval can be selected again: the server resumes it from chain state.
  if (closed || locked) return { eligible: [], releasable: [] };
  return { eligible: rows.filter(approvable), releasable: rows.filter((r) => r.payoutStatus === "approved") };
}

/** A pass that needs a new milestone on chain: no payout run has started for it. */
const needsMilestone = (r: BoardRow) => r.payoutStatus === null;

/**
 * The passes to tick for "Select the N ready": every one whose milestone is
 * already on chain (resuming it costs no room), then new ones oldest first
 * while the escrow has room. Rows arrive oldest first.
 */
function approvePick(eligible: readonly BoardRow[], free: number): string[] {
  const resumed = eligible.filter((r) => !needsMilestone(r));
  const fresh = eligible.filter(needsMilestone).slice(0, free);
  return [...resumed, ...fresh].map((r) => r.submissionId);
}

interface Selection {
  tab: Tab;
  setTab: (t: Tab) => void;
  selected: ReadonlySet<string>;
  setSelected: (next: ReadonlySet<string>) => void;
  /** What "Select the N ready" ticks: capped at what the escrow covers. */
  pick: string[];
  /** Every pass ready to approve, covered or not. */
  eligible: number;
  /** New rewards the escrow still covers; passes already started on chain need none. */
  free: number;
  releasable: string[];
  /** A winner campaign: approve means giving places on the board, not ticking rows. */
  winners: boolean;
  /** Some passes still have no payout; on a winner campaign those need a place. */
  unplaced: boolean;
}

const SelectionContext = createContext<Selection | null>(null);

/** The id of the board, for aria-controls. */
const BOARD_ID = "submissions";
/** The board section's heading, which the Next step panel scrolls to and focuses. The page puts it on the section's h2. */
export const BOARD_HEADING_ID = "submissions-heading";

/**
 * Holds the board's filter and ticked rows, so the Next step panel above the
 * board can set them: its one button filters the board and ticks the rows the
 * step is about. Selection only, client-side; nothing is sent.
 */
export function BoardSelection({
  rows,
  closed,
  escrow,
  payLock = null,
  winners = null,
  children,
}: {
  rows: BoardRow[];
  closed: boolean;
  escrow: EscrowShape;
  payLock?: PayLock | null;
  winners?: WinnerBoard | null;
  children: ReactNode;
}) {
  const [tab, setTab] = useState<Tab>("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const { eligible, releasable } = actionable(rows, closed, payLock !== null);
  const free = freeSlots(rows, escrow);
  return (
    <SelectionContext
      value={{
        tab,
        setTab,
        selected,
        setSelected,
        pick: approvePick(eligible, free),
        eligible: eligible.length,
        free,
        releasable: releasable.map((r) => r.submissionId),
        winners: winners !== null,
        unplaced: eligible.some(needsMilestone),
      }}
    >
      {children}
    </SelectionContext>
  );
}

/**
 * The Next step panel's control for Approve and Release: filters the board to
 * the rows the step is about and ticks them, so the bar under the board is
 * live. Approve ticks only as many passes as the escrow can cover, oldest
 * first. It only selects; Approve and Release stay the board's own buttons.
 */
export function SelectForStep({ kind }: { kind: "approve" | "release" }) {
  const ctx = useContext(SelectionContext);
  if (!ctx) return null;
  if (kind === "approve" && ctx.winners) {
    // Winners are given places row by row: this only opens the board on the eligible passes.
    return (
      <Button
        onClick={() => {
          ctx.setTab("ready");
          ctx.setSelected(new Set());
          focusBoard();
        }}
        aria-controls={BOARD_ID}
      >
        {ctx.unplaced ? "Pick winners on the board ↓" : "Go to the board ↓"}
      </Button>
    );
  }
  const ids = kind === "approve" ? ctx.pick : ctx.releasable;
  if (kind === "approve" && ids.length === 0 && ctx.eligible > 0) {
    return <p className="text-[14px] text-white/70">The escrow has no room left for another reward, so these passes can&apos;t be approved.</p>;
  }
  if (ids.length === 0) return null;
  const tab: Tab = kind === "approve" ? "ready" : "signature";
  const done = ctx.tab === tab && ids.every((id) => ctx.selected.has(id)) && ctx.selected.size === ids.length;
  const capped = kind === "approve" && ids.length < ctx.eligible;
  const go = () => {
    ctx.setTab(tab);
    ctx.setSelected(new Set(ids));
    focusBoard();
  };
  const what = kind === "approve" ? "ready" : "approved";
  return (
    <div className="space-y-2.5">
      <Button variant={done ? "secondary" : "primary"} onClick={go} aria-controls={BOARD_ID}>
        {done ? `${ids.length} selected · go to the bar ↓` : capped ? `Select ${ids.length} of ${ctx.eligible}` : `Select the ${ids.length} ${what}`}
      </Button>
      {capped ? <p className="text-[13px] text-white/60">{cappedNote(ids.length - Math.min(ctx.free, ids.length), ctx.free)}</p> : null}
    </div>
  );
}

/** The section heading takes focus, so a screen reader lands on the board; its scroll margin clears the sticky phone header. */
function focusBoard(): void {
  const heading = document.getElementById(BOARD_HEADING_ID);
  if (heading) {
    heading.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    heading.focus({ preventScroll: true });
  }
}

/**
 * Why "Select K of N" ticks fewer than every pass: passes already started on
 * chain cost no room and come first, then new ones, oldest first, as far as
 * the escrow covers.
 */
function cappedNote(resumed: number, free: number): string {
  const started = resumed > 0 ? `${plural(resumed, "pass", "passes")} already started on chain ${resumed === 1 ? "needs" : "need"} no new room` : "";
  if (free === 0) return `The escrow has no room for another reward; ${started}.`;
  const covers = `The escrow covers ${plural(free, "more reward", "more rewards")}, so the oldest new passes come first`;
  return started ? `${covers}; ${started}.` : `${covers}.`;
}

/**
 * A winner campaign's payout chip: the place in front of the payout's state,
 * and for a pass without one, whether a place can still be given.
 */
function winnerPill(r: BoardRow, closed: boolean, picking: boolean, placesLeft: number, waiting: boolean): { tone: PillTone; label: string } | null {
  if (r.payoutStatus === null) {
    if (r.status !== "decided" || r.outcome !== "PASS") return null;
    if (closed) return { tone: "wait", label: "Not selected" };
    if (placesLeft <= 0) return { tone: "wait", label: "No places left" };
    if (r.barred) return NOT_PAYABLE;
    if (!picking) return { tone: "wait", label: "Eligible" };
    return { tone: "wait", label: waiting ? "Eligible" : "Eligible · give a place" };
  }
  const pill = payoutPill(r, closed);
  return pill && r.place !== null ? { ...pill, label: `${ordinal(r.place)} · ${pill.label}` } : pill;
}

/** No prize can be given to this pass while a block lasts. */
const NOT_PAYABLE = { tone: "wait", label: "Not payable" } as const;

/**
 * `closed`: nothing is approved any more, so what was not paid by then says so and asks for nothing.
 * The words stay at 18 letters or fewer, so that with a place in front the column fits the board at its narrowest.
 */
function payoutPill(r: BoardRow, closed: boolean): { tone: PillTone; label: string } | null {
  switch (r.payoutStatus) {
    case "released":
      return { tone: "chain", label: "Paid" };
    case "approved":
      // Approved on chain, not paid yet: yellow is kept for money that moved.
      return { tone: "wait", label: "Awaiting signature" };
    case "milestone_added":
    case "delivered":
      return { tone: "wait", label: "Approve again" };
    case "failed":
      // Disputed and settled on the escrow, with nothing for the contributor.
      return { tone: "wait", label: "Not paid" };
    case "unrecorded":
      return { tone: "wait", label: "Not recorded" };
    case null:
      if (r.status !== "decided") return null;
      return r.barred && !closed ? NOT_PAYABLE : { tone: "wait", label: closed ? "Not paid" : "Ready to pay" };
  }
}

function reviewPill(r: BoardRow): { tone: PillTone; label: string } {
  if (r.postRemoved) return { tone: "fail", label: "Post removed" };
  if (r.unreviewed) return { tone: "wait", label: "Not reviewed" };
  if (r.status === "pending") return { tone: "wait", label: "In review" };
  if (r.status === "appealed") return { tone: "wait", label: "Re-review" };
  // Rejected by the close without a decision: no reviewer ever scored it.
  if (r.status === "rejected" && r.outcome === null) return { tone: "wait", label: "Closed unreviewed" };
  const score = r.score ? ` ${r.score.yes}/${r.score.of}` : "";
  return r.outcome === "PASS" ? { tone: "pass", label: `PASS${score}` } : { tone: "fail", label: `FAIL${score}` };
}

/**
 * The funder's submissions table and the two payout actions on one
 * selection: Approve N (the selected passes, no money moves) and Release N
 * (the selected approved payouts, one wallet signature each). Each acts only
 * on the selected rows it applies to.
 */
export function SubmissionsBoard({
  campaignId,
  funderPubkey,
  rows,
  counts,
  closed,
  ended = false,
  escrow,
  payLock = null,
  winners = null,
}: {
  campaignId: string;
  funderPubkey: string;
  rows: BoardRow[];
  counts: SubmissionCounts;
  /** Closed, or its close was sent: nothing is approved any more. */
  closed: boolean;
  /** The deadline has passed: no post can come in any more. */
  ended?: boolean;
  escrow: EscrowShape;
  /** Set on a founder-sealed campaign the viewer may not pay out: the rows are read-only and the bar is a note. */
  payLock?: PayLock | null;
  /** Set on a winner campaign: passes get a place each instead of a tick. */
  winners?: WinnerBoard | null;
}) {
  const router = useRouter();
  const shared = useContext(SelectionContext);
  const [ownTab, setOwnTab] = useState<Tab>("all");
  const [ownSelected, setOwnSelected] = useState<ReadonlySet<string>>(new Set());
  const tab = shared ? shared.tab : ownTab;
  const setTab = shared ? shared.setTab : setOwnTab;
  const selected = shared ? shared.selected : ownSelected;
  const setSelected = shared ? shared.setSelected : setOwnSelected;
  const [busy, setBusy] = useState<"approve" | "release" | null>(null);
  // The buttons stay off until the refreshed rows are here: a second press would act on rows that are done, and the refusal would replace the result.
  const [refreshing, startRefresh] = useTransition();
  const off = busy !== null || refreshing;
  const [progress, setProgress] = useState<string | null>(null);
  const [notice, setNotice] = useSaid<{ tone: "pass" | "fail"; text: string }>();
  const [outcome, setOutcome] = useState<{ result: ReleaseResult; total: number } | null>(null);
  /** Winner campaign: the place picked for each pass, by submission id. */
  const [places, setPlaces] = useState<ReadonlyMap<string, number>>(new Map());
  const matchOf = (t: Tab) => (t === "ready" && closed ? leftUnpaid : (TABS.find((x) => x.id === t)?.match ?? (() => true)));
  // Nothing is ready to pay after the close. A winner whose prize was settled without paying was selected all the same.
  const readyLabel = closed ? (winners && counts.lost === 0 ? "Not selected" : "Not paid") : winners ? "Eligible" : "Ready to pay";
  const visible = rows.filter(matchOf(tab));
  // Whoever changed the filter (the tabs here or the Next step panel), a place given on a row it hides is dropped, as a tick is.
  const [placesTab, setPlacesTab] = useState(tab);
  if (placesTab !== tab) {
    setPlacesTab(tab);
    setPlaces(shownPicks(places, visible));
  }

  const { eligible, releasable } = actionable(rows, closed, payLock !== null);
  // On a winner campaign a pass is given a place, not ticked; only approved payouts are ticked, to release.
  const selectable = new Set([...(winners ? [] : eligible), ...releasable].map((r) => r.submissionId));
  // Places no payout holds yet; at 0 the passes without one can no longer win.
  const placesLeft = winners ? winners.prizes.length - rows.filter((r) => r.payoutStatus !== null).length : 0;
  // The server gives no new place while a post is in review; a payout already started keeps its place, and approving again finishes it.
  const waiting = winners !== null && winners.picking && placesLeft > 0 && counts.inReview > 0;
  // What the reviews still open lead to, once they are done. Nothing where a block keeps every post from a prize.
  const undecided = rows.some((r) => isInReview({ status: r.status, reviewLapsed: r.unreviewed }) && !r.barred);
  const after = payLock ? null : waiting ? (undecided || eligible.length > 0 ? "places" : null) : undecided && !winners ? "approve" : null;
  const placed =
    winners && winners.picking ? eligible.filter((r) => visible.includes(r) && placeOf(r, places) !== undefined && !(waiting && needsMilestone(r))) : [];
  const picked = winners ? pickLines(placed, places, winners.prizes) : [];
  const toApprove = winners ? placed : eligible.filter((r) => selected.has(r.submissionId));
  const toRelease = releasable.filter((r) => selected.has(r.submissionId)).map((r) => r.submissionId);

  // The approve guard refuses the whole batch when the escrow can't cover its new milestones; say so before the click.
  // A winner campaign's prizes fit the budget by construction; the server still checks the balance.
  const free = freeSlots(rows, escrow);
  const fresh = toApprove.filter(needsMilestone).length;
  const overBy = winners ? 0 : Math.max(0, fresh - free);

  const anySelectable = visible.some((r) => selectable.has(r.submissionId));
  const announce = toApprove.length + toRelease.length;
  const idle = !off && announce === 0;

  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  }

  // A filter shows only its rows, so a tick the new filter hides is dropped: the bar never acts on rows out of sight.
  function changeTab(t: Tab) {
    setTab(t);
    const shown = new Set(rows.filter(matchOf(t)).map((r) => r.submissionId));
    const kept = [...selected].filter((id) => shown.has(id));
    if (kept.length !== selected.size) setSelected(new Set(kept));
  }

  function reset() {
    setNotice(null);
    setOutcome(null);
  }

  // The approved rows stay selected and the board moves to the signature filter, so the next click releases them.
  // The server takes APPROVE_CHUNK picks per request and may stop early on its time budget; the rest go in the next request.
  async function approve() {
    const picks = toApprove.map((r) => ({ submissionId: r.submissionId, place: placeOf(r, places) }));
    reset();
    setBusy("approve");
    let stale = true;
    const body = (chunk: typeof picks) => (winners ? { action: "approve", winners: chunk } : { action: "approve", submissionIds: chunk.map((p) => p.submissionId) });
    try {
      await approveInChunks({
        picks,
        idOf: (p) => p.submissionId,
        // The whole selection is checked once (balance, places, blocks, X) before any chunk is approved.
        preflight: () => payoutsCall(campaignId, { ...body(picks), dryRun: true }),
        send: (chunk) => payoutsCall<ApproveChunkResult>(campaignId, body(chunk)),
        finishedOf,
        onProgress: (done, total) => setProgress(total > APPROVE_CHUNK ? `Adding milestones · ${done} of ${total}…` : null),
      });
      if (winners) setPlaces(new Map());
      setNotice({ tone: "pass", text: `${plural(picks.length, winners ? "prize" : "payout", winners ? "prizes" : "payouts")} approved on chain; no money moved. Release to pay.` });
      setTab("signature");
    } catch (e) {
      stale = makesStale(e instanceof ApproveStopped ? e.cause : e);
      const done = e instanceof ApproveStopped && e.done > 0 ? `${e.done} of ${e.total} approved. ` : "";
      setNotice({ tone: "fail", text: `${done}${approveError(e instanceof Error ? e.message : "approve failed")}` });
    } finally {
      setProgress(null);
      setBusy(null);
      // The rows show what is on chain beside the count.
      if (stale) startRefresh(() => router.refresh());
    }
  }

  async function release() {
    const ids = [...toRelease];
    reset();
    setBusy("release");
    let stale = true;
    try {
      const result = await releaseSelected({
        submissionIds: ids,
        prepare: async (submissionIds) => (await payoutsCall<{ ops: PreparedRelease[] }>(campaignId, { action: "prepare", kind: "release", submissionIds })).ops[0] ?? null,
        sign: (xdr) => signTransaction(funderPubkey, xdr),
        submit: (op) => payoutsCall<ReleasedPayout>(campaignId, { action: "submit", kind: "release", ...op }),
        onProgress: (n, total) => setProgress(`Signing ${n} of ${total} · within 2 min…`),
      });
      setOutcome({ result, total: ids.length });
      // A refused signature changes nothing by itself, but what was paid before it did.
      stale = result.stop === null || isStale(result.stop) || (result.stop.kind === "cancelled" && result.released.length > 0);
    } catch (e) {
      // releaseSelected reports every step's failure in its result; this is only a bug guard.
      setNotice({ tone: "fail", text: e instanceof Error ? e.message : "release failed" });
    } finally {
      setProgress(null);
      setBusy(null);
      if (stale) startRefresh(() => router.refresh());
    }
  }

  /**
   * Places another submission holds, on record or picked here; each place goes
   * to one submission. A pick whose row can win nothing any more (its post is
   * gone, its wallet is blocked) holds none: that row has no control to take it back.
   */
  function takenBy(place: number, submissionId: string): boolean {
    return rows.some((r) => r.submissionId !== submissionId && r.place === place) || eligible.some((r) => r.submissionId !== submissionId && places.get(r.submissionId) === place);
  }

  function pickPlace(submissionId: string, place: number | null) {
    const next = new Map(places);
    if (place === null) next.delete(submissionId);
    else next.set(submissionId, place);
    setPlaces(next);
  }

  const picker = (r: BoardRow): ReactNode => {
    if (!winners || !eligible.includes(r) || (r.place === null && placesLeft <= 0)) return null;
    // A payout already started offers only its own place.
    const options = r.place !== null ? [r.place] : winners.prizes.map((_, i) => i + 1);
    const later = !winners.picking ? "After the deadline" : waiting ? "After the last review" : null;
    return (
      <select
        aria-label={`Place for ${r.shortId}`}
        value={(r.place === null && later ? undefined : placeOf(r, places)) ?? ""}
        disabled={off || !winners.picking || (waiting && r.place === null)}
        onChange={(e) => pickPlace(r.submissionId, e.target.value === "" ? null : Number(e.target.value))}
        className="h-[30px] rounded-full border border-white/15 bg-[#151515] px-3 text-[12.5px] font-semibold text-text outline-none transition-colors hover:border-white/35 focus-visible:border-accent disabled:opacity-50"
      >
        {r.place === null ? <option value="">{later ?? "Give a place…"}</option> : null}
        {options.map((p) => (
          <option key={p} value={p} disabled={takenBy(p, r.submissionId)}>
            {`${ordinal(p)} · ${formatUsdc(winners.prizes[p - 1] ?? "0")}`}
          </option>
        ))}
      </select>
    );
  };

  const status = ((): string => {
    if (off) return "";
    if (overBy > 0) return `${announce} selected · the escrow covers ${plural(free, "new reward", "new rewards")}; untick ${overBy}`;
    if (announce > 0) return `${announce} selected`;
    const givable = winners !== null && winners.picking && !waiting && eligible.some((r) => !needsMilestone(r) || placesLeft > 0);
    if (givable) return "Give places to the winners";
    if (selectable.size > 0) return "Tick rows to act on them";
    if (winners && !winners.picking && (rows.length === 0 || rows.some((r) => !r.barred))) return `Winners are picked after the deadline, ${winners.deadline}`;
    if (after === "places") return "Places come after the last review";
    return "Nothing to approve or release";
  })();

  return (
    <div id={BOARD_ID} className="space-y-4">
      <div role="group" aria-label="Filter submissions" className="flex flex-wrap gap-1.5 pb-1">
        {TABS.map((t) => {
          const active = t.id === tab;
          return (
            <button
              key={t.id}
              type="button"
              aria-pressed={active}
              onClick={() => changeTab(t.id)}
              className={cx(
                "inline-flex h-10 shrink-0 items-center gap-2 rounded-full px-4 text-[13.5px] font-semibold transition-colors duration-200",
                active ? "bg-paper text-paper-ink" : "border border-white/10 text-white/55 hover:border-white/25 hover:text-text",
              )}
            >
              {t.id === "ready" ? readyLabel : t.label}
              <span className={cx("font-mono text-[11px]", active ? "text-black/60" : "text-white/55")}>
                {/* Every pass without a payout is eligible for a place, whatever the step count says; after the close it is one that was not paid. */}
                {t.id !== "ready" || !(winners || closed) ? t.count(counts) : rows.filter(closed ? leftUnpaid : approvable).length}
              </span>
            </button>
          );
        })}
      </div>

      {visible.length === 0 ? (
        <p className="rounded-[22px] border border-dashed border-white/12 px-5 py-10 text-center text-sm text-white/60">
          {rows.length > 0 ? "Nothing in this view." : closed || ended ? "No submissions." : "No submissions yet."}
        </p>
      ) : (
        <div className="relative overflow-x-auto rounded-[24px] border border-white/[0.07] bg-[#0d0d0d]">
          <table className="w-full text-left text-sm">
            <thead className="hidden border-b border-white/[0.07] md:table-header-group">
              <tr className="font-mono text-[10.5px] uppercase tracking-[0.16em] text-white/55">
                {anySelectable ? (
                  <th scope="col" className="w-10 py-3 pl-5 pr-0">
                    <span className="sr-only">Select</span>
                  </th>
                ) : null}
                <th scope="col" className={cx("py-3 pr-3 font-medium", anySelectable ? "pl-3" : "pl-5")}>Submission</th>
                <th scope="col" className="px-3 py-3 font-medium">Review</th>
                <th scope="col" className="py-3 pl-3 pr-5 font-medium">Payout</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => (
                <Row
                  key={r.submissionId}
                  r={r}
                  gutter={anySelectable}
                  selectable={selectable.has(r.submissionId)}
                  selected={selected.has(r.submissionId)}
                  onToggle={toggle}
                  disabled={off}
                  payout={winners ? winnerPill(r, closed, winners.picking, placesLeft, waiting) : payoutPill(r, closed)}
                  picker={picker(r)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!closed && payLock ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[22px] border border-white/[0.07] bg-white/[0.03] px-5 py-4 text-[14px] leading-relaxed text-white/70">
          {payLock.founder ? (
            <>
              <span>Founder-sealed review: the founder wallet</span>
              <HashChip value={payLock.founder} head={4} tail={4} href={publicEnv.explorerAccountUrl(payLock.founder)} />
              <span>approves and releases these payouts. They are read-only here.</span>
            </>
          ) : (
            <span>Founder-sealed review, but this campaign has no founder wallet set, so its payouts can&apos;t be approved.</span>
          )}
          {payLock.sealedHref ? (
            <Link className="font-semibold text-text underline decoration-white/30 underline-offset-4 hover:decoration-white" href={payLock.sealedHref}>
              Open sealed reviews →
            </Link>
          ) : null}
        </div>
      ) : !closed ? (
        // A solid strip under the bar, so rows never show through it and the last row can scroll clear of it.
        // On a phone the bar shows only once a row is ticked; its status line stays in the accessibility tree, so the first tick is announced.
        <div className={cx("sticky bottom-0 z-10 -mx-1 bg-[linear-gradient(to_top,var(--color-canvas)_70%,transparent)] px-1 pb-4 pt-6", idle && "max-sm:sr-only")}>
          {picked.length > 0 ? <PickList lines={picked} /> : null}
          <div className="flex flex-wrap items-center gap-2 rounded-[26px] border border-white/12 bg-[#151515] p-2 shadow-[0_20px_60px_-20px_rgba(0,0,0,0.9)] sm:gap-3 sm:pr-5">
            <Button
              size="sm"
              className="flex-1 sm:flex-none"
              disabled={off || toApprove.length === 0 || overBy > 0}
              busy={busy === "approve"}
              busyLabel={progress ?? "Adding milestones…"}
              onClick={() => void approve()}
            >
              {winners ? `Approve ${plural(toApprove.length, "winner", "winners")}` : `Approve ${toApprove.length} for payout`}
            </Button>
            <Button variant="secondary" size="sm" className="flex-1 sm:flex-none" disabled={off || toRelease.length === 0} busy={busy === "release"} busyLabel={progress ?? "Preparing…"} onClick={() => void release()}>
              {`Release ${plural(toRelease.length, "payout", "payouts")}`}
            </Button>
            <span
              role="status"
              className={cx(
                // Inset from the bar's rounded ends, so a line that wraps under the buttons never runs into the curve.
                "px-3 font-mono",
                idle ? "text-[11px] uppercase tracking-[0.14em] text-white/55" : "w-full pb-1 text-center text-[12px] sm:w-auto sm:pb-0",
                overBy > 0 ? "text-fail" : !idle && "text-text",
              )}
            >
              {status}
            </span>
          </div>
        </div>
      ) : null}
      {!closed && releasable.length > 0 && toRelease.length === 0 ? <p className="text-sm text-white/60">Tick the approved rows to release them.</p> : null}
      {counts.unrecorded > 0 ? <p className="text-sm text-white/60">{unrecordedNote(counts.unrecorded, winners !== null)}</p> : null}
      {!closed && counts.inReview > 0 ? (
        <p className="text-sm text-white/60">
          {inReviewNote(counts.inReview, after, payLock !== null)}
        </p>
      ) : null}

      {outcome ? <ReleaseOutcomeLine result={outcome.result} total={outcome.total} rows={rows} /> : null}
      {notice ? (
        <p role={notice.tone === "fail" ? "alert" : "status"} className={cx("text-sm", notice.tone === "fail" ? "text-fail" : "text-accent")}>
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}

/** Why a payout has nothing left to release and does not read as paid either, and who can put that right. */
function unrecordedNote(n: number, prizes: boolean): string {
  const them = n === 1 ? "it" : "them";
  return `${unrecordedLine(n, prizes)} Nothing is left to sign for ${them}. Write to @proofworkapp on X to have ${them} recorded.`;
}

/** What the reviews still open hold up. The campaign's funder may not review it, so it names the reviewer and links nowhere. A sealed review has no reviewer. */
function inReviewNote(n: number, next: "places" | "approve" | null, sealed: boolean): string {
  const still = `${plural(n, "submission is", "submissions are")} still ${sealed ? "in sealed review" : "with the reviewer"}.`;
  const them = n === 1 ? "it is" : "they are";
  return next === "places" ? `${still} You can give the places once ${them} decided.` : next === "approve" ? `${still} You can approve ${n === 1 ? "it" : "them"} here after a pass.` : still;
}

/** The winners about to be approved, above the button that makes them final. Scrolls inside itself, so it never covers the board. */
function PickList({ lines }: { lines: readonly PickLine[] }) {
  return (
    <section aria-label="Your winners" className="mb-2 rounded-[22px] border border-white/12 bg-[#151515] px-5 py-4 shadow-[0_20px_60px_-20px_rgba(0,0,0,0.9)]">
      <Label as="h3">Your winners</Label>
      <ul className="mt-2.5 max-h-28 divide-y divide-white/[0.06] overflow-y-auto sm:max-h-56">
        {lines.map((l) => (
          <li key={l.submissionId} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-2 text-[13.5px]">
            <span className="font-semibold text-text">{l.place}</span>
            <span className="text-text">{l.prize}</span>
            <span className="font-mono text-[12px] text-white/60">{l.wallet}</span>
            {l.postUrl ? (
              <a href={l.postUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center gap-1 font-mono text-[12px] text-white/60 hover:text-text">
                {l.shortId} <span aria-hidden="true">↗</span>
                <span className="sr-only">(opens the post on X)</span>
              </a>
            ) : (
              <span className="font-mono text-[12px] text-white/60">{l.shortId}</span>
            )}
            {l.started ? <span className="text-[12px] text-white/60">place already given</span> : null}
          </li>
        ))}
      </ul>
      <p className="mt-2.5 text-[13px] leading-relaxed text-white/75">{FINAL_PICKS}</p>
    </section>
  );
}

const TONE = { ok: "text-accent", muted: "text-white/60", fail: "text-fail" } as const;

/** What a release run did: every payout released with its tx link, then what was not sent and why. */
function ReleaseOutcomeLine({ result, total, rows }: { result: ReleaseResult; total: number; rows: BoardRow[] }) {
  const o = describeRelease(result, total);
  return (
    <p role="status" className={cx("text-sm", TONE[o.tone])}>
      {o.headline ? (
        <>
          {o.headline} (
          {result.released.map((r, i) => (
            <span key={r.txHash}>
              {i > 0 ? ", " : null}
              <a className="underline" href={publicEnv.explorerTxUrl(r.txHash)} target="_blank" rel="noreferrer">
                {rows.find((row) => row.milestoneIndex === r.milestoneIndex)?.shortId ?? `#${r.milestoneIndex}`}
              </a>
            </span>
          ))}
          ).{o.detail ? " " : null}
        </>
      ) : null}
      {o.detail}
    </p>
  );
}

const TONE_CHIP: Record<PillTone, string> = {
  live: "text-white border-white/30",
  pass: "text-pass bg-pass-soft border-pass-line hover:border-pass",
  fail: "text-fail bg-fail-soft border-fail-line hover:border-fail",
  wait: "text-muted bg-white/3 border-line-strong hover:border-white/40",
  chain: "text-accent bg-accent-soft border-accent-line",
};

/** An approval refusal as a sentence, worded like the reviewer's card for an X failure. */
function approveError(message: string): string {
  if (message === "couldn't check the post with X, try again") return X_CHECK_FAILED;
  // A refusal that names a submission starts with its short id, which stays as written.
  if (/^[a-z2-9]{8}[: ]/.test(message)) return message;
  return capital(message);
}

/** The review outcome, and when a decision is on record, the link to verify it, as one chip. */
function ReviewChip({ r }: { r: BoardRow }) {
  const review = reviewPill(r);
  if (!r.decisionId) return <Pill tone={review.tone}>{review.label}</Pill>;
  return (
    <Link
      href={`/verify/${r.decisionId}`}
      title="Verify decision"
      className={cx(
        "inline-flex h-[26px] items-center gap-[7px] whitespace-nowrap rounded-full border px-[11px] font-mono text-[11px] font-semibold uppercase tracking-[0.12em] transition-colors duration-150",
        TONE_CHIP[review.tone],
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {review.label}
      <span aria-hidden="true" className="-mr-0.5 font-sans text-[12px] font-medium normal-case tracking-normal">
        verify →
      </span>
      <span className="sr-only">, verify decision</span>
    </Link>
  );
}

/** A paid row's status and release transaction as one yellow link chip, for the phone card: "Paid · 9ba5… ↗". */
function PaidLink({ label, hash }: { label: string; hash: string }) {
  return (
    <a
      href={publicEnv.explorerTxUrl(hash)}
      target="_blank"
      rel="noreferrer"
      title={hash}
      className={cx(
        "inline-flex h-[26px] items-center gap-[7px] whitespace-nowrap rounded-full border px-[11px] font-mono text-[11px] font-semibold uppercase tracking-[0.12em] transition-colors duration-150 md:hidden",
        TONE_CHIP.chain,
        "hover:border-accent",
      )}
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {label}
      <span aria-hidden="true" className="font-medium normal-case tracking-normal opacity-80">{`· ${hash.slice(0, 4)}… ↗`}</span>
      <span className="sr-only">{`, release transaction ${hash}`}</span>
    </a>
  );
}

/**
 * One submission. Desktop: a table row of when and who, the review chip, the
 * payout and a toggle for the details. Phone: the same cells wrap into a short card:
 * when and who on top, then the review and payout chips on one wrapping line.
 * On both, what marks the row has a line of its own below, as wide as the board;
 * the checkbox, only on rows it can act on, sits in the card's top corner so
 * every card keeps the same left edge. The reviewer's reason and what the
 * marks mean open on demand.
 */
function Row({
  r,
  gutter,
  selectable,
  selected,
  onToggle,
  disabled,
  payout,
  picker,
}: {
  r: BoardRow;
  gutter: boolean;
  selectable: boolean;
  selected: boolean;
  onToggle: (id: string) => void;
  disabled: boolean;
  payout: { tone: PillTone; label: string } | null;
  /** A winner campaign's place control for this pass, or null. */
  picker: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const reason = r.reasonCode && r.reasonCode !== "R00_PASS" ? reasonLabel(r.reasonCode) : null;
  const note = r.note && r.status !== "pending" ? r.note : null;
  // On a pass the answers that were No stand on the row itself: nothing else warns the funder before the place is given.
  const noes = r.failedSignals.length > 0 && (r.status === "decided" || r.status === "paid" || r.status === "rejected") ? `Answered No: ${r.failedSignals.join(", ")}` : null;
  const passed = r.outcome === "PASS";
  const linked = r.sharedFunding !== null && r.sharedFunding > 0 ? r.sharedFunding : null;
  const moved = r.xOtherWallets > 0 ? r.xOtherWallets : null;
  const said = passed ? noes : null;
  const live = !r.postRemoved;
  const marked =
    said !== null || (live && (r.postHidden || r.postMissing || r.postLatestId !== null || r.postedBefore !== null)) || linked !== null || moved !== null || r.blocked;
  const why = reason !== null || note !== null || (noes !== null && !passed) || r.postedBefore !== null || linked !== null || moved !== null || r.blocked;
  const cols = gutter ? 4 : 3;

  return (
    <>
      <tr
        className={cx(
          "relative flex flex-wrap items-center gap-x-2 gap-y-2.5 border-t border-white/[0.06] px-4 py-3.5 align-middle transition-colors duration-200 first:border-t-0 md:table-row md:p-0",
          selected ? "bg-accent/[0.06]" : "hover:bg-white/[0.02]",
        )}
      >
        {gutter ? (
          <td className={cx("absolute right-1.5 top-1.5 md:static md:w-10 md:py-3 md:pl-5 md:pr-0", !selectable && "hidden md:table-cell")}>
            {selectable ? (
              // A 44px target on a phone; the box itself stays 18px.
              <label className="grid size-11 cursor-pointer place-items-center md:block md:size-auto">
                <input
                  type="checkbox"
                  aria-label={`Select ${r.shortId}`}
                  checked={selected}
                  disabled={disabled}
                  onChange={() => onToggle(r.submissionId)}
                  className="size-[18px] cursor-pointer align-middle accent-[var(--color-accent)]"
                />
              </label>
            ) : null}
          </td>
        ) : null}
        <td className={cx("min-w-0 basis-full md:w-[1%] md:py-3 md:pr-3", gutter ? "md:pl-3" : "md:pl-5", selectable && "pr-10")}>
          {/* When it came in leads, on one line; the id (the link to the post) and the wallet sit under it. */}
          <p className="whitespace-nowrap text-[13px] font-medium leading-snug text-text">{r.submitted}</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 md:flex-nowrap">
            {r.postRemoved ? (
              <span className="inline-flex min-h-6 items-center font-mono text-[12px] text-white/60">{r.shortId}</span>
            ) : (
              <a href={r.workUrl} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center gap-1 font-mono text-[12px] text-white/60 hover:text-text">
                {r.shortId} <span aria-hidden="true">↗</span>
                <span className="sr-only">(opens the post on X)</span>
              </a>
            )}
            <HashChip value={r.contributor} head={4} tail={4} href={publicEnv.explorerAccountUrl(r.contributor)} />
          </div>
        </td>
        {/* On a phone this cell and the payout cell dissolve into the card's flex row, so their chips share one wrapping line. */}
        <td className="max-md:contents md:px-3 md:py-3">
          {/* The outcome links to its proof; the reviewer's reason opens beside it. */}
          <div className="flex flex-wrap items-center gap-1.5 max-md:contents">
            <ReviewChip r={r} />
            {why ? (
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailId}
                onClick={() => setOpen((v) => !v)}
                className="inline-flex h-[26px] items-center gap-1 rounded-full px-2 text-[12px] font-medium text-white/55 transition-colors hover:bg-white/[0.06] hover:text-text"
              >
                Why
                <span aria-hidden="true" className={cx("inline-block text-[10px] transition-transform duration-200", open && "rotate-180")}>
                  ▾
                </span>
                <span className="sr-only">{` ${r.shortId}`}</span>
              </button>
            ) : null}
          </div>
        </td>
        <td className="max-md:contents md:py-3 md:pl-3 md:pr-5">
          <div className="flex flex-wrap items-center gap-2 max-md:contents">
            {/* On a phone a paid row's chip and its transaction are one link, so the card keeps its chips on one line; the copy button is desktop only. */}
            {payout && r.releaseTxHash ? <PaidLink label={payout.label} hash={r.releaseTxHash} /> : null}
            {payout ? (
              <Pill tone={payout.tone} className={r.releaseTxHash ? "max-md:hidden" : ""}>
                {payout.label}
              </Pill>
            ) : (
              <span className="hidden text-[12px] text-white/25 md:inline">—</span>
            )}
            {r.releaseTxHash ? <HashChip className="max-md:hidden" value={r.releaseTxHash} head={4} tail={4} href={publicEnv.explorerTxUrl(r.releaseTxHash)} /> : null}
            {picker}
          </div>
        </td>
      </tr>
      {/* A line of its own, not the review cell: there the marks would push the payout column out of view. */}
      {marked ? (
        <tr className={cx("block md:table-row", selected && "bg-accent/[0.06]")}>
          <td colSpan={cols} className="block px-4 pb-3.5 md:table-cell md:pl-5 md:pr-5 md:pt-0">
            <div className={cx("flex flex-wrap items-center gap-1.5", gutter && "md:ml-8")}>
              {said ? <p className="mr-1.5 text-[12.5px] text-white/70 max-md:basis-full">{said}</p> : null}
              {live && r.postHidden ? <Pill tone="fail">{POST_HIDDEN}</Pill> : null}
              {live && r.postMissing ? <Pill tone="fail">Post not found on X</Pill> : null}
              {live && r.postLatestId ? (
                <a
                  href={postVersionUrl(r.postLatestId)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex h-[26px] items-center gap-[7px] whitespace-nowrap rounded-full border border-line-strong bg-white/3 px-[11px] font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-muted transition-colors hover:text-text"
                >
                  Edited after submission <span aria-hidden="true">↗</span>
                  <span className="sr-only">{` (opens the latest version of ${r.shortId} on X)`}</span>
                </a>
              ) : null}
              {live && r.postedBefore ? <Pill tone="wait">{`Older post · ${r.postedBefore}`}</Pill> : null}
              {linked ? <Pill tone="wait">{`Shared funding · ${linked}`}</Pill> : null}
              {moved ? <Pill tone="wait">{`Shared X account · ${moved}`}</Pill> : null}
              {r.blocked ? <Pill tone="fail">Wallet blocked</Pill> : null}
            </div>
          </td>
        </tr>
      ) : null}
      {why ? (
        <tr id={detailId} className={cx(open ? "block md:table-row" : "hidden", selected ? "bg-accent/[0.06]" : undefined)}>
          <td colSpan={cols} className="block px-4 pb-4 md:table-cell md:pb-4 md:pl-5 md:pr-5 md:pt-0">
            <div className={cx("space-y-1 rounded-[14px] bg-white/[0.03] px-4 py-3 text-[13px] leading-relaxed text-white/75", gutter && "md:ml-8")}>
              {reason ? <p className="font-mono text-[11.5px] text-white/60">{reason}</p> : null}
              {noes && !passed ? <p>{noes}</p> : null}
              {note ? <p className="whitespace-pre-line [overflow-wrap:anywhere]">{note}</p> : null}
              {r.postedBefore ? <p>{`Posted ${r.postedBefore}. It was written before this campaign was created.`}</p> : null}
              {linked ? (
                <p>
                  {`This wallet and ${linked === 1 ? "1 other" : `${linked} others`} in this campaign were first funded by the same account, or one funded the other. They may belong to the same person.`}
                </p>
              ) : null}
              {moved ? <p>{`This X account has also been connected to ${plural(moved, "other wallet", "other wallets")}. They may belong to the same person.`}</p> : null}
              {r.blocked ? <p>Proofwork blocked this contributor&apos;s wallet, so it can be given no new prize. One it was already given can still be released.</p> : null}
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}
