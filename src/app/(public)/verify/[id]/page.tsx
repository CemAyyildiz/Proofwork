import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { HashCheck } from "@/components/hash-check";
import { Stamp } from "@/components/site/stamp";
import { axes, FONT } from "@/components/site/type";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { testnetFallback } from "@/config/network";
import { shareMeta } from "@/lib/share-meta";
import { publicEnv } from "@/config/public-env";
import { SIGNALS } from "@/domain/rubric";
import { differsFromRecord } from "@/domain/decision-record";
import { formatDateShort, formatDay } from "@/lib/format";
import { rubricVersionOf, storedLedgerValue } from "@/ledger/canonical";
import { ledgerAccounts } from "@/services/ledger-account";
import { decisionFor } from "./decision";

export const dynamic = "force-dynamic";

/** Names the decision, so a shared link says what was decided. An unknown id gets the general words: the page itself answers that one. */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const row = await decisionFor((await params).id);
  const checkable = `checkable against its hash on ${publicEnv.networkName}.`;
  if (!row) {
    const description = `A review decision on Proofwork, ${checkable}`;
    return { title: "Decision record", description, ...shareMeta("Decision record", description) };
  }
  const { d, c, other } = row;
  const title = `${d.outcome} · ${c.title}`;
  const later = other && !d.appealOf ? (other.outcome === d.outcome ? " A re-review confirmed it." : ` A re-review changed it to ${other.outcome}.`) : "";
  const description = `${d.appealOf ? "Re-review" : "Review"} decision of ${formatDay(d.decidedAt)} ${d.decidedAt.getUTCFullYear()} on a post for ${c.title}, ${checkable}${later}`;
  return { title, description, ...shareMeta(title, description) };
}

/** A dashed rule across the receipt, like the tear lines on a till slip. */
function Tear() {
  return <hr aria-hidden="true" className="my-6 border-0 border-t-2 border-dashed border-black/20" />;
}

/**
 * Public verification page. Everything needed to check the decision without
 * trusting this server: the canonical JSON, its hash, the transaction that
 * carries that hash as memo, the account that sends it, and a check that runs
 * in the browser and reads Stellar itself. What the hash does not cover (the
 * note, the post link) and what differs from the record is said beside it.
 */
