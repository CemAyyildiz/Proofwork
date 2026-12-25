"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { BriefNotes } from "@/components/brief-notes";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { useFormError } from "@/components/use-form-error";
import { ax, figure, figureAxes, stroopsOf } from "@/components/workspace/kit";
import { LimitMeter } from "@/components/workspace/limit-meter";
import { describePrizes, equalSplit, MAX_PRIZES, ordinal, shortfall } from "@/domain/prizes";
import { ESCROW_DUST_STROOPS, fromStroops, toStroops } from "@/escrow/amount";
import { sendJson } from "@/lib/send-json";
import { capital, formatDateShort, formatUsdc } from "@/lib/format";

const field =
  "mt-2 w-full rounded-[18px] border border-white/10 bg-white/[0.03] px-4 py-3.5 text-[15px] text-text outline-none transition-colors duration-200 placeholder:text-white/25 hover:border-white/20 focus-visible:border-accent focus-visible:outline-none";
const labelText = "font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60";

/** The per-funder caps and what this wallet has open, as the server read them for this page. */
export interface FunderLimitsView {
  maxOpenCampaigns: number;
  openCampaigns: number;
  /** USDC decimal strings. */
  maxOpenBudget: string;
  openBudget: string;
}

/** What the preview card and the hints under the brief show while the form is filled in. Read from the inputs; the form still submits its own fields. */
interface Draft {
  title: string;
  brief: string;
  budget: string;
}

/** How the prizes are set: the budget shared equally between the winners, or an amount per place. */
type PrizeMode = "equal" | "custom";

const USE_A_DOT = "Use a dot for decimals and nothing between thousands, for example 1000 or 0.5.";

/**
 * An amount as typed, with a decimal comma turned into a dot: many phone
 * keypads have only the comma. "1,000" is left as it is, and refused: it is a
 * thousand to one funder and one to another.
 */
export function dotDecimal(typed: string): string {
  const v = typed.trim();
  return /^\d+,\d{1,7}$/.test(v) && !/^[1-9]\d*,\d{3}$/.test(v) ? v.replace(",", ".") : v;
}

/** The prize list the form sends: the equal split of the budget, or the amounts typed per place. */
function prizeList(mode: PrizeMode, budget: string, count: number, custom: readonly string[]): string[] {
  return mode === "equal" ? equalSplit(budget, count) : custom.slice(0, count).map(dotDecimal);
}

/** The winners field as typed, as a count in 1..MAX_PRIZES; anything not a number falls back to `fallback`. */
function clampWinners(text: string, fallback: number): number {
  const n = Math.trunc(Number(text));
  return text.trim() === "" || !Number.isFinite(n) ? fallback : Math.min(MAX_PRIZES, Math.max(1, n));
}

/**
 * Why the prizes as set cannot be saved, or null. Mirrors the server's rules
 * (domain/prizes.ts, createCampaignSchema), which stay the judge.
 */
export function prizeProblem(mode: PrizeMode, budget: string, count: number, prizes: readonly string[]): string | null {
  const budgetStroops = stroopsOf(budget);
  if (budgetStroops === null) {
    if (budget === "") return "Set a budget.";
    return budget.includes(",") ? USE_A_DOT : "Set a budget as a positive USDC amount, at most 7 decimals.";
  }
  if (mode === "equal" && prizes.length === 0) return `The budget is too small to split between ${count} winners.`;
  if (prizes.some((p) => p.includes(","))) return USE_A_DOT;
  if (prizes.length < count || prizes.some((p) => stroopsOf(p) === null)) return "Give every place a positive USDC amount, at most 7 decimals.";
  const why = shortfall(budget, prizes);
  return why && `${capital(why)}.`;
}

