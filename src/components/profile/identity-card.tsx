import type { ReactNode } from "react";
import { amount, netOfFee } from "@/components/site/amount";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { NetworkBadge } from "@/components/ui/network-badge";
import { ax, isZero, Label, RiseWords } from "@/components/workspace/kit";
import { CountUp } from "@/components/workspace/motion-bits";
import { publicEnv } from "@/config/public-env";
import { shortKey } from "@/lib/format";
import type { ProfileView } from "@/services/profile";
import { Avatar } from "./avatar";

export type IdentityFacts = Pick<ProfileView, "pubkey" | "displayName" | "bio" | "xUrl" | "xHandle" | "approvedCount" | "payoutCount" | "fundedCount" | "paidAmount">;

/** The name a card leads with: the saved display name, or the short address until there is one. */
export function nameOf(p: Pick<IdentityFacts, "pubkey" | "displayName">): string {
  return p.displayName ?? shortKey(p.pubkey);
}

/** The X mark, drawn here so no image is fetched. */
function XMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true" focusable="false">
      <path d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.47 21H2.4l7.17-8.2L2 3h6.33l4.37 5.77L17.75 3Zm-1.08 16.17h1.7L7.4 4.74H5.58l11.09 14.43Z" />
    </svg>
  );
}

/**
 * The connected X account: its handle when a submitted post names it, else
 * just "X verified". Links to the account by its numeric ID, which X always
 * resolves, even after a handle change.
 */
export function XBadge({ url, handle }: { url: string; handle: string | null }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex h-11 items-center gap-2 rounded-full border border-white/15 bg-white/[0.04] pl-2 pr-3.5 text-[13.5px] font-semibold text-white transition-colors duration-200 hover:border-white/40 hover:bg-white/[0.08] md:h-9"
    >
      <span className="grid size-6 place-items-center rounded-full bg-white text-black">
        <XMark className="size-3" />
      </span>
      {handle ? `@${handle}` : "X verified"}
      <span className="inline-flex items-center gap-1 font-mono text-[10.5px] font-medium uppercase tracking-[0.14em] text-accent">
        <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
          <path d="M5 12.5l4.5 4.5L19 7.5" />
        </svg>
        {handle ? "Verified" : null}
      </span>
      <span className="sr-only">(X account connected to this wallet, opens X)</span>
    </a>
  );
}

/** One count on the card. A zero is a quiet line, never a giant "0". */
function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex min-w-0 flex-col-reverse justify-end">
      <dt className="mt-2 font-mono text-[10.5px] font-medium uppercase tracking-[0.16em] text-white/55">{label}</dt>
      <dd className={cx("font-display leading-[0.85]", value === 0 ? "pt-2 text-[15px] text-white/35" : "text-[clamp(2.4rem,4.4vw,3.5rem)] text-white")} style={{ fontVariationSettings: value === 0 ? ax(100, 500) : ax(64, 900) }}>
        {value === 0 ? "None yet" : <CountUp value={value.toLocaleString("en-US")} />}
      </dd>
    </div>
  );
}

/**
 * The identity card, the same on the profile hub and the public page: the
 * wallet's own avatar, its name (or short address), the X account, the
 * address and network, the bio and what it did on Proofwork. "full" is the
 * hero, a ticket whose yellow stub carries the USDC earned and the page's
 * actions; "compact" is the one-line header over the other hub tabs.
 */