export default async function VerifyPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const row = await decisionFor(id);
  if (!row) {
    const elsewhere = testnetFallback(publicEnv.network, "verify", id);
    if (elsewhere) redirect(elsewhere);
    notFound();
  }
  const { d, s, c, other } = row;
  const signals = d.signals as Record<string, boolean>;
  const passed = SIGNALS.filter((sg) => signals[sg.id] === true).length;
  const pass = d.outcome === "PASS";
  const rubric = rubricVersionOf(d.canonicalJson);
  const accounts = ledgerAccounts();
  const differs = differsFromRecord(d.canonicalJson, {
    submission: s.shortId,
    campaign: c.slug,
    reviewer: d.reviewerPubkey,
    outcome: d.outcome,
    reason: d.reasonCode,
    signals,
    appealOf: d.appealOf ? (other?.decisionHash ?? null) : null,
    decidedAt: d.decidedAt,
  });
  const words = ["Don’t", "take", "our", "word."];

  return (
    <div className="bg-canvas px-5 pb-24 pt-32 text-white sm:px-6 md:pt-36">
      <div className="mx-auto max-w-6xl">
        <p className="animate-reveal font-mono text-[11px] uppercase tracking-[0.2em] text-white/55">Public decision record · no account needed</p>
        <h1 className={`mt-5 max-w-5xl text-[clamp(3rem,8vw,7rem)] leading-[0.86] ${FONT}`} style={{ fontVariationSettings: axes(78, 900) }}>
          {words.map((w, i) => (
            <span key={w} className="mr-[0.22em] inline-block overflow-y-clip -mt-[0.12em] pt-[0.12em] pb-[0.06em] align-top">
              <span className="inline-block animate-rise" style={{ animationDelay: `${80 + i * 60}ms` }}>
                {w}
              </span>
              {/* The gap is a margin; this space is what a screen reader or a search engine reads between words. */}
              {" "}
            </span>
          ))}
          <span className="inline-block overflow-y-clip -mt-[0.12em] pt-[0.12em] pb-[0.06em] align-top">
            <span className="inline-block animate-rise text-accent" style={{ animationDelay: "360ms" }}>
              Check it.
            </span>
          </span>
        </h1>
        <p className="mt-6 max-w-2xl animate-reveal text-[17px] leading-relaxed text-white/60 [animation-delay:400ms]">
          {d.txHash
            ? `This decision was written to ${publicEnv.networkName} when it was made. Your browser hashes the record below, then reads the transaction from Stellar and compares the two.`
            : "This decision is recorded but not yet committed to Stellar. Your browser can still check the record against its hash."}
        </p>
        {differs.length > 0 ? (
          <p role="alert" className="mt-6 max-w-2xl rounded-[22px] border border-fail-line bg-fail-soft px-5 py-4 text-[15px] leading-relaxed text-white">
            This page differs from the hashed record in: {differs.join(", ")}. The record on the right is what was hashed: trust it, not the receipt.
          </p>
        ) : null}

        <div className="mt-14 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          {/* The receipt */}
          <article
            aria-label="Decision"
            data-surface="paper"
            className="relative min-w-0 animate-reveal rounded-t-[28px] bg-paper px-6 pb-12 pt-7 text-paper-ink [animation-delay:200ms] [mask-image:radial-gradient(circle_at_10px_100%,transparent_9px,#000_9.5px)] [mask-position:-10px_0] [mask-size:20px_100%] [mask-repeat:repeat-x] sm:px-8"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 font-mono text-[11px] uppercase tracking-[0.18em] text-black/60">
              <span>Decision record · {s.shortId}</span>
              <span className="flex flex-wrap gap-2">
                {d.txHash ? (
                  <span className="rounded-full bg-black px-2.5 py-1 text-white">● Sent to Stellar</span>
                ) : (
                  <span className="rounded-full border border-black/25 px-2.5 py-1">Not on Stellar yet</span>
                )}
                {d.appealOf ? <span className="rounded-full border border-black/25 px-2.5 py-1">Re-review</span> : null}
              </span>
            </div>

            {other ? (
              <p className="mt-5 rounded-2xl bg-black/[0.06] px-4 py-3 text-[14.5px] font-semibold">
                {d.appealOf
                  ? `This is the re-review of an earlier decision, ${other.outcome}. `
                  : other.outcome === d.outcome
                    ? `A re-review confirmed this ${d.outcome}. `
                    : `A re-review changed this to ${other.outcome}. `}
                <Link href={`/verify/${encodeURIComponent(other.id)}`} className="rounded-sm underline decoration-black/30 underline-offset-4 hover:decoration-black">
                  {d.appealOf ? "Open the first decision" : "Open the re-review"}
                </Link>
              </p>
            ) : null}

            <div className="mt-6 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm text-black/60">Campaign</p>
                <p className={`mt-1 text-[clamp(1.5rem,2.6vw,2rem)] leading-[1] [overflow-wrap:anywhere] ${FONT}`} style={{ fontVariationSettings: axes(88, 800) }}>
                  {c.title}
                </p>
              </div>
            </div>

            <div className="mt-6 flex flex-wrap items-end justify-between gap-4">
              <div>
                <p className={`text-[6rem] leading-[0.8] ${FONT}`} style={{ fontVariationSettings: axes(62, 900) }}>
                  {passed}
                  <span className="text-black/45">/{SIGNALS.length}</span>
                </p>
                <p className="mt-2 font-mono text-[12px] font-medium uppercase tracking-[0.12em] text-black/60">
                  {d.reasonCode} · {rubric ? `Rubric ${rubric}` : "Rubric unknown"}
                </p>
              </div>
              <Stamp outcome={pass ? "PASS" : "FAIL"} delay={1100} className="mb-3 mr-2" />
              <span className="sr-only">Outcome: {d.outcome}</span>
            </div>

            <Tear />

            <ul aria-label="Signals" className="grid">
              {SIGNALS.map((sg, i) => {
                const ok = signals[sg.id] === true;
                return (
                  <li
                    key={sg.id}
                    style={{ animationDelay: `${450 + i * 90}ms` }}
                    className="flex animate-reveal items-center gap-4 border-b border-black/10 py-3 last:border-0"
                  >
                    <span aria-hidden="true" className={`w-7 shrink-0 text-xl font-bold leading-none text-black/45 ${FONT}`} style={{ fontVariationSettings: axes(70, 900) }}>
                      {String(i + 1).padStart(2, "0")}
                    </span>
                    <span className={cx("flex-1 text-[15.5px] font-semibold", !ok && "text-black/60")}>{sg.label}</span>
                    <span
                      className={cx(
                        "rounded-full px-3 py-1 font-mono text-[11px] font-semibold tracking-[0.08em]",
                        ok ? "bg-black text-white" : "bg-fail text-black",
                      )}
                    >
                      {ok ? "YES" : "NO"}
                      <span className="sr-only">{ok ? " (pass)" : " (fail)"}</span>
                    </span>
                  </li>
                );
              })}
            </ul>

            {d.note ? (
              <>
                <Tear />
                <figure>
                  <figcaption className="font-mono text-[11px] uppercase tracking-[0.18em] text-black/60">Reviewer&rsquo;s note · kept by Proofwork, not part of the hashed record</figcaption>
                  <blockquote className={`mt-3 whitespace-pre-line text-[clamp(1.2rem,2vw,1.5rem)] leading-snug [overflow-wrap:anywhere] ${FONT}`} style={{ fontVariationSettings: axes(95, 600) }}>
                    &ldquo;{d.note}&rdquo;
                  </blockquote>
                </figure>
              </>
            ) : null}

            <Tear />

            <dl className="grid grid-cols-2 gap-x-4 gap-y-5 sm:gap-x-6">
              <Kv label="Submission">
                <span className="font-mono">{s.shortId}</span>
              </Kv>
              <Kv label="Decided">
                <span className="whitespace-nowrap font-mono text-[13px] sm:text-[14px]">{formatDateShort(d.decidedAt)}</span>
              </Kv>
              <Kv label="Reviewer">
                <HashChip value={d.reviewerPubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(d.reviewerPubkey)} className="whitespace-nowrap" />
              </Kv>
              <Kv label="The post">
                {/* X policy: a post deleted on X leaves our pages, so no link to it is rendered. */}
                {s.postRemovedAt ? (
                  <span className="font-semibold">Post removed from X</span>
                ) : (
                  <a href={s.workUrl} target="_blank" rel="noreferrer" className="rounded-sm font-semibold underline decoration-black/30 underline-offset-4 hover:decoration-black">
                    View the post on X ↗
                  </a>
                )}
                <span className="mt-1 block text-xs font-normal text-black/60">Link kept by Proofwork, not part of the hashed record</span>
              </Kv>
            </dl>

            <Tear />

            <h2 className="font-mono text-[11px] uppercase tracking-[0.18em] text-black/60">What the transaction should hold</h2>
            <dl className="mt-3 grid">
              <OnChainRow label="Ledger key">
                <HashChip value={d.ledgerKey} head={12} tail={6} />
              </OnChainRow>
              <OnChainRow label="Ledger value">
                {/* What ledgerValue() in src/ledger/canonical.ts wrote as the manage_data value; its prefix is the record version. */}
                <HashChip value={storedLedgerValue(d)} head={48} tail={0} className="max-w-full whitespace-nowrap" />
              </OnChainRow>
              <OnChainRow label="Memo hash">
                <HashChip value={d.decisionHash} />
              </OnChainRow>
              <OnChainRow label="Transaction">
                {d.txHash ? <HashChip value={d.txHash} href={publicEnv.explorerTxUrl(d.txHash)} /> : <span className="text-[13px] font-semibold text-fail">Not committed to Stellar yet.</span>}
              </OnChainRow>
            </dl>
            <p className="mt-4 text-[13px] leading-relaxed text-black/60">
              Sent by Proofwork&rsquo;s ledger account{accounts.length > 1 ? "s, the one in use first" : ""}:
              {accounts.map((a) => (
                <a
                  key={a}
                  href={publicEnv.explorerAccountUrl(a)}
                  target="_blank"
                  rel="noreferrer"
                  className="mt-1 block break-all rounded-sm font-mono text-[12.5px] text-black underline decoration-black/30 underline-offset-4 hover:decoration-black"
                >
                  {a}
                </a>
              ))}
              A transaction from any other account is not a Proofwork decision.
            </p>
          </article>

          {/* The proof */}
          <section aria-labelledby="proof-title" className="min-w-0 animate-reveal rounded-[28px] border border-white/10 bg-[#111] p-6 [animation-delay:320ms] sm:p-8 lg:sticky lg:top-24">
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-white/60">Runs on your device</p>
            <h2 id="proof-title" className={`mt-2 text-[clamp(1.9rem,3vw,2.6rem)] leading-[0.95] ${FONT}`} style={{ fontVariationSettings: axes(85, 850) }}>
              Proof, checked in your browser.
            </h2>
            <HashCheck canonicalJson={d.canonicalJson} expectedHash={d.decisionHash} txHash={d.txHash} accounts={accounts} />
            <p className="mt-6 border-t border-white/10 pt-5 text-sm text-white/60">
              From{" "}
              <Link href={`/c/${c.slug}`} className="rounded-sm font-semibold text-white underline decoration-white/30 underline-offset-4 hover:decoration-white">
                {c.title}
              </Link>
              .
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}

function Kv({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-black/60">{label}</dt>
      <dd className="mt-1.5 text-[14px] font-medium">{children}</dd>
    </div>
  );
}

function OnChainRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-black/10 py-3 last:border-0">
      <dt className="text-[13px] text-black/60">{label}</dt>
      {/* Still scrolls on a narrow screen, but never draws scrollbars: with "always show scrollbars" each chip got a pair of them. */}
      <dd className="min-w-0 max-w-full overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">{children}</dd>
    </div>
  );
}
