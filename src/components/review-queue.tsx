"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { useSaid } from "@/components/use-form-error";
import { ax } from "@/components/workspace/kit";
import { publicEnv } from "@/config/public-env";
import { reasonLabel, type SignalId } from "@/domain/rubric";
import { fetchOrSay } from "@/lib/send-json";
import { ReviewCard } from "./review-card";
import {
  commitResult,
  commitState,
  draftFor,
  nextAfter,
  openItems,
  postBadgeAfter,
  queueCounts,
  ReviewClock,
  roundKey,
  stepFrom,
  withPostBadge,
  withSignal,
  type Draft,
  type PostBadge,
  type Receipt,
  type ReviewItem,
} from "./review-state";

/** How long a receipt stays in place before the next submission comes into focus, unless it is hovered or focused inside. */
const RECEIPT_MS = 1500;

/**
 * The blind review queue, one submission at a time, in the server's order.
 * Drafts are kept per round (`roundKey`), so Skip and Previous lose nothing. A
 * recorded item, or one someone else decided first (409), leaves the queue in
 * place; the server list is refreshed only once nothing is left, so the card
 * being scored is never swapped out under the reviewer.
 */
export function ReviewQueue({ items, now, more = false }: { items: ReviewItem[]; now: number; /** The server holds more than it sent. */ more?: boolean }) {
  const router = useRouter();
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(new Map());
  // Every key below, `id` included, is a round key: the re-review of a submission is another round.
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [recorded, setRecorded] = useState<ReadonlySet<string>>(new Set());
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [showing, setShowing] = useState<{ receipt: Receipt; next: string | null } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useSaid<{ id: string; message: string }>();
  // The post badge each item's latest failed decision left: missing, hidden, or none when it failed for another reason.
  const [badges, setBadges] = useState<ReadonlyMap<string, PostBadge>>(new Map());
  const clocks = useRef(new Map<string, ReviewClock>());
  const focusTarget = useRef<HTMLDivElement>(null);
  const shownId = useRef<string | null>(null);

  const open = openItems(items, recorded, gone);
  const ids = open.map(roundKey);
  const current = open.find((i) => roundKey(i) === currentId) ?? open[0] ?? null;
  const currentKey = current === null ? null : roundKey(current);
  const activeId = showing ? null : currentKey;
  const counts = queueCounts(items, recorded, gone, activeId);
  // The card on screen stays when the page is refreshed, as after signing in again: posts that came in since may sort before it.
  if (activeId !== null && activeId !== currentId) setCurrentId(activeId);

  // Time is booked to an item only while it is on screen.
  useEffect(() => {
    if (!activeId) return;
    const clock = clocks.current.get(activeId) ?? new ReviewClock();
    clocks.current.set(activeId, clock);
    clock.resume(Date.now());
    return () => clock.pause(Date.now());
  }, [activeId]);

  // The next submission comes into focus; the first one on page load does not steal it. Keyed on the
  // id actually changing, so a remounted effect (React Strict Mode in dev) does not count as "next".
  useEffect(() => {
    if (!activeId) return; // the recorded receipt is showing; keep the last id until the next one
    const previous = shownId.current;
    shownId.current = activeId;
    if (previous === null || previous === activeId) return;
    focusTarget.current?.focus();
  }, [activeId]);

  // Only once the queue is empty does the page ask the server for anything that arrived meanwhile:
  // at once, and again each time the reviewer comes back to the tab.
  const empty = !showing && open.length === 0;
  const cleared = empty && recorded.size + gone.size > 0;
  useEffect(() => {
    if (cleared) router.refresh();
  }, [cleared, router]);
  useEffect(() => {
    if (!empty) return;
    const onFocus = () => router.refresh();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [empty, router]);

  function setDraft(id: string, next: Draft) {
    setDrafts((d) => new Map(d).set(id, next));
    // An edit answers an old error on this item.
    if (error?.id === id) setError(null);
  }

  function onSignal(id: string, signal: SignalId, value: boolean) {
    const draft = draftFor(drafts, id);
    if (draft.signals[signal] !== value) clocks.current.get(id)?.lap(signal, Date.now());
    setDraft(id, withSignal(draft, signal, value));
  }

  function go(delta: number) {
    if (current === null || busyId) return;
    setNotice(null);
    setError(null);
    setCurrentId(stepFrom(ids, roundKey(current), delta));
  }

  async function record(item: ReviewItem) {
    const id = roundKey(item);
    const draft = draftFor(drafts, id);
    const state = commitState(draft);
    // The button is disabled and the shortcut checks too; this is the last guard before anything is sent.
    if (busyId !== null || state.blocker !== null || state.answers === null || state.reasonCode === "") return;
    setBusyId(id);
    setError(null);
    setNotice(null);
    const clock = clocks.current.get(id);
    const at = Date.now();
    let res: { status: number; body: unknown };
    try {
      const r = await fetchOrSay("/api/review", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          submissionId: item.submissionId,
          round: item.status,
          signals: state.answers,
          reasonCode: state.reasonCode,
          note: draft.note,
          secondsTotal: clock?.totalSeconds(at) ?? 0,
          secondsPerSignal: clock?.perSignal ?? {},
          // What this card showed, so the log records the warning the reviewer saw.
          sharedFundingCount: item.sharedFundingCount,
        }),
      });
      res = { status: r.status, body: await r.json().catch(() => ({})) };
    } catch {
      res = { status: 0, body: {} };
    }
    const result = commitResult(res, item, state.reasonCode);
    if (result.kind === "recorded") {
      setShowing({ receipt: result.receipt, next: nextAfter(ids, id) });
      setRecorded((r) => new Set(r).add(id));
    } else if (result.kind === "left") {
      const leaving = new Set(result.scope === "campaign" ? open.filter((i) => i.campaign.id === item.campaign.id).map(roundKey) : [id]);
      setGone((g) => new Set([...g, ...leaving]));
      setCurrentId(nextAfter(ids, id, leaving));
      setNotice(result.notice);
    } else {
      setError({ id, message: result.message });
      setBadges((m) => new Map(m).set(id, postBadgeAfter(result, m.get(id), new Date().toISOString())));
    }
    setBusyId(null);
  }

  return (
    <div className="space-y-5">
      {notice ? (
        <p role="status" className="rounded-[20px] border border-white/12 bg-white/[0.03] px-5 py-3.5 text-sm text-white/70">
          {notice}
        </p>
      ) : null}

      {showing ? (
        <ReceiptCard
          receipt={showing.receipt}
          hasNext={showing.next !== null}
          onNext={() => {
            setCurrentId(showing.next);
            setShowing(null);
          }}
          advanceMs={RECEIPT_MS}
        />
      ) : current && currentKey !== null ? (
        <div className="space-y-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex items-end gap-4">
              <p aria-hidden="true" className="font-display text-[clamp(3rem,5vw,4rem)] leading-[0.8] tabular-nums" style={{ fontVariationSettings: ax(62, 900) }}>
                {counts.position}
                <span className="text-white/35">/{counts.total}</span>
              </p>
              <div className="pb-0.5">
                <p className="font-mono text-[11.5px] uppercase tracking-[0.14em] text-white/60" aria-live="polite">
                  <span className="text-text">{`${counts.position} of ${counts.total}`}</span>
                  {` · ${counts.waiting} waiting · Blind review · ended campaigns first`}
                </p>
                {more ? <p className="mt-1 text-[13px] text-white/60">More are waiting: they follow when these are done.</p> : null}
              </div>
            </div>
            {ids.length > 1 ? (
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" disabled={busyId !== null} onClick={() => go(-1)}>
                  <span aria-hidden="true">←</span> Previous
                </Button>
                <Button variant="secondary" size="sm" disabled={busyId !== null} onClick={() => go(1)}>
                  Skip <span aria-hidden="true">→</span>
                </Button>
              </div>
            ) : null}
          </div>
          <div ref={focusTarget} tabIndex={-1} aria-label={`Submission ${current.shortId}`} className="outline-none">
            <ReviewCard
              key={currentKey}
              item={withPostBadge(current, badges.get(currentKey))}
              draft={draftFor(drafts, currentKey)}
              now={now}
              busy={busyId === currentKey}
              error={error?.id === currentKey ? error.message : null}
              onSignal={(signal, value) => onSignal(currentKey, signal, value)}
              onDraft={(next) => setDraft(currentKey, next)}
              onRecord={() => void record(current)}
            />
          </div>
        </div>
      ) : (
        <EmptyQueue />
      )}
    </div>
  );
}

