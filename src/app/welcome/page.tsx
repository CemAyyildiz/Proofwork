import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { xNotice } from "@/components/contributor-state";
import { SignedOut } from "@/components/signed-out";
import { buttonClasses } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { Logo } from "@/components/ui/logo";
import { NetworkBadge } from "@/components/ui/network-badge";
import { AccountPreview, ConnectX, FinishLink, NameStep, SkipSetup, StepLink } from "@/components/welcome/welcome-client";
import { BlockedAccount } from "@/components/workspace/blocked-wallet";
import { XNoticeText } from "@/components/x-notice";
import { xConfig } from "@/config/env";
import { publicEnv } from "@/config/public-env";
import { db } from "@/db/client";
import { profilePath, profileTabPath, safeNext, WELCOME_STEPS, welcomeStepOf, type WelcomeStep } from "@/domain/profile";
import { xOutcomeSchema } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { blockState } from "@/services/moderation";
import { getOwnProfile } from "@/services/profile";
import { xAccountFor } from "@/services/x-account";

export const dynamic = "force-dynamic";
/** As the public and workspace layouts: a stalled database answers with an error after 15 s. */
export const maxDuration = 15;
export const metadata: Metadata = { title: "Welcome", robots: { index: false } };

type Search = { step?: string | string[]; next?: string | string[]; x?: string | string[] };

const STEP_LABELS: Record<WelcomeStep, string> = { name: "Your name", x: "X account", done: "Ready" };

/** The steps as a row of numbered pills; the current one is yellow, the finished ones before it checked, a skipped one plain. */
function Steps({ current, finished }: { current: WelcomeStep; finished: Record<WelcomeStep, boolean> }) {
  const at = WELCOME_STEPS.indexOf(current);
  return (
    <ol aria-label="Setup steps" className="flex items-center gap-2">
      {WELCOME_STEPS.map((s, i) => {
        const done = i < at && finished[s];
        const active = i === at;
        return (
          <li key={s} aria-current={active ? "step" : undefined} className="flex items-center gap-2">
            <span
              className={cx(
                "grid size-7 place-items-center rounded-full font-mono text-[11.5px] font-semibold transition-colors",
                active ? "bg-accent text-accent-ink" : done ? "bg-white/15 text-white" : "border border-white/15 text-white/40",
              )}
            >
              {done ? "✓" : i + 1}
            </span>
            <span className={cx("hidden text-[13px] font-medium sm:inline", active ? "text-white" : "text-white/55")}>{STEP_LABELS[s]}</span>
            {i < WELCOME_STEPS.length - 1 ? <span aria-hidden="true" className="mx-1 hidden h-px w-8 bg-white/15 sm:block" /> : null}
          </li>
        );
      })}
    </ol>
  );
}

function Heading({ eyebrow, title, children }: { eyebrow: string; title: string; children?: ReactNode }) {
  return (
    <div className="max-w-[640px] space-y-4">
      <p className="font-mono text-[11px] font-medium uppercase tracking-[0.2em] text-accent">{eyebrow}</p>
      <h1 className="font-display text-[clamp(2.4rem,5vw,3.6rem)] leading-[0.95]" style={{ fontVariationSettings: '"wdth" 82, "wght" 880' }}>
        {title}
      </h1>
      {children ? <div className="max-w-[56ch] text-[16px] leading-relaxed text-white/65">{children}</div> : null}
    </div>
  );
}

/** One line of the summary. `ok` null: this page did not look, so it claims neither. */
function Check({ ok, label, detail }: { ok: boolean | null; label: string; detail: string }) {
  return (
    <li className="flex items-start gap-4 rounded-[22px] border border-white/[0.08] bg-white/[0.025] p-4 sm:p-5">
      <span
        aria-hidden="true"
        className={cx("mt-0.5 grid size-8 shrink-0 place-items-center rounded-full text-[14px] font-bold", ok ? "bg-accent text-accent-ink" : "border border-dashed border-white/25 text-white/40")}
      >
        {ok === null ? "?" : ok ? "✓" : "–"}
      </span>
      <span>
        <span className="block text-[15px] font-semibold text-white">
          {label}
          <span className="sr-only">{ok === null ? " (not checked here)" : ok ? " (done)" : " (not yet)"}</span>
        </span>
        <span className="mt-1 block text-[13.5px] leading-relaxed text-white/55">{detail}</span>
      </span>
    </li>
  );
}

