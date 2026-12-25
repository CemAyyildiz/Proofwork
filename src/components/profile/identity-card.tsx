import type { ReactNode } from "react";
import { amount } from "@/components/site/amount";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { NetworkBadge } from "@/components/ui/network-badge";
import { ax, isZero, Label, RiseWords } from "@/components/workspace/kit";
import { CountUp } from "@/components/workspace/motion-bits";
import { publicEnv } from "@/config/public-env";
import { netOfFee } from "@/escrow/amount";
import { formatDateShort, formatDay, shortKey, truncateMiddle } from "@/lib/format";
import type { ProfileHeader, ProfileView } from "@/services/profile";
import { Avatar } from "./avatar";

export type IdentityFacts = Pick<ProfileView, "pubkey" | "displayName" | "bio" | "xUrl" | "approvedCount" | "payoutCount" | "fundedCount" | "paidAmount" | "payouts">;

/** The name a card leads with: the saved display name, or the short address until there is one. */
export function nameOf(p: Pick<ProfileHeader, "pubkey" | "displayName">): string {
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
 * The connected X account, as "X connected" with a check. No handle: a
 * submitted link keeps whatever handle was typed into it, so it proves
 * nothing. The link names the account by its numeric ID, which X always
 * resolves, even after a handle change.
 */
export function XBadge({ url }: { url: string }) {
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
      X connected
      <svg viewBox="0 0 24 24" className="size-3.5 text-accent" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M5 12.5l4.5 4.5L19 7.5" />
      </svg>
      <span className="sr-only">(X account connected to this wallet, opens X)</span>
    </a>
  );
}

/** The X account and the address, in one row. */
function Chips({ view }: { view: Pick<ProfileHeader, "pubkey" | "xUrl"> }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {view.xUrl ? <XBadge url={view.xUrl} /> : null}
      <HashChip value={view.pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(view.pubkey)} className="h-11 md:h-9" />
    </div>
  );
}

/**
 * The hub's one-line header, the same over every tab so the tabs never move:
 * the avatar, the name and the X account and address. The network is not
 * repeated here: the workspace chrome already names it.
 */
export function IdentityHeader({ view, eyebrow, headingId = "identity-name" }: { view: ProfileHeader; eyebrow: string; headingId?: string }) {
  return (
    <section aria-labelledby={headingId} className="flex flex-wrap items-center gap-x-5 gap-y-4">
      <div className="flex min-w-0 flex-1 basis-[18rem] items-center gap-4 sm:gap-5">
        <Avatar pubkey={view.pubkey} className="size-12 rounded-[14px] ring-1 ring-white/10 sm:size-16 sm:rounded-[18px]" />
        <div className="min-w-0">
          <Label>{eyebrow}</Label>
          <h1 id={headingId} className="mt-1.5 pb-[0.06em] font-display text-[clamp(1.7rem,3.4vw,2.6rem)] leading-[0.95] [overflow-wrap:anywhere]" style={{ fontVariationSettings: ax(84, 850) }}>
            {nameOf(view)}
          </h1>
        </div>
      </div>
      <Chips view={view} />
    </section>
  );
}

const STATS = [
  { key: "approvedCount", short: "Approved", long: "Approved posts", hint: "Approved posts in listed campaigns, still on X" },
  { key: "payoutCount", short: "Payouts", long: "Payouts", hint: "Payouts released on Stellar, including for posts later removed from X" },
  { key: "fundedCount", short: "Funded", long: "Campaigns funded", hint: "Listed campaigns this wallet funded" },
] as const;