export function EmptyQueue() {
  return (
    <div className="rounded-[30px] border border-white/[0.07] bg-[#0d0d0d] px-6 py-14 text-center md:py-20">
      <p className="font-display text-[clamp(2.8rem,6vw,4.75rem)] leading-[0.88]" style={{ fontVariationSettings: ax(84, 850) }}>
        Nothing to review.
      </p>
      <p className="mt-4 text-[15px] text-white/60">New submissions appear here. Campaigns that have ended come first, then re-reviews; the rest is shuffled.</p>
    </div>
  );
}

/**
 * The recorded decision, stamped. With a next item it moves on after
 * `advanceMs`, paused while the pointer is over it or focus is on one of its
 * links; after the last item, or when an earlier attempt was recorded in place
 * of the answers just given, it stays until the button. "On-chain" is said only
 * with a transaction hash to show.
 */
export function ReceiptCard({ receipt, hasNext, onNext, advanceMs }: { receipt: Receipt; hasNext: boolean; onNext: () => void; advanceMs: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const [landed, setLanded] = useState(false);
  const advance = useEffectEvent(onNext);
  const pass = receipt.outcome === "PASS";

  // Focus lands on the receipt, not on <body>, when it replaces the card.
  useEffect(() => {
    ref.current?.focus();
  }, []);

  // The stamp comes down once, a frame after the receipt appears.
  useEffect(() => {
    const raf = requestAnimationFrame(() => setLanded(true));
    return () => cancelAnimationFrame(raf);
  }, []);

  // Another decision than the one just given is read before moving on.
  const moves = hasNext && !receipt.resumed && !hovered && !focusInside;
  useEffect(() => {
    if (!moves) return;
    const t = setTimeout(() => advance(), advanceMs);
    return () => clearTimeout(t);
  }, [moves, advanceMs]);

  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="outline-none"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={(e) => setFocusInside(e.target !== e.currentTarget)}
      onBlur={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setFocusInside(false);
      }}
    >
      <div role="status" data-surface="paper" className="relative overflow-hidden rounded-[30px] bg-paper p-6 text-paper-ink md:p-10">
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-black/65">{receipt.txHash ? "Recorded on-chain" : "Recorded"}</p>
        <div className="mt-6 flex flex-wrap items-center gap-x-8 gap-y-6">
          <span
            className={cx(
              "inline-block rounded-2xl border-[5px] px-6 py-1 font-display text-[clamp(4rem,9vw,6.5rem)] leading-[1.05] transition-[transform,opacity] duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)]",
              pass ? "border-black bg-accent text-black" : "border-[#b42318] text-[#b42318]",
              landed ? "-rotate-[8deg] scale-100 opacity-100" : "-rotate-[14deg] scale-[2.4] opacity-0",
            )}
            style={{ fontVariationSettings: ax(70, 900) }}
          >
            {receipt.outcome}
          </span>
          <div className="min-w-0">
            <p className="font-mono text-[15px] font-semibold">{receipt.shortId}</p>
            <p className="mt-1 font-mono text-[12.5px] text-black/60">{reasonLabel(receipt.reasonCode)}</p>
          </div>
        </div>
        {receipt.resumed ? (
          <p className="mt-6 max-w-[60ch] text-[15px] leading-relaxed text-black/80">
            An earlier attempt had already been sent to Stellar, so that decision was recorded. The answers you just gave were not.
          </p>
        ) : null}
        <div className="mt-8 flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-black/15 pt-6">
          {receipt.txHash ? (
            <span className="inline-flex rounded-full bg-black [&>span]:border-0 [&>span]:bg-transparent [&>span]:text-white">
              <HashChip value={receipt.txHash} href={publicEnv.explorerTxUrl(receipt.txHash)} />
            </span>
          ) : (
            <a
              href={`/api/campaigns/${encodeURIComponent(receipt.campaignId)}/review-log`}
              className="inline-flex min-h-11 items-center text-sm font-semibold text-black/70 underline decoration-black/30 underline-offset-4 hover:text-black md:min-h-0"
            >
              No transaction hash yet. See the review log
            </a>
          )}
          <Link href={`/verify/${receipt.decisionId}`} className="inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-black underline decoration-black/30 underline-offset-4 hover:decoration-black md:min-h-0">
            Verify decision <span aria-hidden="true">→</span>
          </Link>
          <button
            type="button"
            onClick={onNext}
            className="ml-auto inline-flex h-11 items-center gap-2 rounded-full bg-black px-6 text-sm font-semibold text-white transition-transform active:scale-95"
          >
            {hasNext ? "Next submission" : "Done"}
            {moves ? (
              <span aria-hidden="true" className="block h-1 w-8 overflow-hidden rounded-full bg-white/20">
                <span className="block h-full origin-left animate-grow bg-accent" style={{ animationDuration: `${advanceMs}ms`, animationTimingFunction: "linear" }} />
              </span>
            ) : null}
          </button>
        </div>
      </div>
    </div>
  );
}
