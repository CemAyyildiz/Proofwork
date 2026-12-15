"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Avatar } from "@/components/profile/avatar";
import { formField, formLabel } from "@/components/profile-form";
import { Button, buttonClasses } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { PROFILE_LIMITS, safeNext, welcomePath } from "@/domain/profile";
import { WELCOME_RETURN } from "@/domain/x-connect";
import { shortKey } from "@/lib/format";

/**
 * Where the welcome flow ends. The page carries it as `next` until the X step
 * leaves the site for Sign in with X, which brings back only the outcome, so
 * it is also kept for this tab in sessionStorage. A per-tab convenience: when
 * it is gone the flow ends on the campaign list.
 */
const NEXT_KEY = "pw:welcome-next";

function readStored(): string | null {
  try {
    return window.sessionStorage.getItem(NEXT_KEY);
  } catch {
    return null;
  }
}

export function useWelcomeNext(fromPage: string): string {
  const [next, setNext] = useState(fromPage);
  useEffect(() => {
    try {
      if (fromPage !== "/") {
        window.sessionStorage.setItem(NEXT_KEY, fromPage);
        return;
      }
    } catch {
      return;
    }
    const stored = readStored();
    // Read after mount: the server render cannot see this tab's storage.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- one read of browser-only state after hydration
    if (stored) setNext(safeNext(stored));
  }, [fromPage]);
  return next;
}

function forgetNext() {
  try {
    window.sessionStorage.removeItem(NEXT_KEY);
  } catch {
    // Storage blocked: nothing was kept.
  }
}

/** Where the flow ends when nothing says otherwise. */
const DEFAULT_END = "/explore";
const endOf = (next: string) => (next === "/" ? DEFAULT_END : next);

async function postLater(): Promise<void> {
  const res = await fetch("/api/profile", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "later" }) });
  if (!res.ok) throw new Error(`request failed (${res.status})`);
}

/** "Skip setup" in the top bar: records that the wallet was asked, then leaves for where it came from. */
export function SkipSetup({ next, asked }: { next: string; asked: boolean }) {
  const router = useRouter();
  const end = useWelcomeNext(next);
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void (asked ? Promise.resolve() : postLater())
          .catch(() => undefined)
          .finally(() => {
            forgetNext();
            router.push(endOf(end));
            router.refresh();
          });
      }}
      className="inline-flex min-h-11 items-center whitespace-nowrap rounded-full px-3 text-[13.5px] font-semibold text-white/60 transition-colors hover:bg-white/[0.05] hover:text-white disabled:opacity-50 sm:px-4"
    >
      {busy ? "Leaving…" : "Skip setup"}
    </button>
  );
}

/** The card a visitor's public page leads with, drawn from what is typed so far. */
export function AccountPreview({ pubkey, name, bio, xConnected }: { pubkey: string; name: string; bio: string; xConnected: boolean }) {
  const shown = name.trim();
  return (
    <figure aria-label="Preview of your public card" className="relative">
      <div className="absolute -inset-6 -z-10 rounded-[48px] bg-accent/10 blur-3xl" aria-hidden="true" />
      <div className="overflow-hidden rounded-[30px] bg-paper text-paper-ink shadow-[0_40px_120px_-40px_rgba(253,218,36,0.35)]">
        <div className="flex items-center justify-between bg-accent px-6 py-3">
          <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.2em]">Proofwork profile</span>
          <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.2em]">Preview</span>
        </div>
        <div className="space-y-5 p-6 sm:p-7">
          <div className="flex items-center gap-4">
            <Avatar pubkey={pubkey} className="size-16 shrink-0 rounded-[18px]" />
            <div className="min-w-0">
              <p
                className={cx("truncate font-display text-[2rem] leading-[1.05]", shown ? "text-paper-ink" : "text-black/25")}
                style={{ fontVariationSettings: '"wdth" 80, "wght" 880' }}
              >
                {shown || "Your name"}
              </p>
              <p className="mt-1 font-mono text-[12px] text-black/55">{shortKey(pubkey)}</p>
            </div>
          </div>
          <p className={cx("min-h-[3.2em] text-[14.5px] leading-relaxed", bio.trim() ? "text-black/75" : "text-black/30")}>
            {bio.trim() || "A line about what you build or write."}
          </p>
          <div className="flex flex-wrap items-center gap-2 border-t border-black/10 pt-4">
            <span
              className={cx(
                "inline-flex h-8 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-semibold",
                xConnected ? "bg-black text-white" : "border border-dashed border-black/25 text-black/45",
              )}
            >
              {xConnected ? "X verified ✓" : "X not connected"}
            </span>
          </div>
        </div>
      </div>
      <figcaption className="mt-4 text-center text-[12.5px] text-white/45">This is how funders and reviewers see you.</figcaption>
    </figure>
  );
}

