import type { ReactNode } from "react";
import { HashChip } from "@/components/ui/hash-chip";
import { publicEnv } from "@/config/public-env";
import type { Campaign, EscrowOp } from "@/db/schema";
import { leftOver, type CampaignStage, type SubmissionCounts } from "@/domain/campaign-status";
import { toStroops } from "@/escrow/amount";
import { formatUsdc } from "@/lib/format";
import { plural } from "./campaign-phase";
import { ax, Label } from "./kit";
import { confirmedTx } from "./lifecycle";

/**
 * Closed and settled campaigns, in the yellow of money that moved: what went
 * in, what was paid, what a settled dispute sent to somebody else and what
 * came back, each with its transaction. A campaign settled without a return
 * left nothing in its escrow: nothing is awaited then.
 */
export function MoneyStory({
  campaign: c,
  stage,
  counts,
  ops,
  releases,
}: {
  campaign: Campaign;
  stage: CampaignStage;
  counts: SubmissionCounts;
  ops: readonly EscrowOp[];
  /** The transactions that paid a contributor, as far as they are known. */
  releases: readonly string[];
}) {
  const fundTx = confirmedTx(ops, "fund");
  const settled = stage === "settled";
  const left = leftOver(c, counts);
  const elsewhere = toStroops(counts.escrow.elsewhere) > 0n;
  return (
    <section aria-label="Money" data-surface="yellow" className="rounded-[30px] bg-accent p-6 text-accent-ink md:p-9">
      <Label className="text-black/60">Money</Label>
      <p className="mt-2 font-display text-[clamp(2.6rem,6vw,4.75rem)] leading-[0.86]" style={{ fontVariationSettings: ax(110, 900) }}>
        {settled ? "Settled." : "Closed."}
      </p>
      <dl className="mt-8 border-t-2 border-black">
        <MoneyRow label="Funded" amount={c.fundedAt ? formatUsdc(c.budget) : "Never"}>
          {fundTx ? <TxLink hash={fundTx} /> : <span className="text-black/65">{c.fundedAt ? "No fund tx recorded" : "The money in the escrow was not this campaign's budget."}</span>}
        </MoneyRow>
        <MoneyRow label="Paid" amount={`${formatUsdc(counts.paidAmount)} in ${plural(counts.paid, "payout", "payouts")}`}>
          {releases.length === 0 ? <span className="text-black/65">None</span> : releases.map((hash) => <TxLink key={hash} hash={hash} />)}
        </MoneyRow>
        {elsewhere ? (
          <MoneyRow label="Settled" amount={`${formatUsdc(counts.escrow.elsewhere)} not to the contributor`}>
            <span className="w-full text-black/65">A prize was in dispute and the dispute resolver settled it.</span>
            {ops.flatMap((o) => (o.kind === "resolve" && o.status === "confirmed" && o.txHash && o.payload["elsewhere"] ? [<TxLink key={o.id} hash={o.txHash} />] : []))}
          </MoneyRow>
        ) : null}
        <MoneyRow label="Returned" amount={c.remainderTxHash ? "Remainder to the funder" : settled ? "Nothing left to return" : "Awaiting the resolver"}>
          {c.remainderTxHash ? (
            <TxLink hash={c.remainderTxHash} />
          ) : settled ? (
            <span className="text-black/65">
              {toStroops(left) > 0n
                ? `${formatUsdc(left)} stays in the escrow: less than one cent, so nobody signs a return for it.`
                : `The payouts${elsewhere ? " and the settled dispute" : ""} used the whole budget.`}
            </span>
          ) : (
            <span data-surface="dark" className="rounded-full bg-black/90 [&>span]:border-0 [&>span]:bg-transparent [&>span]:text-white">
              <HashChip value={c.disputeResolverPubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(c.disputeResolverPubkey)} />
            </span>
          )}
        </MoneyRow>
      </dl>
    </section>
  );
}

/** A transaction on yellow: a black chip, as in the public payouts list. Marked as a dark surface, so its focus ring is yellow against the black chip (globals.css). */
function TxLink({ hash }: { hash: string }) {
  return (
    <span data-surface="dark" className="inline-flex rounded-full bg-[#000] [&>span]:border-0 [&>span]:bg-transparent [&>span]:text-white [&>span:hover]:text-accent">
      <HashChip value={hash} href={publicEnv.explorerTxUrl(hash)} />
    </span>
  );
}

function MoneyRow({ label, amount, children }: { label: string; amount: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3 border-b border-black/20 py-5 sm:grid-cols-[140px_minmax(0,1fr)]">
      <dt className="font-mono text-[11px] font-semibold uppercase tracking-[0.16em] text-black/60 sm:pt-2">{label}</dt>
      <dd className="min-w-0 space-y-3">
        <p className="font-display text-[clamp(1.6rem,3vw,2.25rem)] leading-none" style={{ fontVariationSettings: ax(80, 850) }}>
          {amount}
        </p>
        <div className="flex flex-wrap gap-2">{children}</div>
      </dd>
    </div>
  );
}