/**
 * The first sign-in's setup, on its own focused page: a name with a live
 * preview of the public card, then the X account, then a summary. Every step
 * can be skipped; the private fields and everything else live in Account
 * settings. A wallet arrives here once, when it has no profile row (see
 * `promptTarget`); it can come back any time from the account page. A blocked
 * wallet reads that it is blocked, since every step would be refused.
 */
export default async function WelcomePage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await currentUser();
  const params = await searchParams;
  const outcome = xOutcomeSchema.safeParse(params.x);
  if (!user) {
    const said = xNotice(outcome.success ? outcome.data : null, { signedIn: false, connected: false });
    return (
      <main className="mx-auto w-full max-w-[1100px] px-4 py-16 md:px-10">
        {said ? <XNoticeText notice={said} className="mx-auto max-w-[460px] text-[14px]" /> : null}
        <SignedOut />
      </main>
    );
  }
  const next = typeof params.next === "string" ? safeNext(params.next) : "/";
  const [profile, x, block] = await Promise.all([getOwnProfile(user.pubkey), xAccountFor(user.pubkey), blockState(user.pubkey, db)]);
  const named = profile?.displayName != null;
  const step = welcomeStepOf(params, named);
  const notice = xNotice(outcome.success ? outcome.data : null, { signedIn: true, connected: x !== null });
  const xAvailable = xConfig() !== null;

  let body: ReactNode;
  if (block) {
    body = (
      <div className="space-y-8">
        <Heading eyebrow="Welcome to Proofwork" title="Setup is not possible right now." />
        {notice ? <XNoticeText notice={notice} className="max-w-[56ch] text-[14px]" /> : null}
        <BlockedAccount reason={block.reason} />
        <div className="flex flex-wrap items-center gap-3">
          <FinishLink next={next} />
          <Link href={profileTabPath("overview")} className={buttonClasses("secondary", "md")}>
            Go to your account
          </Link>
        </div>
      </div>
    );
  } else if (step === "name") {
    body = (
      <div className="space-y-10">
        <Heading eyebrow="Welcome to Proofwork" title="Let's set up your account.">
          Pick the name for your public page. It stands above your approved posts and your payouts, and anyone with the link can see it.
        </Heading>
        {/* Another wallet signing in here starts with its own name, not with what was typed for the last one. */}
        <NameStep
          key={user.pubkey}
          pubkey={user.pubkey}
          next={next}
          asked={profile !== null}
          xConnected={x !== null}
          initial={{
            displayName: profile?.displayName ?? "",
            bio: profile?.bio ?? "",
            telegram: profile?.telegram ?? "",
            country: profile?.country ?? "",
            city: profile?.city ?? "",
          }}
        />
      </div>
    );
  } else if (step === "x") {
    body = (
      <div className="grid items-center gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,420px)] lg:gap-16">
        <div className="space-y-8">
          <Heading eyebrow="Step 2 of 3" title={x ? "Your X account is connected." : "Connect your X account."}>
            {x
              ? "Posts you submit are checked against this account, so only your own work counts."
              : "Only posts written by the X account connected to your wallet can win a prize. Connect it once, here or later from a campaign."}{" "}
            Proofwork keeps the account&apos;s ID and when it was connected, never a password or token.{" "}
            <Link href="/data" className="font-semibold text-white underline decoration-white/30 underline-offset-4 hover:decoration-white">
              What Proofwork stores
            </Link>
          </Heading>
          {notice ? <XNoticeText notice={notice} className="max-w-[56ch] text-[14px]" /> : null}
          <div className="flex flex-wrap items-center gap-3">
            {x ? (
              <StepLink step="done" next={next}>
                Continue <span aria-hidden="true">→</span>
              </StepLink>
            ) : xAvailable ? (
              <>
                <ConnectX wallet={user.pubkey} next={next} />
                <StepLink step="done" next={next} variant="secondary">
                  Not now
                </StepLink>
              </>
            ) : (
              <>
                <p className="w-full text-[14px] text-white/55">X sign-in is not set up on this site yet.</p>
                <StepLink step="done" next={next}>
                  Continue <span aria-hidden="true">→</span>
                </StepLink>
              </>
            )}
          </div>
          {x ? null : <p className="text-[13px] text-white/55">Needed only to submit posts. Funders and reviewers can skip it.</p>}
        </div>
        <AccountPreview pubkey={user.pubkey} name={profile?.displayName ?? ""} bio={profile?.bio ?? ""} xConnected={x !== null} />
      </div>
    );
  } else {
    body = (
      <div className="grid items-start gap-12 lg:grid-cols-[minmax(0,1fr)_minmax(0,420px)] lg:gap-16">
        <div className="space-y-8">
          <Heading eyebrow="All set" title={named ? `You're in, ${profile?.displayName ?? ""}.` : "You're in."}>
            You can look around now. Anything left open below can be finished later from Account.
          </Heading>
          <ul className="max-w-[560px] space-y-3">
            <Check ok={named} label="Display name" detail={named ? "Shown on your public page." : "Without one, you have no public page yet."} />
            <Check ok={x !== null} label="X account" detail={x ? "Posts you submit are checked against it." : "Connect it before you submit a post."} />
            <Check
              ok={null}
              label="Wallet"
              detail={`Your wallet must be able to receive USDC to be paid. ${
                publicEnv.isMainnet ? "A new wallet also needs about 2 XLM from an exchange or another wallet first. " : ""
              }The campaign page checks it and shows the steps.`}
            />
          </ul>
          <div className="flex flex-wrap items-center gap-3">
            <FinishLink next={next} />
            <Link href={profileTabPath("overview")} className={buttonClasses("secondary", "md")}>
              Go to your account
            </Link>
          </div>
          {named ? (
            <Link href={profilePath(user.pubkey)} className="inline-flex min-h-11 items-center text-[13.5px] font-semibold text-accent underline-offset-4 hover:underline">
              See your public page →
            </Link>
          ) : null}
        </div>
        <AccountPreview pubkey={user.pubkey} name={profile?.displayName ?? ""} bio={profile?.bio ?? ""} xConnected={x !== null} />
      </div>
    );
  }

  return (
    <div className="relative min-h-screen overflow-hidden bg-canvas">
      <div aria-hidden="true" className="pointer-events-none absolute -right-40 -top-40 size-[560px] rounded-full bg-accent/[0.06] blur-[120px]" />
      <header className="relative z-10 border-b border-white/[0.07]">
        <div className="mx-auto flex h-[72px] w-full max-w-[1180px] items-center justify-between gap-4 px-4 md:px-10">
          <Link href="/" className="inline-flex min-h-11 min-w-11 items-center rounded-full" aria-label="Proofwork home">
            <span className="sm:hidden">
              <Logo wordmark={false} />
            </span>
            <span className="hidden sm:inline">
              <Logo />
            </span>
          </Link>
          {block ? null : <Steps current={step} finished={{ name: named, x: x !== null, done: false }} />}
          <div className="flex items-center gap-2">
            <span className="hidden md:contents">
              <NetworkBadge />
            </span>
            {block || step === "done" ? null : <SkipSetup next={next} asked={profile !== null} />}
          </div>
        </div>
      </header>
      <main className="relative z-10 mx-auto w-full max-w-[1180px] px-4 pb-24 pt-12 md:px-10 lg:pt-20">{body}</main>
    </div>
  );
}
