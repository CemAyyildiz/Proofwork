"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { publicEnv } from "@/config/public-env";
import { DISCLOSURE } from "@/domain/disclosure";
import { submissionUrlSchema } from "@/domain/submission-url";
import { makesStale, sendJson } from "@/lib/send-json";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { useSay } from "@/components/site/panel-live";
import { StepRow } from "@/components/site/steps";
import { useFormError } from "@/components/use-form-error";

/** Below this many characters a half-typed link is not called wrong yet. */
const HINT_AFTER = 12;

/**
 * Submit gate: `valid` uses the same schema the server applies
 * (domain/submission-url.ts; the server still re-checks), `wrong` says whether
 * to show the wrong-link hint.
 */
export function urlGate(value: string): { valid: boolean; wrong: boolean } {
  const valid = submissionUrlSchema.safeParse(value).success;
  return { valid, wrong: !valid && value.trim().length > HINT_AFTER };
}

export function SubmitForm({
  campaignSlug,
  payTo,
  locked = false,
}: {
  campaignSlug: string;
  payTo: string;
  /** True until the wallet can receive USDC and has its X account connected: the field and submit stay disabled. */
  locked?: boolean;
}) {
  const router = useRouter();
  const say = useSay();
  const [sending, setSending] = useState(false);
  // Busy until the refreshed page is here, so a second press never meets "you already submitted".
  const [refreshing, startRefresh] = useTransition();
  const busy = sending || refreshing;
  const [error, setError] = useFormError();
  const [value, setValue] = useState("");
  const hintId = useId();
  const inputId = useId();

  const { valid, wrong } = urlGate(value);

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (locked) return;
    setSending(true);
    setError(null);
    const workUrl = String(new FormData(e.currentTarget).get("workUrl") ?? "");
    try {
      await sendJson("/api/submissions", { campaignSlug, workUrl }, { labels: { workUrl: "Link" } });
      say("Your post was received and waits for review.");
      startRefresh(() => router.refresh());
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed");
      // The refusal may be news to this page: the post is in from an earlier press, the campaign is closed or its places are taken.
      if (makesStale(err)) startRefresh(() => router.refresh());
    } finally {
      setSending(false);
    }
  }

  return (
    <StepRow state={locked ? "pending" : "current"} title={<label htmlFor={inputId}>Link to your post on X</label>}>
      <form onSubmit={onSubmit} noValidate>
        <div
          className={cx(
            "mt-3 flex h-14 items-center gap-2.5 rounded-2xl border bg-white/[0.06] px-4 transition-[border-color,box-shadow] duration-200",
            "focus-within:border-accent focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-accent",
            wrong ? "border-fail-line" : "border-white/10",
          )}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" className="shrink-0 fill-white/50" aria-hidden="true">
            <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
          </svg>
          <input
            id={inputId}
            name="workUrl"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            required
            disabled={locked}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="https://x.com/you/status/…"
            aria-invalid={wrong || undefined}
            aria-describedby={hintId}
            className="min-w-0 flex-1 bg-transparent font-mono text-base text-white sm:text-sm outline-none placeholder:text-white/30 focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50"
          />
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            strokeWidth="3"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={cx("shrink-0 stroke-accent transition-[opacity,transform] duration-300", valid ? "scale-100 opacity-100" : "scale-50 opacity-0")}
          >
            <path d="M5 12l5 5L20 7" />
          </svg>
        </div>
        <p id={hintId} aria-live="polite" className={cx("mt-2 min-h-[18px] text-[12.5px]", wrong ? "text-fail" : "text-white/55")}>
          {locked ? "Opens once the steps above are done." : wrong ? "That isn't an X post link. Copy it from the post's share menu." : "Only x.com or twitter.com status links."}
        </p>
        {error ? (
          <p role="alert" className="mt-2 text-[13px] text-fail">
            {error}
          </p>
        ) : null}
        {/* Locked, the step stays one line: the field, and what opens it. The button and terms come with it. */}
        {locked ? null : (
          <>
            <Button type="submit" disabled={!valid} busy={busy} busyLabel="Submitting…" className="mt-3 h-14 w-full text-[15px]">
              Submit for review <span aria-hidden="true">→</span>
            </Button>
            <p className="mt-3 text-[13px] leading-relaxed text-white/80">{DISCLOSURE}</p>
            <p className="mt-2 text-[12.5px] leading-relaxed text-white/55">
              One submission per wallet, with a post from your connected X account. The post must stay public until the campaign closes. If it wins, the
              post&apos;s number, your wallet and the prize are written into the escrow contract on Stellar and stay there.
            </p>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4 text-[13px] text-white/60">
              <span>Paid in USDC to</span>
              <HashChip value={payTo} head={4} tail={4} href={publicEnv.explorerAccountUrl(payTo)} />
            </div>
          </>
        )}
      </form>
    </StepRow>
  );
}