type ErrorBody = { message?: string; details?: { issues?: Array<{ path: unknown[]; message: string }> } };

/**
 * Step 1: the public name and bio, with the card beside it. The private
 * fields (Telegram, city, country) are left to Settings; ones already saved
 * are sent back unchanged, since saving replaces the whole profile.
 */
export function NameStep({
  pubkey,
  next,
  asked,
  xConnected,
  initial,
}: {
  pubkey: string;
  next: string;
  /** The wallet already has a profile row: skipping records nothing. */
  asked: boolean;
  xConnected: boolean;
  initial: { displayName: string; bio: string; telegram: string; country: string; city: string };
}) {
  const router = useRouter();
  const end = useWelcomeNext(next);
  const [name, setName] = useState(initial.displayName);
  const [bio, setBio] = useState(initial.bio);
  const [busy, setBusy] = useState<"save" | "skip" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBusy("save");
    setError(null);
    try {
      const res = await fetch("/api/profile", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ displayName: name, bio, telegram: initial.telegram, country: initial.country, city: initial.city }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as ErrorBody | null;
        const issue = json?.details?.issues?.[0];
        setError(issue ? `${issue.message}.` : (json?.message ?? `Saving failed (${res.status}).`));
        setBusy(null);
        return;
      }
      router.push(welcomePath("x", end));
      router.refresh();
    } catch {
      setError("The request did not reach Proofwork. Try again.");
      setBusy(null);
    }
  }

  function skip() {
    setBusy("skip");
    void (asked ? Promise.resolve() : postLater())
      .catch(() => undefined)
      .finally(() => {
        router.push(welcomePath("x", end));
        router.refresh();
      });
  }

  return (
    <div className="grid items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,420px)] lg:gap-16">
      <form onSubmit={(e) => void save(e)} className="space-y-6">
        <label className="block">
          <span className={formLabel}>Display name</span>
          <input
            name="displayName"
            required
            autoFocus
            maxLength={PROFILE_LIMITS.displayName}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="nickname"
            placeholder="e.g. Ada Writes"
            className={cx(formField, "text-[17px]")}
          />
        </label>
        <label className="block">
          <span className="flex items-baseline justify-between">
            <span className={formLabel}>Bio</span>
            <span className="font-mono text-[11px] text-white/40">
              Optional · {bio.length}/{PROFILE_LIMITS.bio}
            </span>
          </span>
          <textarea
            name="bio"
            rows={3}
            maxLength={PROFILE_LIMITS.bio}
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            placeholder="One or two lines about what you build or write"
            className={cx(formField, "leading-relaxed")}
          />
        </label>
        {error ? (
          <p role="alert" className="text-[13.5px] font-medium text-fail">
            {error}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-3 pt-2">
          <Button type="submit" busy={busy === "save"} busyLabel="Saving…" disabled={busy !== null || name.trim() === ""}>
            Continue <span aria-hidden="true">→</span>
          </Button>
          <Button type="button" variant="secondary" busy={busy === "skip"} busyLabel="Skipping…" disabled={busy !== null} onClick={skip}>
            Skip this step
          </Button>
        </div>
        <p className="text-[13px] leading-relaxed text-white/45">You can change your name any time in Account settings. Nothing here is needed to fund or review.</p>
      </form>
      <AccountPreview pubkey={pubkey} name={name} bio={bio} xConnected={xConnected} />
    </div>
  );
}

/** Step 2's way out to Sign in with X: a link, since the flow leaves the site by redirect. `next` is kept for the way back. */
export function ConnectX({ next }: { next: string }) {
  useWelcomeNext(next);
  return (
    <a href={`/api/x/connect?slug=${WELCOME_RETURN}`} className={buttonClasses("primary", "md")}>
      <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" aria-hidden="true" focusable="false">
        <path d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.77L17.75 3Zm-1.08 16.17h1.7L7.4 4.74H5.58l11.09 14.43Z" />
      </svg>
      Connect X
    </a>
  );
}

/** A link to another welcome step that keeps where the flow ends. */
export function StepLink({ step, next, variant = "primary", children }: { step: "x" | "done"; next: string; variant?: "primary" | "secondary"; children: React.ReactNode }) {
  const end = useWelcomeNext(next);
  return (
    <Link href={welcomePath(step, end)} className={buttonClasses(variant, "md")}>
      {children}
    </Link>
  );
}

/** The last step's way out: back to where the visitor signed in, or the campaign list. */
export function FinishLink({ next }: { next: string }) {
  const end = useWelcomeNext(next);
  const to = endOf(end);
  return (
    <Link href={to} onClick={forgetNext} className={buttonClasses("primary", "md")}>
      {to === DEFAULT_END ? "Browse open campaigns" : "Continue where you were"} <span aria-hidden="true">→</span>
    </Link>
  );
}
