import Link from "next/link";
import type { ReactNode } from "react";
import { STAGE_LABEL, type Stage } from "@/components/contributor-state";
import { amount } from "@/components/site/amount";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { ax, Label } from "@/components/workspace/kit";
import { publicEnv } from "@/config/public-env";
import { netOfFee } from "@/escrow/amount";
import { formatDateShort, formatDay, formatUsdc, truncateMiddle } from "@/lib/format";
import type { RecentPayout } from "@/services/public-directory";
import type { ApprovedSubmission, FundedCampaign } from "@/services/profile";
import { SeenStamp } from "./seen-stamp";

/*
 * The activity under the identity card, shared by the profile hub and the
 * public page so both read as one site: approved posts as receipts, the
 * payout ledger in yellow, funded campaigns on paper.
 */

/** A section of the profile: a display-face title with its count on the same baseline, an optional link on its right, then its body. */
export function ProfileSection({ id, title, count, action, children, className, small = false }: { id: string; title: string; count?: number; action?: ReactNode; children: ReactNode; className?: string; /** For a side column, where the full size would wrap. */ small?: boolean }) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className={cx("min-w-0 scroll-mt-28", className)}>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h2 id={`${id}-title`} className={cx("flex items-baseline gap-3 font-display leading-[0.95]", small ? "text-[clamp(1.6rem,2.2vw,2rem)]" : "text-[clamp(1.9rem,3.2vw,2.6rem)]")} style={{ fontVariationSettings: ax(84, 860) }}>
          {title}
          {count !== undefined && count > 0 ? <span className="font-mono text-[13px] font-medium tracking-normal text-white/55">{count}</span> : null}
        </h2>
        {action}
      </div>
      <div className="mt-5">{children}</div>
    </section>
  );
}

/** "+4.985 USDC", what reached the wallet after the escrow fee, as every profile figure shows it. */
export function NetAmount({ gross, className }: { gross: string; className?: string }) {
  return (
    <span className={cx("inline-flex items-baseline gap-1.5", className)}>
      <span className="font-display text-[1.9rem] leading-none text-accent" style={{ fontVariationSettings: ax(70, 900) }}>
        +{amount(netOfFee(gross))}
      </span>
      <span className="text-[12.5px] text-white/55">USDC</span>
    </span>
  );
}

const STANDING: Record<Exclude<ApprovedSubmission["standing"], "paid">, string> = {
  waiting: "Payout not released yet",
  eligible: "Eligible for a prize",
  held: "On hold: nothing new can be paid now",
  "no-prize": "Passed review, no prize",
  unpaid: "The campaign closed without paying this post",
  settled: "Not paid: settled in a dispute",
  unrecorded: "Released or settled on the escrow, not recorded here",
};

/**
 * One approved post as a receipt: the PASS stamp, the campaign, when it was
 * submitted and a link to the post; under the tear line, what reached the
 * wallet with its transaction, or where it stands without one.
 */
export function ReceiptCard({ item, index = 0, className }: { item: ApprovedSubmission; index?: number; className?: string | undefined }) {
  const paid = item.payout;
  return (
    <li className={cx("flex min-w-0 flex-col overflow-hidden rounded-[24px] border border-white/[0.07] bg-[#0e0e0e]", className)}>
      <div className="flex-1 p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <Label className="pt-1">
            Submitted ·{" "}
            <time dateTime={item.submittedAt.toISOString()} title={formatDateShort(item.submittedAt)}>
              {formatDay(item.submittedAt)}
            </time>
          </Label>
          <SeenStamp index={index} className="-mr-1 shrink-0" />
        </div>
        <Link href={`/c/${item.campaignSlug}`} className="mt-3 block rounded-sm font-display text-[1.45rem] leading-[1.02] [overflow-wrap:anywhere] hover:underline" style={{ fontVariationSettings: ax(88, 780) }}>
          {item.campaignTitle}
        </Link>
        <a href={item.workUrl} target="_blank" rel="noreferrer" className="mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-sm text-[13.5px] font-semibold text-white/70 hover:text-white">
          View the post <span aria-hidden="true">↗</span>
        </a>
      </div>
      <div className="border-t border-dashed border-white/15 px-5 py-4 sm:px-6">
        {item.standing === "paid" && paid ? (
          <div className="flex flex-col items-start gap-2.5">
            <p className="flex items-baseline gap-2">
              <NetAmount gross={paid.amount} />
              <span className="whitespace-nowrap text-[12.5px] text-white/55">
                ·{" "}
                <time dateTime={paid.releasedAt.toISOString()} title={formatDateShort(paid.releasedAt)}>
                  {formatDay(paid.releasedAt)}
                </time>
              </span>
            </p>
            <HashChip value={paid.releaseTxHash} href={publicEnv.explorerTxUrl(paid.releaseTxHash)} />
          </div>
        ) : (
          <p className="flex min-h-8 items-center gap-2 text-[13px] text-white/55">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-white/40" />
            {STANDING[item.standing === "paid" ? "waiting" : item.standing]}
          </p>
        )}
      </div>
    </li>
  );
}

/**
 * Approved posts as receipts. In two columns an odd last card takes the whole
 * row, so no half row is left over.
 */
export function ReceiptGrid({ items, label, columns }: { items: ApprovedSubmission[]; label: string; columns: 2 | 3 }) {
  const odd = columns === 2 && items.length % 2 === 1;
  return (
    <ul aria-label={label} className={cx("grid grid-cols-1 gap-4 sm:grid-cols-2", columns === 3 && "lg:grid-cols-3")}>
      {items.map((s, i) => (
        <ReceiptCard key={s.workUrl} item={s} index={i} className={odd && i === items.length - 1 ? "sm:col-span-2" : undefined} />
      ))}
    </ul>
  );
}