/** The counts that are not zero; none at all when every one is. */
function Stats({ view }: { view: IdentityFacts }) {
  const shown = STATS.filter((s) => view[s.key] > 0);
  if (shown.length === 0) return null;
  return (
    <dl className="flex flex-wrap gap-x-10 gap-y-5 sm:gap-x-14">
      {shown.map((s) => (
        <div key={s.key} title={s.hint} className="flex min-w-0 flex-col-reverse justify-end">
          <dt className="mt-2 font-mono text-[10.5px] font-medium uppercase tracking-[0.16em] text-white/55">
            <span className="sm:hidden">{s.short}</span>
            <span className="hidden sm:inline">{s.long}</span>
          </dt>
          <dd className="font-display text-[clamp(2.4rem,4.4vw,3.5rem)] leading-[0.85] tabular-nums text-white" style={{ fontVariationSettings: ax(64, 900) }}>
            {view[s.key].toLocaleString("en-US")}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** The newest payouts as lines of the stub's receipt: what arrived, the transaction, the day. */
function MiniLedger({ payouts }: { payouts: IdentityFacts["payouts"] }) {
  return (
    <ul aria-label="Latest payouts" className="border-t-2 border-dashed border-black/25">
      {payouts.map((p) => (
        <li key={p.releaseTxHash} className="border-b border-black/15 last:border-b-0">
          <a href={publicEnv.explorerTxUrl(p.releaseTxHash)} target="_blank" rel="noreferrer" className="group flex min-h-11 items-center gap-3 py-1.5 text-[13px]">
            <span className="w-20 shrink-0 font-display text-[1.15rem] leading-none" style={{ fontVariationSettings: ax(72, 900) }}>
              +{amount(netOfFee(p.amount))}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-black/70 underline decoration-black/25 underline-offset-4 group-hover:decoration-black">
              {truncateMiddle(p.releaseTxHash, 6, 4)}
              <span className="sr-only"> (transaction, opens Stellar Expert)</span>
            </span>
            <time dateTime={p.releasedAt.toISOString()} title={formatDateShort(p.releasedAt)} className="shrink-0 font-mono text-[11.5px] text-black/60">
              {formatDay(p.releasedAt)}
            </time>
          </a>
        </li>
      ))}
    </ul>
  );
}

/** How many payouts the stub lists under its total. */
const STUB_PAYOUTS = 3;

/**
 * The identity card, the same on the hub's Overview and the public page.
 * With `identity` it leads with the wallet's avatar, name, X account and
 * address (the public page); without, it starts at the bio (the hub, whose
 * header above the tabs already shows them). At its foot the counts that
 * are not zero and the page's actions. A wallet that was paid gets the yellow
 * stub: the USDC earned and its latest payouts, a receipt in itself; one that
 * was not gets no stub at all. A card that would hold nothing but its actions
 * is just the actions.
 */
export function IdentityCard({
  view,
  eyebrow,
  identity = true,
  actions,
  headingId = "identity-name",
}: {
  view: IdentityFacts;
  eyebrow?: string;
  identity?: boolean;
  /** Buttons (view the public page, share), at the foot of the card beside the counts. */
  actions?: (style: ActionStyle) => ReactNode;
  headingId?: string;
}) {
  const earned = netOfFee(view.paidAmount);
  const paid = !isZero(earned);
  const counted = STATS.some((s) => view[s.key] > 0);
  const actionRow = actions ? <div className="flex flex-wrap items-center gap-2">{actions(ON_DARK)}</div> : null;

  if (!identity && !view.bio && !counted && !paid) return actionRow;

  return (
    <section
      aria-labelledby={identity ? headingId : undefined}
      aria-label={identity ? undefined : "Your profile card"}
      className={cx("overflow-hidden rounded-[32px] border border-white/[0.08] bg-[#0d0d0d]", paid && "lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(280px,340px)]")}
    >
      {/* Beside a stub, the counts and actions sit at the foot, level with the stub's last line. */}
      <div className={cx("min-w-0 space-y-7 p-5 sm:p-9 lg:p-11", paid && "lg:flex lg:flex-col lg:justify-between lg:space-y-0 lg:gap-7")}>
        <div className="space-y-7">
          {identity ? (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                {eyebrow ? <Label>{eyebrow}</Label> : <span />}
                {/* From sm up the site's top bar names the network. */}
                <NetworkBadge className="sm:hidden" />
              </div>
              <div className="mt-6 flex items-center gap-4 sm:gap-8">
                <Avatar pubkey={view.pubkey} animate className="size-16 rounded-[18px] ring-1 ring-white/10 sm:size-28 sm:rounded-[26px] lg:size-32" />
                <h1 id={headingId} className="min-w-0 pb-[0.06em] font-display text-[clamp(2.1rem,5.4vw,4.6rem)] leading-[0.92] [overflow-wrap:anywhere]" style={{ fontVariationSettings: ax(78, 880) }}>
                  <RiseWords text={nameOf(view)} />
                </h1>
              </div>
              <div className="mt-5 sm:pl-[calc(7rem+2rem)] lg:pl-[calc(8rem+2rem)]">
                <Chips view={view} />
              </div>
            </div>
          ) : null}
          {view.bio ? (
            <p className="max-w-[60ch] whitespace-pre-line text-[16px] leading-relaxed text-white/70 [overflow-wrap:anywhere]">{view.bio}</p>
          ) : identity ? null : (
            // The account's own card without a bio: name what the figures below are, so the panel does not open blank.
            <Label>Your activity on Proofwork</Label>
          )}
        </div>
        {counted || actions ? (
          <div className={cx("flex flex-wrap items-end justify-between gap-x-10 gap-y-6", counted && (identity || view.bio) && "border-t border-dashed border-white/15 pt-6")}>
            <Stats view={view} />
            {actionRow}
          </div>
        ) : null}
      </div>

      {paid ? (
        // From lg up the total sits at the top and the payout lines at the foot, level with the counts beside them.
        <div data-surface="yellow" className="flex flex-col justify-between gap-6 border-t-2 border-dashed border-black/20 bg-accent p-5 text-accent-ink sm:p-9 lg:border-l-2 lg:border-t-0 lg:p-10">
          <div>
            <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-black/60">Earned on Proofwork</p>
            <p className="mt-3 flex flex-wrap items-end gap-x-2 font-display leading-[0.82]" style={{ fontVariationSettings: ax(62, 900) }}>
              <span className="text-[clamp(3.2rem,6vw,4.8rem)]">
                +<CountUp value={amount(earned)} keepPainted />
              </span>
              <span className="mb-[0.3em] text-[1.1rem]" style={{ fontVariationSettings: ax(100, 800) }}>
                USDC
              </span>
            </p>
            <p className="mt-3 text-[13.5px] leading-snug text-black/70">After the 0.3% escrow fee, straight to this wallet on {publicEnv.networkName}.</p>
          </div>
          {view.payouts.length > 0 ? <MiniLedger payouts={view.payouts.slice(0, STUB_PAYOUTS)} /> : null}
        </div>
      ) : null}
    </section>
  );
}

export interface ActionStyle {
  primary: string;
  secondary: string;
}

/** Yellow and outlined pills on the dark card. */
const ON_DARK: ActionStyle = {
  primary:
    "inline-flex min-h-11 items-center gap-2 rounded-full bg-accent px-4 text-[13.5px] font-semibold text-accent-ink sm:px-5 sm:text-[14px] transition-transform duration-150 ease-expo hover:scale-[1.03] active:scale-[0.97]",
  secondary:
    "inline-flex min-h-11 items-center gap-2 rounded-full border border-white/25 px-4 text-[13.5px] sm:px-5 sm:text-[14px] font-semibold text-white transition-colors duration-200 hover:border-white hover:bg-white hover:text-black",
};