/** What happens to the part of the budget no prize uses. Less than a cent is never returned (`nothingLeft`). */
export function spareLine(spare: bigint): string {
  if (spare <= 0n) return "";
  if (spare < ESCROW_DUST_STROOPS) return " Less than one cent is left over; it stays in the escrow.";
  return ` The other ${formatUsdc(fromStroops(spare))} of the budget goes back to you with the remainder after you close.`;
}

/** The server names a refused field by its key; the form shows it under these labels. */
const FIELD_LABELS = { title: "Title", brief: "Brief", prizes: "Prizes", budget: "Budget", deadlineAt: "Deadline", disputeResolverPubkey: "Dispute resolver" };

const DAYS = [3, 7, 14, 30] as const;

export function CampaignForm({
  pinnedDisputeResolver,
  now,
  limits,
}: {
  /** The deployment's resolver key; when set the funder cannot choose another one. */
  pinnedDisputeResolver: string | null;
  now: number;
  limits: FunderLimitsView;
}) {
  const router = useRouter();
  const budgetLeft = toStroops(limits.maxOpenBudget) - toStroops(limits.openBudget);
  // A limit is reached: the server refuses a new campaign, so say it before the form is filled in.
  const blocked =
    limits.openCampaigns >= limits.maxOpenCampaigns
      ? "You have reached the open-campaign limit, so a new campaign can't be created. Close a campaign first, or abandon one that was never funded."
      : budgetLeft <= 0n
        ? "You have reached the open-budget limit, so a new campaign can't be created. Close a campaign first, or abandon one that was never funded."
        : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useFormError();
  const [days, setDays] = useState(7);
  const [draft, setDraft] = useState<Draft>({ title: "", brief: "", budget: "" });
  const [winners, setWinners] = useState(3);
  // The field's raw text, so a cleared field can be typed into; it is clamped into `winners` on blur and on submit.
  const [winnersText, setWinnersText] = useState("3");
  const [mode, setMode] = useState<PrizeMode>("equal");
  const [custom, setCustom] = useState<string[]>([]);
  const prizes = prizeList(mode, draft.budget, winners, custom);
  const problem = prizeProblem(mode, draft.budget, winners, prizes);

  function commitWinners(n: number) {
    setWinners(n);
    setWinnersText(String(n));
    setCustom((c) => Array.from({ length: n }, (_, i) => c[i] ?? ""));
  }
  // `now` comes from the server render so this stays a pure function of props and state.
  const closesAt = formatDateShort(new Date(now + days * 86_400_000));

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    const f = new FormData(e.currentTarget);
    const count = clampWinners(winnersText, winners);
    if (count !== winners) commitWinners(count);
    const body = {
      title: f.get("title"),
      brief: f.get("brief"),
      prizes: prizeList(mode, draft.budget, count, custom),
      budget: draft.budget,
      deadlineAt: new Date(Date.now() + days * 86_400_000).toISOString(),
      disputeResolverPubkey: f.get("disputeResolverPubkey"),
    };
    try {
      const { slug } = await sendJson<{ slug: string }>("/api/campaigns", body, { labels: FIELD_LABELS });
      router.push(`/campaigns/${slug}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed");
      setBusy(false);
    }
  }

  function onInput(e: React.FormEvent<HTMLFormElement>) {
    const f = new FormData(e.currentTarget);
    const text = (k: string) => {
      const v = f.get(k);
      return typeof v === "string" ? v : "";
    };
    setDraft({ title: text("title"), brief: text("brief"), budget: dotDecimal(text("budget")) });
  }

  return (
    <div className="grid items-start gap-8 xl:grid-cols-[minmax(0,1fr)_400px]">
      <form onSubmit={onSubmit} onInput={onInput} className="min-w-0 space-y-6 rounded-[30px] border border-white/[0.07] bg-[#0d0d0d] p-5 sm:p-8">
        <Limits limits={limits} budgetLeft={budgetLeft} blocked={blocked} />

        <label className="block">
          <span className={labelText}>Title</span>
          <input
            name="title"
            required
            minLength={3}
            maxLength={100}
            placeholder="What contributors will see first"
            className={cx(field, "font-display text-[clamp(1.4rem,2.4vw,1.9rem)] leading-tight placeholder:font-sans placeholder:text-[17px]")}
            style={{ fontVariationSettings: ax(88, 780) }}
          />
        </label>
        <div>
          <label className="block">
            <span className={labelText}>Brief</span>
            <textarea
              name="brief"
              required
              minLength={20}
              maxLength={4000}
              rows={6}
              className={cx(field, "leading-relaxed")}
              placeholder="What should contributors do? What must the post include? Be specific: the rubric's 'follows the brief' signal is scored against this text."
            />
          </label>
          <BriefNotes brief={draft.brief} />
        </div>
        <AmountField name="budget" label="Total budget (USDC)" placeholder="100" />
        <PrizeEditor
          budget={draft.budget}
          winners={winners}
          winnersText={winnersText}
          onWinnersText={(text) => {
            setWinnersText(text);
            // A count in range takes effect as it is typed; anything else waits for blur.
            const n = Number(text);
            if (Number.isInteger(n) && n >= 1 && n <= MAX_PRIZES) commitWinners(n);
          }}
          onWinnersBlur={() => commitWinners(clampWinners(winnersText, winners))}
          mode={mode}
          setMode={(m) => {
            // Setting each place starts from the equal split, so the funder edits amounts instead of typing them all.
            if (m === "custom") setCustom(Array.from({ length: winners }, (_, i) => custom[i] || (equalSplit(draft.budget, winners)[i] ?? "")));
            setMode(m);
          }}
          custom={custom}
          setCustom={setCustom}
          prizes={prizes}
        />
        <fieldset>
          <legend className={labelText}>Runs for</legend>
          <div className="mt-2.5 flex flex-wrap gap-2">
            {DAYS.map((d) => (
              <button
                key={d}
                type="button"
                aria-pressed={days === d}
                onClick={() => setDays(d)}
                className={cx(
                  "inline-flex h-11 items-center rounded-full border px-4 text-[14px] font-semibold transition-colors duration-150 sm:px-5",
                  days === d ? "border-paper bg-paper text-paper-ink" : "border-white/12 text-white/65 hover:border-white/30 hover:text-text",
                )}
              >
                {d} days
              </button>
            ))}
          </div>
          <p className="mt-2.5 text-[13px] leading-relaxed text-white/60">
            Closes {closesAt}. After that you close the campaign here, and the dispute resolver returns what is left of the budget, less
            the 0.3% protocol fee.
          </p>
        </fieldset>
        <label className="block">
          <span className={labelText}>Dispute resolver public key</span>
          {pinnedDisputeResolver ? (
            <>
              <input type="hidden" name="disputeResolverPubkey" value={pinnedDisputeResolver} />
              <span className={cx(field, "block break-all font-mono text-[13px] text-white/75")}>{pinnedDisputeResolver}</span>
            </>
          ) : (
            <input name="disputeResolverPubkey" required pattern="G[A-Z2-7]{55}" className={cx(field, "font-mono text-[13px]")} />
          )}
          <span className="mt-2 block text-[13px] leading-relaxed text-white/60">
            {pinnedDisputeResolver
              ? "Proofwork's resolver key, kept in a wallet and never on the server."
              : "This site sets no key, so enter the one of somebody you trust, not your own."}{" "}
            After you close the campaign, it signs the return of what is left in the escrow. Proofwork builds that transaction to pay your
            wallet only; the escrow contract itself lets the resolver name the destination.{" "}
            <a href="/custody" target="_blank" rel="noreferrer" className="text-white/75 underline decoration-white/30 underline-offset-4 hover:text-text">
              Custody and fees{"\u00a0"}↗
            </a>
          </span>
        </label>
        {error ? (
          <p role="alert" className="rounded-2xl border border-fail-line bg-fail-soft px-4 py-3 text-sm text-fail">
            {error}
          </p>
        ) : null}
        <p className="border-t border-white/[0.07] pt-6 text-[13px] text-white/75">
          A saved campaign cannot be changed. Check the title, the brief, the prizes, the budget and the deadline first.
        </p>
        <div className="flex flex-wrap items-center gap-4">
          <Button type="submit" disabled={blocked !== null || problem !== null} busy={busy} busyLabel="Saving…">
            Save campaign
          </Button>
          {problem ? (
            <p role="status" className="text-[13px] font-medium text-fail">
              {problem}
            </p>
          ) : (
            <p className="text-[13px] text-white/60">Saving signs nothing. Deploy and fund come next, on the campaign page.</p>
          )}
        </div>
      </form>

      <div className="xl:sticky xl:top-10">
        <Preview draft={draft} prizes={prizes} winners={winners} days={days} closesAt={closesAt} />
      </div>
    </div>
  );
}

function AmountField({ name, label, placeholder }: { name: string; label: string; placeholder: string }) {
  return (
    <label className="flex h-full flex-col justify-between">
      <span className={labelText}>{label}</span>
      <span className="relative mt-2 block">
        <input
          name={name}
          required
          inputMode="decimal"
          placeholder={placeholder}
          className="w-full rounded-[18px] border border-white/10 bg-white/[0.03] py-2.5 pl-4 pr-20 font-display text-[44px] leading-none text-text outline-none transition-colors duration-200 placeholder:text-white/15 hover:border-white/20 focus-visible:border-accent focus-visible:outline-none"
          style={{ fontVariationSettings: ax(65, 900) }}
        />
        <span aria-hidden="true" className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 font-mono text-[12px] text-white/55">
          USDC
        </span>
      </span>
    </label>
  );
}

/** The per-funder caps as two meter rows that turn red at the cap, with the same words the server uses. */
function Limits({ limits, budgetLeft, blocked }: { limits: FunderLimitsView; budgetLeft: bigint; blocked: string | null }) {
  return (
    <section aria-label="Your limits" className="rounded-[22px] bg-white/[0.03] p-4 sm:p-5">
      <h2 className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Your limits</h2>
      <div className="mt-4 grid gap-5 sm:grid-cols-2 sm:gap-8">
        <LimitMeter
          label="Open campaigns"
          value={`${limits.openCampaigns} of ${limits.maxOpenCampaigns} in use`}
          used={limits.openCampaigns}
          max={limits.maxOpenCampaigns}
          over={limits.openCampaigns >= limits.maxOpenCampaigns}
        />
        <LimitMeter
          label="Open budget"
          value={`${formatUsdc(limits.openBudget)} of ${formatUsdc(limits.maxOpenBudget)} in use${budgetLeft > 0n ? `, ${formatUsdc(fromStroops(budgetLeft))} left` : ""}`}
          used={limits.openBudget}
          max={limits.maxOpenBudget}
          over={budgetLeft <= 0n}
        />
      </div>
      <p className="mt-4 text-[12.5px] leading-relaxed text-white/60">
        A campaign starts to count when its escrow is deployed and stops when it is closed. A new campaign can&apos;t be
        created while a limit is reached, or with a budget larger than what is left.
      </p>
      {blocked ? (
        <p role="alert" className="mt-3 text-sm font-medium text-fail">
          {blocked}
        </p>
      ) : null}
    </section>
  );
}

/**
 * The prizes: how many winners, and either the budget shared equally between
 * them or an amount per place. The list is fixed once the campaign is saved
 * and shown to contributors before they post. The server checks it again.
 */
function PrizeEditor({
  budget,
  winners,
  winnersText,
  onWinnersText,
  onWinnersBlur,
  mode,
  setMode,
  custom,
  setCustom,
  prizes,
}: {
  budget: string;
  winners: number;
  winnersText: string;
  onWinnersText: (text: string) => void;
  onWinnersBlur: () => void;
  mode: PrizeMode;
  setMode: (m: PrizeMode) => void;
  custom: string[];
  setCustom: (c: string[]) => void;
  prizes: string[];
}) {
  const budgetStroops = stroopsOf(budget);
  const amounts = prizes.map(stroopsOf);
  const sum = amounts.every((a) => a !== null) ? amounts.reduce<bigint>((t, a) => t + (a ?? 0n), 0n) : null;
  const over = sum !== null && budgetStroops !== null && sum > budgetStroops;
  const spare = sum !== null && budgetStroops !== null && sum < budgetStroops ? budgetStroops - sum : 0n;
  return (
    <fieldset className="space-y-4">
      <legend className={labelText}>Prizes</legend>
      <p className="text-[13px] leading-relaxed text-white/60">
        A person reviews every post; passes are eligible. After the deadline you pick the winners and give each a place. Each place pays its own prize.
      </p>
      <div className="flex flex-wrap items-end gap-4">
        <label className="block">
          <span className="text-[13px] text-white/70">Winners</span>
          <input
            type="number"
            min={1}
            max={MAX_PRIZES}
            value={winnersText}
            onChange={(e) => onWinnersText(e.target.value)}
            onBlur={onWinnersBlur}
            className={cx(field, "w-28 font-mono")}
          />
        </label>
        <div role="group" aria-label="How prizes are set" className="flex flex-wrap gap-2">
          {(
            [
              ["equal", "Equal prizes"],
              ["custom", "Set each place"],
            ] as const
          ).map(([m, label]) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => setMode(m)}
              className={cx(
                "inline-flex h-11 items-center rounded-full border px-4 text-[14px] font-semibold transition-colors duration-150 sm:px-5",
                mode === m ? "border-paper bg-paper text-paper-ink" : "border-white/12 text-white/65 hover:border-white/30 hover:text-text",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {mode === "equal" ? (
        <p className="text-[13px] text-white/70">
          {prizes[0]
            ? winners === 1
              ? `The one winner gets ${formatUsdc(prizes[0])}: the whole budget.`
              : `Each of the ${winners} winners gets ${formatUsdc(prizes[0])}: the budget shared equally.`
            : budgetStroops !== null
              ? `The budget is too small to split between ${winners} winners.`
              : "Set a budget to share it between the winners."}
        </p>
      ) : (
        <ol className="grid gap-2 sm:grid-cols-3">
          {Array.from({ length: winners }, (_, i) => (
            <li key={i}>
              <label className="flex items-center gap-2 rounded-[14px] border border-white/10 bg-white/[0.03] px-3 py-2 focus-within:border-accent">
                <span className="w-10 shrink-0 font-mono text-[12px] text-white/60">{ordinal(i + 1)}</span>
                <input
                  inputMode="decimal"
                  required
                  aria-label={`Prize for ${ordinal(i + 1)} place (USDC)`}
                  value={custom[i] ?? ""}
                  onChange={(e) => setCustom(Array.from({ length: winners }, (_, j) => (j === i ? e.target.value : (custom[j] ?? ""))))}
                  placeholder="0"
                  className="min-w-0 flex-1 bg-transparent text-[15px] text-text outline-none placeholder:text-white/25"
                />
                <span className="font-mono text-[11px] text-white/55">USDC</span>
              </label>
            </li>
          ))}
        </ol>
      )}
      {sum !== null && budgetStroops !== null ? (
        <p className={cx("text-[13px]", over ? "font-medium text-fail" : "text-white/60")}>
          {over
            ? `The prizes add up to ${formatUsdc(fromStroops(sum))}, more than the ${formatUsdc(fromStroops(budgetStroops))} budget.`
            : `The prizes add up to ${formatUsdc(fromStroops(sum))}.${spareLine(spare)}`}
        </p>
      ) : null}
    </fieldset>
  );
}

/** The bounty card contributors will see, drawn from what is typed so far: the prize pool huge, one slot per place. */
function Preview({ draft, prizes, winners, days, closesAt }: { draft: Draft; prizes: string[]; winners: number; days: number; closesAt: string }) {
  // Positive decimals the preview can draw with, in stroops; validation proper is the server's.
  const amounts = prizes.map(stroopsOf);
  const pool = amounts.length > 0 && amounts.every((a) => a !== null) ? fromStroops(amounts.reduce<bigint>((t, a) => t + (a ?? 0n), 0n)) : null;
  // The places come from the winners count, so an empty prize list still draws them.
  const slots = winners;
  const shown = Math.min(slots, 40);
  return (
    <section aria-label="Preview" className="space-y-3">
      <p className="flex items-center justify-between font-mono text-[11px] uppercase tracking-[0.16em] text-white/60">
        <span>Preview · bounty card</span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden="true" className="size-1.5 animate-ping rounded-full bg-accent text-accent" />
          live
        </span>
      </p>
      <div data-surface="paper" className="flex min-h-[480px] flex-col rounded-[30px] bg-paper p-7 text-paper-ink shadow-[0_40px_100px_-40px_rgba(0,0,0,0.8)]">
        <div className="flex items-center justify-between gap-3 text-sm">
          <span className="font-semibold">Your team</span>
          <span className="rounded-full bg-black px-2.5 py-1 font-mono text-[11px] text-accent">{`${days}d left`}</span>
        </div>
        <p
          className={cx("mt-6 line-clamp-3 font-display text-[clamp(1.8rem,2.6vw,2.3rem)] leading-[0.95] [overflow-wrap:anywhere]", !draft.title && "text-black/45")}
          style={{ fontVariationSettings: ax(85, 800) }}
        >
          {draft.title || "Your campaign title"}
        </p>
        <div className="mt-auto pt-8">
          <p
            className={cx("font-display text-[clamp(5rem,9vw,7rem)] leading-[0.8] transition-colors [overflow-wrap:anywhere]", !pool && "text-black/45")}
            style={{ fontVariationSettings: figureAxes(pool ? figure(pool) : "0") }}
          >
            {pool ? figure(pool) : "0"}
          </p>
          <p className="mt-2 text-sm font-semibold">{`USDC prize pool · ${slots} ${slots === 1 ? "winner" : "winners"}`}</p>
          {pool ? (
            <p className="mt-2 text-xs text-black/65">{describePrizes(prizes, figure)}</p>
          ) : null}
          <div className="mt-5 flex min-h-6 gap-[3px]" aria-hidden="true">
            {shown > 0
              ? Array.from({ length: shown }, (_, i) => <span key={`${slots}-${i}`} className="h-6 min-w-0 flex-1 animate-pop rounded-[3px] bg-black/12" style={{ animationDelay: `${i * 12}ms` }} />)
              : <span className="h-6 flex-1 rounded-[3px] border border-dashed border-black/20" />}
          </div>
          <div className="mt-2 flex flex-wrap justify-between gap-2 text-xs text-black/60">
            <span>{pool ? `0 of ${slots} prizes paid${slots > shown ? ` (first ${shown} shown)` : ""}` : "Set a budget and the prizes"}</span>
            <span className="whitespace-nowrap">{`Closes ${closesAt}`}</span>
          </div>
          <span aria-hidden="true" className="mt-5 flex items-center justify-between rounded-full bg-black px-5 py-3.5 text-sm font-semibold text-white">
            Do this bounty <span>→</span>
          </span>
        </div>
      </div>
      <p className="text-[12.5px] leading-relaxed text-white/60">
        Each winner receives the prize less the 0.3% protocol fee. Contributors see the prizes once the budget is in escrow, before anyone posts.
      </p>
    </section>
  );
}