/** Released payouts as the landing's ledger, in yellow: each amount, its campaign, its transaction and its day. */
export function PayoutLedger({ payouts }: { payouts: RecentPayout[] }) {
  return (
    <ul data-surface="yellow" aria-label="Payouts" className="overflow-hidden rounded-[24px] bg-accent px-5 text-black sm:px-6">
      {payouts.map((p) => (
        <li key={p.releaseTxHash} className="border-b border-black/15 last:border-b-0">
          <a href={publicEnv.explorerTxUrl(p.releaseTxHash)} target="_blank" rel="noreferrer" className="group flex min-h-14 items-center gap-3 py-2.5 sm:gap-4">
            <span className="w-[4.75rem] shrink-0 font-display text-[1.25rem] leading-none sm:w-24 sm:text-[1.5rem]" style={{ fontVariationSettings: ax(72, 900) }}>
              +{amount(netOfFee(p.amount))}
            </span>
            <span className="min-w-0 flex-1 leading-tight">
              <span className="block truncate text-[14px] font-semibold">{p.campaignTitle}</span>
              <span className="mt-0.5 block whitespace-nowrap font-mono text-[11.5px] text-black/65">
                <span className="underline decoration-black/25 underline-offset-4 group-hover:decoration-black">{truncateMiddle(p.releaseTxHash, 6, 4)}</span> ·{" "}
                <time dateTime={p.releasedAt.toISOString()}>{formatDay(p.releasedAt)}</time>
              </span>
            </span>
            <span aria-hidden="true" className="text-[15px]">
              ↗
            </span>
            <span className="sr-only">(transaction, opens Stellar Expert)</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function payoutsLine({ paid, unrecorded }: FundedCampaign, closed: boolean): string {
  const some = (n: number) => `${n} ${n === 1 ? "payout" : "payouts"}`;
  if (unrecorded > 0) return paid > 0 ? `${some(paid)} released, ${unrecorded} not recorded` : `${some(unrecorded)} not recorded`;
  return paid > 0 ? `${some(paid)} released` : closed ? "No payouts" : "No payouts yet";
}

/** A campaign the wallet funded, on paper: its budget, when it was funded, what has been paid from it and whether the rest went back. */
export function FundedCard({ c, now }: { c: FundedCampaign; now: Date }) {
  const closed = c.closedAt !== null || c.remainderTxHash !== null;
  const stage: Stage = closed ? "closed" : c.deadlineAt.getTime() <= now.getTime() ? "ended" : c.paused ? "paused" : "open";
  return (
    <li data-surface="paper" className="relative min-w-0 rounded-[24px] bg-paper p-5 text-paper-ink sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <p className="font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-black/55">
          Funded ·{" "}
          <time dateTime={c.fundedAt.toISOString()} title={formatDateShort(c.fundedAt)}>
            {formatDay(c.fundedAt)}
          </time>
        </p>
        <span className={cx("inline-flex h-6 items-center gap-1.5 rounded-full px-2.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em]", stage === "open" ? "bg-black text-accent" : "bg-black/[0.07] text-black/60")}>
          <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
          {STAGE_LABEL[stage]}
        </span>
      </div>
      <Link href={`/c/${c.slug}`} className="mt-3 block rounded-sm font-display text-[1.45rem] leading-[1.02] [overflow-wrap:anywhere] hover:underline" style={{ fontVariationSettings: ax(88, 800) }}>
        {c.title}
      </Link>
      <p className="mt-4 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-black/15 pt-3 text-[13px] text-black/65">
        <span>
          <span className="font-semibold text-black">{formatUsdc(c.budget)}</span> budget
        </span>
        <span>{payoutsLine(c, closed)}</span>
        {c.remainderTxHash ? (
          <a href={publicEnv.explorerTxUrl(c.remainderTxHash)} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center font-semibold text-black underline decoration-black/25 underline-offset-4 hover:decoration-black sm:min-h-0">
            Closed · remainder returned <span aria-hidden="true">&nbsp;↗</span>
          </a>
        ) : null}
      </p>
    </li>
  );
}

export function FundedGrid({ items, now, className }: { items: FundedCampaign[]; now: Date; className?: string | undefined }) {
  return (
    <ul aria-label="Campaigns funded" className={cx("grid grid-cols-1 gap-4", className)}>
      {items.map((c) => (
        <FundedCard key={c.slug} c={c} now={now} />
      ))}
    </ul>
  );
}

/** The one line a profile with nothing to show yet gets, and where to start. */
export function EmptyActivity({ text, cta = { href: "/explore", label: "Browse open bounties" } }: { text: ReactNode; cta?: { href: string; label: string } }) {
  return (
    <div className="flex flex-col items-start gap-4 rounded-[28px] border border-dashed border-white/15 px-6 py-7 sm:flex-row sm:items-center sm:justify-between sm:px-9">
      <p className="max-w-[60ch] text-[16px] leading-relaxed text-white/70">{text}</p>
      <Link href={cta.href} className="inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full bg-accent px-5 text-[14px] font-semibold text-accent-ink transition-transform duration-150 ease-expo hover:scale-[1.03]">
        {cta.label} <span aria-hidden="true">→</span>
      </Link>
    </div>
  );
}