export function IdentityCard({
  view,
  eyebrow,
  variant = "full",
  actions,
  headingId = "identity-name",
}: {
  view: IdentityFacts;
  eyebrow: string;
  variant?: "full" | "compact";
  /** Buttons for the stub: view the public page, share. */
  actions?: ReactNode;
  headingId?: string;
}) {
  const name = nameOf(view);
  const chips = (
    <>
      {view.xUrl ? <XBadge url={view.xUrl} handle={view.xHandle} /> : null}
      <HashChip value={view.pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(view.pubkey)} className="h-11 md:h-9" />
    </>
  );

  if (variant === "compact") {
    return (
      <section aria-labelledby={headingId} className="flex flex-wrap items-center gap-x-5 gap-y-4">
        <Avatar pubkey={view.pubkey} className="size-14 rounded-[16px] ring-1 ring-white/10 sm:size-16 sm:rounded-[18px]" />
        <div className="min-w-0 flex-1">
          <Label>{eyebrow}</Label>
          <h1 id={headingId} className="mt-1.5 font-display text-[clamp(1.9rem,3.4vw,2.6rem)] leading-[0.95] [overflow-wrap:anywhere]" style={{ fontVariationSettings: ax(84, 850) }}>
            {name}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {chips}
          <NetworkBadge className="h-9" />
        </div>
      </section>
    );
  }

  const earned = netOfFee(view.paidAmount);
  const nothing = isZero(earned);

  return (
    <section
      aria-labelledby={headingId}
      className="relative isolate overflow-hidden rounded-[32px] border border-white/[0.08] bg-[#0d0d0d] lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(280px,340px)]"
    >
      {/* The wallet's board again, huge and faint, bleeding off the card's corner. */}
      <Avatar pubkey={view.pubkey} className="pointer-events-none absolute -right-24 -top-28 -z-10 size-[26rem] rotate-12 rounded-[64px] opacity-[0.06] lg:right-[18rem]" />

      <div className="relative min-w-0 p-6 sm:p-9 lg:p-11">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Label>{eyebrow}</Label>
          <NetworkBadge />
        </div>
        <div className="mt-7 flex flex-col gap-6 sm:flex-row sm:items-center sm:gap-8">
          <Avatar pubkey={view.pubkey} animate className="size-24 rounded-[22px] ring-1 ring-white/10 sm:size-32 sm:rounded-[28px] lg:size-36" />
          <div className="min-w-0">
            <h1 id={headingId} className="font-display text-[clamp(2.6rem,5.4vw,5rem)] leading-[0.9] [overflow-wrap:anywhere]" style={{ fontVariationSettings: ax(78, 880) }}>
              <RiseWords text={name} />
            </h1>
            <div className="mt-4 flex flex-wrap items-center gap-2">{chips}</div>
          </div>
        </div>
        {view.bio ? <p className="mt-7 max-w-[60ch] whitespace-pre-line text-[16px] leading-relaxed text-white/70 [overflow-wrap:anywhere]">{view.bio}</p> : null}
        <dl className="mt-9 grid grid-cols-3 gap-4 border-t border-dashed border-white/15 pt-6 sm:gap-8">
          <Stat label="Approved posts" value={view.approvedCount} />
          <Stat label="Payouts" value={view.payoutCount} />
          <Stat label="Campaigns funded" value={view.fundedCount} />
        </dl>
      </div>

      {/* The stub: torn off along the dashed line, with a notch cut at each end of it. */}
      <div
        data-surface="yellow"
        className="relative flex flex-col border-t-2 border-dashed border-black/20 bg-accent p-6 text-accent-ink sm:p-9 lg:border-l-2 lg:border-t-0 lg:p-10"
      >
        <span aria-hidden="true" className="absolute -left-3.5 -top-3.5 size-7 rounded-full bg-canvas lg:-left-3.5 lg:-top-3.5" />
        <span aria-hidden="true" className="absolute -right-3.5 -top-3.5 size-7 rounded-full bg-canvas lg:-bottom-3.5 lg:-left-3.5 lg:right-auto lg:top-auto" />
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-black/60">Earned on Proofwork</p>
        {nothing ? (
          <>
            <p className="mt-4 font-display text-[2rem] leading-none" style={{ fontVariationSettings: ax(96, 600) }}>
              Nothing yet
            </p>
            <p className="mt-3 max-w-[26ch] text-[14px] leading-snug text-black/70">The first payout lands here, with the transaction that paid it.</p>
          </>
        ) : (
          <>
            <p className="mt-3 flex flex-wrap items-end gap-x-2 font-display leading-[0.82]" style={{ fontVariationSettings: ax(62, 900) }}>
              <span className="text-[clamp(3.6rem,7vw,5.5rem)]">
                +<CountUp value={amount(earned)} />
              </span>
              <span className="mb-[0.3em] text-[1.1rem]" style={{ fontVariationSettings: ax(100, 800) }}>
                USDC
              </span>
            </p>
            <p className="mt-3 text-[14px] leading-snug text-black/70">After the 0.3% escrow fee, straight to this wallet on {publicEnv.networkName}.</p>
          </>
        )}
        {actions ? <div className="mt-8 flex flex-wrap items-center gap-2 lg:mt-auto lg:pt-8">{actions}</div> : null}
      </div>
    </section>
  );
}

/** Black pill on the yellow stub, for its main action. */
export const stubPrimary =
  "inline-flex min-h-11 items-center gap-2 rounded-full bg-black px-5 text-[14px] font-semibold text-white transition-transform duration-150 ease-expo hover:scale-[1.03] active:scale-[0.97]";
/** Outlined pill on the yellow stub. */
export const stubSecondary =
  "inline-flex min-h-11 items-center gap-2 rounded-full border-2 border-black/80 px-5 text-[14px] font-semibold text-black transition-colors duration-200 hover:bg-black hover:text-accent";
