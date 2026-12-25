"use client";

import { useEffect, useEffectEvent, type ReactNode } from "react";
import { SignalRow } from "@/components/signal-row";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { ax, Pieces } from "@/components/workspace/kit";
import { POST_HIDDEN } from "@/domain/post-state";
import { DISCLOSURE_GUIDANCE, PASS_THRESHOLD, reasonLabel, RUBRIC_VERSION, SIGNALS, type Answers, type Outcome, type ReasonCode, type SignalId } from "@/domain/rubric";
import { postVersionUrl } from "@/domain/submission-url";
import { formatDate, formatDateShort, formatRelative } from "@/lib/format";
import { commitState, keyAction, toggled, type Draft, type ReviewItem } from "./review-state";

/**
 * One submission, scored blind against the six-signal rubric. The card is
 * controlled: the queue holds the draft, so moving away and back keeps every
 * answer. Left, on paper: what the reviewer reads (post link, brief, prior
 * decision, funding note). Right: the yes count against the pass line, the
 * six yes/no toggles, the guide and the record button.
 * Keyboard: 1–6 answer a question, O opens the post, ⌘/Ctrl + ↵ records once
 * every question is answered, the note rule is met and a reason is set. A held
 * key does not repeat.
 */
export function ReviewCard({
  item,
  draft,
  now,
  busy,
  error,
  onSignal,
  onDraft,
  onRecord,
}: {
  item: ReviewItem;
  draft: Draft;
  /** Server render time, ms: relative dates read the same on server and client. */
  now: number;
  /** The decision is being committed: answers are frozen until it settles. */
  busy: boolean;
  error: string | null;
  onSignal: (id: SignalId, value: boolean) => void;
  onDraft: (next: Draft) => void;
  onRecord: () => void;
}) {
  const state = commitState(draft);
  const ready = !busy && state.blocker === null;

  function setSignal(id: SignalId, value: boolean) {
    if (busy) return;
    onSignal(id, value);
  }

  const onKey = useEffectEvent((e: KeyboardEvent) => {
    const target = e.target instanceof HTMLElement ? { tagName: e.target.tagName, type: (e.target as HTMLInputElement).type, isContentEditable: e.target.isContentEditable } : null;
    const action = keyAction({ key: e.key, repeat: e.repeat, metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, target });
    if (!action) return;
    e.preventDefault();
    if (action.kind === "record") {
      if (ready) onRecord();
    } else if (action.kind === "toggle") {
      setSignal(action.signal, toggled(draft.signals[action.signal]));
    } else {
      window.open(postIn(item.workUrl).href, "_blank", "noopener,noreferrer");
    }
  });

  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKey(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  return (
    <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.08fr)]">
      <SubmissionPanel item={item} now={new Date(now)} />

      <section aria-label="Rubric" className="relative min-w-0 rounded-[30px] border border-white/[0.08] bg-[#0d0d0d] p-5 md:p-7">
        <h2 className="sr-only">{`Rubric ${RUBRIC_VERSION}`}</h2>
        <ScoreMeter signals={draft.signals} passCount={state.passCount} outcome={state.outcome} />

        <div className="mt-6 grid grid-cols-[minmax(0,1fr)] gap-2">
          {SIGNALS.map((s, i) => (
            <SignalRow
              key={s.id}
              name={`${item.submissionId}-${s.id}`}
              index={i + 1}
              label={s.label}
              question={s.question}
              value={draft.signals[s.id]}
              focused={draft.guide === s.id}
              disabled={busy}
              onChange={(v) => setSignal(s.id, v)}
              onFocus={() => {
                if (draft.guide !== s.id) onDraft({ ...draft, guide: s.id });
              }}
            />
          ))}
        </div>

        <RubricGuide id={draft.guide} />

        {state.outcome === "FAIL" ? (
          <label className="mt-6 block">
            <span className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Primary reason</span>
            <select
              value={state.reasonCode}
              disabled={busy}
              onChange={(e) => onDraft({ ...draft, reason: e.target.value as ReasonCode | "" })}
              className={cx(
                "mt-2 h-12 w-full rounded-[16px] border bg-white/[0.03] px-4 text-[15px] text-text outline-none focus-visible:border-accent",
                state.reasonCode === "" ? "border-fail-line" : "border-white/10",
              )}
            >
              <option value="">Pick the main failed signal…</option>
              {state.failedCodes.map((c) => (
                <option key={c} value={c}>
                  {reasonLabel(c)}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <label className="mt-6 block">
          <span className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Note to the contributor</span>
          <textarea
            value={draft.note}
            readOnly={busy}
            onChange={(e) => onDraft({ ...draft, note: e.target.value })}
            rows={2}
            maxLength={1000}
            placeholder="One line the contributor can act on."
            className="mt-2 w-full resize-y rounded-[16px] border border-white/10 bg-white/[0.03] px-4 py-3 text-[15px] leading-relaxed text-text outline-none placeholder:text-white/40 focus-visible:border-accent"
          />
        </label>

        {error ? (
          <p role="alert" className="mt-4 rounded-2xl border border-fail-line bg-fail-soft px-4 py-3 text-sm text-fail">
            {error}
          </p>
        ) : null}

        <Button className="mt-5 h-14 w-full text-[16px]" disabled={!ready} busy={busy} busyLabel="Committing on-chain…" onClick={() => onRecord()}>
          {state.outcome === null ? "Record on-chain" : `Record ${state.outcome} on-chain`}
        </Button>
        <p className={cx("mt-3 text-center text-[13px]", state.blocker ? "text-white/70" : "text-white/60")}>{state.blocker ?? "The decision is public the moment it is recorded."}</p>

        {/* Keyboard hints only where there is a keyboard to press them: hidden on touch screens. */}
        <p className="mt-5 flex flex-wrap justify-center gap-x-5 gap-y-1.5 border-t border-white/[0.06] pt-5 text-[12px] text-white/60 [@media(hover:none)]:hidden">
          <span className="inline-flex items-center gap-1">
            <Kbd>1</Kbd>–<Kbd>6</Kbd> answer yes, again for no
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>O</Kbd> open post
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>⌘/Ctrl</Kbd> <Kbd>↵</Kbd> record
          </span>
        </p>
      </section>
    </div>
  );
}

/**
 * The post by its ID alone, from an allow-listed x.com / twitter.com link; the
 * link as it is when it reads otherwise. The handle in the link is left out of the card: it is
 * whatever the contributor typed (X opens a post by its number), and the review is blind.
 */
function postIn(url: string): { id: string | null; href: string } {
  const id = /^https:\/\/(?:x|twitter)\.com\/[A-Za-z0-9_]{1,15}\/status\/(\d+)/.exec(url)?.[1] ?? null;
  return { id, href: id ? postVersionUrl(id) : url };
}

/** "143 days", "1 day", "less than a day": how long before the campaign its post was written. */
function daysBefore(ms: number): string {
  const days = Math.floor(ms / 86_400_000);
  return days === 0 ? "less than a day" : days === 1 ? "1 day" : `${days} days`;
}

/** Something the app knows about the submission that the reviewer has to weigh. It never sets an answer, and says so. */
function Note({ title, children }: { title: string; children: ReactNode }) {
  return (
    <p role="note" className="mt-4 rounded-[20px] bg-black p-4 text-[13.5px] leading-relaxed text-white/75">
      <strong className="text-white">{title}:</strong> {children}
    </p>
  );
}

function SubmissionPanel({ item, now }: { item: ReviewItem; now: Date }) {
  const submitted = new Date(item.submittedAt);
  const deadline = new Date(item.campaign.deadlineAt);
  const ended = deadline.getTime() <= now.getTime();
  const post = postIn(item.workUrl);
  const posted = item.postedAt === null ? null : new Date(item.postedAt);
  const created = new Date(item.campaign.createdAt);
  return (
    <section aria-label="Submission" data-surface="paper" className="relative min-w-0 rounded-[30px] bg-paper p-5 text-paper-ink md:p-7 xl:sticky xl:top-8">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-mono text-[13px] font-semibold">{item.shortId}</span>
        {item.status === "appealed" ? (
          <span className="inline-flex h-[26px] items-center gap-1.5 rounded-full bg-black px-3 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-white">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
            Re-review
          </span>
        ) : (
          <span className="inline-flex h-[26px] items-center gap-1.5 rounded-full border border-black/20 px-3 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-black/65">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
            Awaiting review
          </span>
        )}
        {item.postHiddenSince ? (
          <span role="note" className="inline-flex min-h-[26px] items-center gap-1.5 rounded-full border border-[#b42318] px-3 py-1 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-[#b42318]">
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-current" />
            {POST_HIDDEN}
          </span>
        ) : item.postMissingSince ? (
          <span role="note" className="inline-flex h-[26px] items-center gap-1.5 rounded-full border border-[#b42318] px-3 font-mono text-[11px] font-semibold uppercase tracking-[0.12em] text-[#b42318]">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
            Post not found on X
          </span>
        ) : null}
      </div>
      <h2 className="mt-4 font-display text-[clamp(1.8rem,3vw,2.6rem)] leading-[0.92] [overflow-wrap:anywhere]" style={{ fontVariationSettings: ax(85, 840) }}>
        {item.campaign.title}
      </h2>
      <dl className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-[13px] text-black/65">
        {/* With the year: an old post is what these two are here to show. Browsers shorten "Sept" differently, so the server's text stands. */}
        {posted ? (
          <div>
            <dt className="inline">Posted </dt>
            <dd suppressHydrationWarning className="inline font-medium text-black/80">{formatDate(posted)}</dd>
          </div>
        ) : null}
        <div>
          <dt className="inline">Campaign created </dt>
          <dd suppressHydrationWarning className="inline font-medium text-black/80">{formatDate(created)}</dd>
        </div>
        <div>
          <dt className="inline">Submitted </dt>
          <dd className="inline font-medium text-black/80">
            <Pieces text={`${formatDateShort(submitted)} · ${formatRelative(submitted, now)}`} />
          </dd>
        </div>
        <div>
          <dt className="inline">{ended ? "Deadline passed " : "Closes "}</dt>
          <dd className="inline font-medium text-black/80">
            <Pieces text={`${formatDateShort(deadline)} · ${formatRelative(deadline, now)}`} />
          </dd>
        </div>
      </dl>

      {/* The post itself is never embedded or fetched here; this card only names where it lives. */}
      <div className="mt-6 rounded-[22px] bg-white p-5 shadow-[0_24px_60px_-30px_rgba(0,0,0,0.35)]">
        <div className="flex items-center gap-3">
          <span aria-hidden="true" className="size-10 shrink-0 rounded-full bg-[conic-gradient(from_200deg,#fdda24,#111,#f2f0e9,#fdda24)]" />
          <div className="min-w-0 leading-tight">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-black/60">The post</p>
            <p className="truncate text-[15px] font-bold">{post.id ? `Post ${post.id}` : "Link on X"}</p>
          </div>
          <span aria-hidden="true" className="ml-auto text-xl font-black">
            X
          </span>
        </div>
        <p className="mt-4 break-all font-mono text-[12px] leading-relaxed text-black/65">{post.href}</p>
        <a
          href={post.href}
          target="_blank"
          rel="noreferrer"
          className="mt-4 inline-flex h-12 w-full items-center justify-center gap-2 rounded-full bg-black px-6 text-[14.5px] font-semibold text-white transition-transform duration-150 hover:scale-[1.01] active:scale-[0.98] sm:w-auto"
        >
          Open post on X <span aria-hidden="true">↗</span>
          <span aria-hidden="true" className="[@media(hover:none)]:hidden">
            <kbd className="ml-1 inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] border border-white/25 px-1 font-mono text-[11px] text-white/70">O</kbd>
          </span>
        </a>
        <p className="mt-3 text-[12.5px] text-black/65">Read it on X against the brief below. The post is never embedded here.</p>
        {item.postLatestId ? (
          <p role="note" className="mt-3 rounded-[14px] border border-black/15 px-3.5 py-2.5 text-[13px] leading-relaxed text-black/75">
            <strong className="text-black">Edited after submission.</strong>{" "}
            <a href={postVersionUrl(item.postLatestId)} target="_blank" rel="noreferrer" className="font-semibold text-black underline underline-offset-2">
              Open the latest version <span aria-hidden="true">↗</span>
            </a>
          </p>
        ) : null}
      </div>

      {item.priorDecision ? (
        <div className="mt-4 rounded-[20px] border border-black/15 p-4">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-black/60">First decision</span>
            <span
              className={cx(
                "rounded-md border-2 px-2 py-0.5 font-mono text-[11px] font-bold tracking-[0.1em]",
                item.priorDecision.outcome === "PASS" ? "border-black text-black" : "border-[#b42318] text-[#b42318]",
              )}
            >
              {item.priorDecision.outcome}
            </span>
            <span className="font-mono text-[12px] text-black/60">{reasonLabel(item.priorDecision.reasonCode)}</span>
          </div>
          <p className="mt-2 whitespace-pre-line text-[15px] [overflow-wrap:anywhere]">{item.priorDecision.note}</p>
          <p className="mt-2 text-[12.5px] text-black/65">The contributor asked for the one re-review. Score it fresh; both decisions stay on-chain.</p>
        </div>
      ) : null}

      {posted && posted < created ? (
        <Note title="Older than the campaign">
          {`This post was written ${daysBefore(created.getTime() - posted.getTime())} before the campaign was created.`} Weigh it against the brief; no signal has been changed.
        </Note>
      ) : null}

      {item.funderCreatedWallet ? (
        <Note title="Wallet created by the funder">
          The wallet that funds this campaign also created this contributor&apos;s wallet. A team may set up wallets for its community, so this alone proves nothing; no signal has been changed.
        </Note>
      ) : null}

      {item.sharedFundingCount === null ? (
        <p className="mt-4 text-[13px] text-black/65">Funding source not checked.</p>
      ) : item.sharedFundingCount > 0 ? (
        <Note title="Shared funding source">
          {`${item.sharedFundingCount} other ${item.sharedFundingCount === 1 ? "submission" : "submissions"} in this campaign.`} The wallets were
          first funded by the same account, or one funded the other. Weigh it under the single-account check; no signal has been changed.
        </Note>
      ) : null}

      {item.xOtherWallets > 0 ? (
        <Note title="Re-bound X account">
          {`This X account has been connected to ${item.xOtherWallets} other ${item.xOtherWallets === 1 ? "wallet" : "wallets"}.`} Weigh it under
          the single-account check; no signal has been changed.
        </Note>
      ) : null}

      {item.removedPaidPosts > 0 ? (
        <Note title="Paid post removed">
          {`${item.removedPaidPosts} earlier ${item.removedPaidPosts === 1 ? "post" : "posts"} of this contributor won a prize and ${item.removedPaidPosts === 1 ? "is" : "are"} no longer on X.`}{" "}
          Judge this post on its own; no signal has been changed.
        </Note>
      ) : null}

      <details open className="group mt-6 border-t border-black/15 pt-4">
        <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-black/65 md:min-h-0 [&::-webkit-details-marker]:hidden">
          Campaign brief
          <span aria-hidden="true" className="text-base transition-transform duration-200 group-open:rotate-45">
            +
          </span>
        </summary>
        <p className="mt-3 whitespace-pre-wrap text-[16px] leading-[1.6] [overflow-wrap:anywhere]">{item.campaign.brief}</p>
      </details>
    </section>
  );
}

/**
 * The yes count against the pass line: one cell per signal, in rubric order,
 * filled for yes, red for no and faint while unanswered, so the meter shows
 * which signals failed and not only how many; a marker after the fourth, and the outcome stamped beside it.
 */
function ScoreMeter({ signals, passCount, outcome }: { signals: Answers; passCount: number; outcome: Outcome | null }) {
  const past = passCount >= PASS_THRESHOLD;
  const answered = SIGNALS.filter((s) => signals[s.id] !== null).length;
  return (
    <div>
      <div className="flex items-end justify-between gap-4">
        <div>
          <h3 className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Yeses</h3>
          <p className="mt-2 font-display text-[clamp(4.5rem,8vw,6rem)] leading-[0.78] tabular-nums" style={{ fontVariationSettings: ax(62, 900) }}>
            <span className="text-text">{passCount}</span>
            <span className="text-white/35">{` / ${SIGNALS.length}`}</span>
          </p>
        </div>
        <div className="flex flex-col items-end gap-2 pb-1">
          <span className="text-[12px] text-white/60">{`${PASS_THRESHOLD} of ${SIGNALS.length} needed to pass`}</span>
          {/* The public stamp's shape: filled, black ink, tilted. Green for a pass (yellow stays on the Record button), red for a fail;
              a dashed ghost until every question is answered, then it lands. */}
          <span
            key={outcome ?? "ghost"}
            className={cx(
              "inline-block -rotate-[10deg] rounded-lg border-[3px] px-3 py-0.5 font-display text-[28px] leading-tight",
              outcome === null ? "border-dashed border-white/20 text-white/35" : cx("animate-pop border-black text-black", outcome === "PASS" ? "bg-pass" : "bg-fail"),
            )}
            style={{ fontVariationSettings: ax(70, 900) }}
          >
            {outcome ?? (
              <>
                <span aria-hidden="true">?</span>
                <span className="sr-only">Not decided yet</span>
              </>
            )}
          </span>
        </div>
        {/* The one announcement per change; the figure and stamp above are read in place, not announced. */}
        <span className="sr-only" aria-live="polite">
          {outcome === null ? `${answered} of ${SIGNALS.length} questions answered.` : `${passCount} of ${SIGNALS.length} signals pass. Outcome ${outcome}.`}
        </span>
      </div>
      <div aria-hidden="true" className="relative mt-5 grid grid-cols-6 gap-1.5">
        {SIGNALS.map((s) => (
          <span
            key={s.id}
            className={cx("h-3 rounded-full transition-colors duration-300", signals[s.id] === null ? "bg-white/10" : signals[s.id] ? "bg-paper" : "bg-fail/80")}
          />
        ))}
        {/* The pass line sits after the PASS_THRESHOLD-th cell. */}
        <span
          className={cx("absolute -bottom-1.5 -top-1.5 w-[2px] rounded-full transition-colors duration-300", past ? "bg-pass" : "bg-white/70")}
          style={{ left: `calc(${(PASS_THRESHOLD / SIGNALS.length) * 100}% - 4px)` }}
        />
      </div>
      {/* Crossing the pass line ticks it green; yellow stays on the Record button. */}
      <p aria-hidden="true" className={cx("relative mt-2 h-4 font-mono text-[10px] uppercase tracking-[0.16em] transition-colors duration-300", past ? "text-pass" : "text-white/55")}>
        <span className="absolute -translate-x-1/2 whitespace-nowrap" style={{ left: `calc(${(PASS_THRESHOLD / SIGNALS.length) * 100}% - 3px)` }}>
          {past ? (
            <span key="tick" className="inline-block animate-pop">
              ✓ pass line
            </span>
          ) : (
            "pass line"
          )}
        </span>
      </p>
    </div>
  );
}

function RubricGuide({ id }: { id: SignalId }) {
  const index = SIGNALS.findIndex((s) => s.id === id);
  const s = SIGNALS[index] ?? SIGNALS[0];
  return (
    <div className="mt-5 rounded-[22px] bg-white/[0.03] p-5">
      <h3 className="flex items-baseline gap-2.5 font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">
        <span className="text-text">{`Signal ${Math.max(index, 0) + 1}`}</span>
        <span>{`· ${s.label}`}</span>
      </h3>
      {/* The question is quoted verbatim from the README rubric, where it continues a sentence; only its first letter is raised here. */}
      <p className="mt-2.5 text-[15px] font-medium text-text first-letter:uppercase">{s.question}</p>
      <p className="mt-2 text-[13.5px] leading-relaxed text-white/60">
        <span className="font-semibold text-fail">Counts as no: </span>
        {s.failsWhen}
      </p>
      {s.v2Guidance ? (
        <p className="mt-2 text-[13.5px] leading-relaxed text-white/60">
          <span className="font-semibold text-text">{`Rubric ${RUBRIC_VERSION}: `}</span>
          {s.v2Guidance}
        </p>
      ) : null}
      {s.id === "follows_brief" ? <p className="mt-2 text-[13.5px] leading-relaxed text-white/60">{DISCLOSURE_GUIDANCE}</p> : null}
    </div>
  );
}

function Kbd({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-[5px] border border-white/15 bg-white/[0.04] px-1 font-mono text-[11px] font-medium text-white/60">
      {children}
    </kbd>
  );
}
