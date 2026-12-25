import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import type { Metadata } from "next";
import { Suspense, type ReactNode } from "react";
import { ArrowLeft, ArrowRight, ArrowUpRight } from "lucide-react";
import { canSubmitPost, STAGE_LABEL, stageOf, xNotice, type Stage } from "@/components/contributor-state";
import { SubmissionPanel } from "@/components/site/submission-panel";
import { EscrowCard } from "@/components/escrow-card";
import { amount } from "@/components/site/amount";
import { Payouts, ReviewQuestions, StickyTicket, SubmitBar, TicketClock } from "@/components/site/bounty";
import { noPayouts, notRecorded, settledElsewhere, shareDescription, somethingLeft, tally, type Tally } from "@/components/site/campaign-texts";
import { axes, FONT } from "@/components/site/type";
import { cx } from "@/components/ui/cx";
import { campaignPage } from "./campaign-page";
import { xConfig } from "@/config/env";
import { testnetFallback } from "@/config/network";
import { publicEnv } from "@/config/public-env";
import { db } from "@/db/client";
import { DISCLOSURE } from "@/domain/disclosure";
import { allEqual, ordinal, prizeSum } from "@/domain/prizes";
import { profilePath } from "@/domain/profile";
import { PASS_THRESHOLD } from "@/domain/rubric";
import { xOutcomeSchema } from "@/domain/x-connect";
import { netOfFee, toStroops } from "@/escrow/amount";
import { currentUser } from "@/lib/current-user";
import { formatDateShort, formatRelative, formatUsdc, shortKey, truncateMiddle } from "@/lib/format";
import { log } from "@/lib/logger";
import { cachedEscrowBalance, within } from "@/services/escrow-balance";
import { campaignPayouts, type CampaignFacts } from "@/services/public-directory";
import { blockState } from "@/services/moderation";
import { entryBar, mySubmission, payoutCount, type PublicCampaign } from "@/services/submission";
import { xAccountFor } from "@/services/x-account";

export const dynamic = "force-dynamic";

/** Longest the page waits on the live escrow balance before rendering without it. */
const BALANCE_TIMEOUT_MS = 4_000;

const WORDS = ["Zero", "One", "Two", "Three", "Four", "Five", "Six"];

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const found = await campaignPage((await params).slug);
  if (!found) return { title: "Campaign not found" };
  const { c } = found;
  const description = shareDescription(c, stageOf(c));
  return {
    title: c.title,
    description,
    // Reached by its link only, like it is left out of every list and of the sitemap.
    ...(c.listed ? {} : { robots: { index: false } }),
    // The site's name and handle are repeated because these replace the root's. No image: a named one would hide this route's own.
    openGraph: { title: c.title, description, type: "website", siteName: "Proofwork" },
    twitter: { card: "summary_large_image", site: "@proofworkapp", title: c.title, description },
  };
}

/** Contributor-facing campaign page: the task, how it is judged, the live escrow, submit and your own status, and what it has paid. */
export default async function ContributorCampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ x?: string | string[] }>;
}) {
  const { slug } = await params;
  const found = await campaignPage(slug);
  if (!found) {
    const elsewhere = testnetFallback(publicEnv.network, "c", slug);
    if (elsewhere) redirect(elsewhere);
    notFound();
  }
  const { c, facts } = found;

  const user = await currentUser();
  const mine = user ? await mySubmission(c.id, user.pubkey) : null;
  const block = user ? await blockState(user.pubkey, db) : null;
  // A winner campaign's pass without a place is not selected once every place is given.
  const placesLeft = mine && c.prizes ? c.prizes.length - (await payoutCount(c.id)) : null;
  const stage = stageOf(c);

  // The X step belongs to the submit flow only, and gates its form: the server accepts a post only from the connected account.
  const bar = user && canSubmitPost(stage, mine) ? await entryBar(c.id, user.pubkey) : null;
  const entering = canSubmitPost(stage, mine) && bar === null;
  // A blocked wallet reads in the panel what stops it, how a connect attempt ended included, and gets no button that leads to a form.
  const submitting = entering && block === null;
  const xConnected = entering && user ? (await xAccountFor(user.pubkey)) !== null : false;
  const xAvailable = xConfig() !== null;
  const xOutcome = xOutcomeSchema.safeParse((await searchParams).x);
  const notice = entering ? xNotice(xOutcome.success ? xOutcome.data : null, { signedIn: user !== null, connected: xConnected }) : null;

  const now = new Date();
  const payouts = await campaignPayouts(c.id);
  const money = moneyOf(c, stage, facts);
  // A winner campaign leads with its prize pool; a per-post one with its reward.
  const reward = amount(c.prizes ? prizeSum(c.prizes) : c.rewardAmount);
  // The fee example in the payouts list: the 1st prize on a winner campaign.
  const sample = c.prizes?.[0] ?? c.rewardAmount;
  // The next thing a contributor does here, for the phone's bottom bar.
  const next = !user ? "Connect a wallet to submit" : xAvailable && !xConnected ? "Connect X to submit" : "Submit your post";

  return (
    <div className="bg-canvas">
      <Hero c={c} stage={stage} facts={facts} money={money} reward={reward} submitting={submitting} mine={mine !== null} />

      <section data-surface="paper" className="bg-paper px-5 py-16 text-paper-ink sm:px-6 md:py-20">
        <div className="mx-auto grid max-w-6xl items-start gap-x-14 gap-y-12 lg:grid-cols-[minmax(0,1fr)_400px]">
          <div className="min-w-0 lg:col-start-1 lg:row-start-1">
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-black/60">The task</p>
            <p className="mt-5 max-w-2xl whitespace-pre-wrap text-[clamp(1.1rem,1.6vw,1.35rem)] leading-[1.6] [overflow-wrap:anywhere]">{c.brief}</p>
            {stage === "open" || stage === "unfunded" ? <p className="mt-6 max-w-2xl rounded-2xl bg-black/5 p-4 text-[15px] leading-relaxed text-black/75">{DISCLOSURE}</p> : null}
          </div>

          <aside
            id="submit"
            aria-label="Reward and your submission"
            data-bar-hide
            className="min-w-0 scroll-mt-24 lg:col-start-2 lg:row-span-3 lg:row-start-1 lg:self-stretch"
          >
            <StickyTicket>
              <Ticket
                c={c}
                stage={stage}
                money={money}
                result={
                  money.funded
                    ? tally(stage, { ...facts, winners: c.prizes !== null, total: money.total, returned: c.remainderTxHash !== null })
                    : null
                }
              >
                <SubmissionPanel
                  c={c}
                  stage={stage}
                  signedIn={user !== null}
                  pubkey={user?.pubkey ?? null}
                  mine={mine}
                  xConnected={xConnected}
                  xAvailable={xAvailable}
                  xNote={notice}
                  placesLeft={placesLeft}
                  inReview={facts.inReview}
                  blocked={block ? { reason: block.reason } : null}
                  bar={bar}
                  funderBlocked={facts.funderBlocked}
                  closing={facts.closing}
                  sealed={facts.sealed}
                />
              </Ticket>
            </StickyTicket>
          </aside>

          <div className="min-w-0 lg:col-start-1 lg:row-start-2">
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-black/60">How you&rsquo;re reviewed</p>
            <h2 className={`mt-3 text-[clamp(2.2rem,4.5vw,3.8rem)] leading-[0.92] ${FONT}`} style={{ fontVariationSettings: axes(85, 850) }}>
              Six questions.
              <br />
              {WORDS[PASS_THRESHOLD] ?? PASS_THRESHOLD} yeses pass.
            </h2>
            <Rules winners={c.prizes !== null} sealed={facts.sealed} />
            <ReviewQuestions />
          </div>

          <div className="min-w-0 lg:col-start-1 lg:row-start-3">
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-black/60">Where the money is</p>
            <h2 className={`mb-6 mt-3 text-[clamp(2.2rem,4.5vw,3.8rem)] leading-[0.92] ${FONT}`} style={{ fontVariationSettings: axes(85, 850) }}>
              In escrow, not with us.
            </h2>
            {c.escrowContractId ? (
              <Suspense fallback={<EscrowCard contractId={c.escrowContractId} balance={null} loading budget={c.budget} recorded={money.expected} closed={stage === "closed"} remainderTxHash={c.remainderTxHash} />}>
                <LiveEscrowCard slug={slug} contractId={c.escrowContractId} budget={c.budget} recorded={money.expected} closed={stage === "closed"} remainderTxHash={c.remainderTxHash} />
              </Suspense>
            ) : (
              <EscrowCard contractId={null} late={stage === "ended" || stage === "barred"} balance={null} budget={c.budget} recorded={null} closed={stage === "closed"} remainderTxHash={c.remainderTxHash} />
            )}
          </div>
        </div>
      </section>

      <Payouts
        none={noPayouts(stage, { ...facts, funded: c.funded, winners: c.prizes !== null, total: money.total })}
        fee={{ gross: amount(sample), net: amount(netOfFee(sample)) }}
        payouts={payouts.map((p) => ({
          shortId: p.shortId,
          amount: amount(p.amount),
          hash: truncateMiddle(p.releaseTxHash, 6, 6),
          href: publicEnv.explorerTxUrl(p.releaseTxHash),
          ago: formatRelative(p.releasedAt, now),
          verify: p.decisionId ? `/verify/${p.decisionId}` : null,
          removed: p.postRemovedAt === null ? null : p.postRemovedAt > p.releasedAt ? "after-payment" : "before-payment",
        }))}
      />

      {submitting ? <SubmitBar label={`${next} · ${c.prizes ? `${formatUsdc(prizeSum(c.prizes))} pool` : formatUsdc(c.rewardAmount)}`} /> : null}
    </div>
  );
}

/** What decides whether a post is paid, as it works today: no promise about when, because nothing sets a date. */
function Rules({ winners, sealed }: { winners: boolean; sealed: boolean }) {
  const rules = [
    sealed
      ? "The campaign's team and Proofwork each review every post, sealed until both are in, and Proofwork records the decision and its reason on Stellar. That decision is final: there is no re-review here."
      : "A person at Proofwork reviews every post. The decision and its reason are written to Stellar.",
    winners
      ? "A pass makes your post eligible for a prize. It is not a win yet."
      : "A pass makes your post eligible to be paid. The funder approves and signs each payment, and there is no fixed date for that.",
    winners ? "After the deadline the funder picks the winners among the passes. There is no fixed date for that." : null,
    sealed ? null : `If your post fails, you can ask for one re-review, until the funder ${winners ? "gives the places and closes" : "closes"} the campaign.`,
  ].filter((r) => r !== null);
  return (
    <ul className="mt-5 max-w-xl list-disc space-y-2 pl-5 text-black/70 marker:text-black/40">
      {rules.map((r) => (
        <li key={r}>{r}</li>
      ))}
    </ul>
  );
}

/* ───────────────────────────── the money, as this page may state it ───────────────────────────── */

interface Money {
  /** The budget reached the escrow. Before that there is a budget, never money "left". */
  funded: boolean;
  /** Not `funded`, and sent to the escrow all the same: nothing is recorded of it yet. */
  fundSent: boolean;
  closed: boolean;
  budget: string;
  /** Posts the budget pays for at this reward; on a winner campaign, its places. */
  total: number;
  paidCount: number;
  /** Rewards that can still be paid: not paid, and not settled in a dispute either. */
  open: number;
  /** USDC released so far, a decimal string. */
  paid: string;
  /** What the escrow still holds by the records (`leftOver`). */
  left: string;
  /** Payouts that are over on the escrow without a transaction recorded here (`notRecorded`): the records then do not know what it holds until the close is recorded. */
  missing: string | null;
  /** What the escrow should hold by Proofwork's records, to set beside the live read; null before funding and when they do not know. */
  expected: string | null;
}

/** The figures the funder's pages count with, from the same source (`campaignFacts`). */
function moneyOf(c: PublicCampaign, stage: Stage, facts: CampaignFacts): Money {
  const { paid, lost, paidAmount, left, fundSent } = facts;
  const per = toStroops(c.rewardAmount);
  const closed = c.funded && stage === "closed";
  const total = c.prizes ? c.prizes.length : per > 0n ? Number(toStroops(c.budget) / per) : 0;
  const missing = notRecorded(stage, { ...facts, winners: c.prizes !== null });
  return {
    funded: c.funded,
    fundSent,
    closed,
    budget: c.budget,
    total,
    paidCount: paid,
    open: Math.max(0, total - paid - lost),
    paid: paidAmount,
    left,
    missing,
    expected: !c.funded || (missing && !closed) ? null : closed && c.remainderTxHash ? "0" : left,
  };
}

/** What happened to the rest of a closed budget. */
function remainderLine(c: PublicCampaign, facts: CampaignFacts, missing: string | null): string {
  const rest = c.remainderTxHash ? "remainder returned to the funder" : somethingLeft(facts.left) ? "remainder return pending" : null;
  return [settledElsewhere(facts.elsewhere), missing, rest].filter((p) => p !== null).join(" · ") || "nothing left over";
}

/* ───────────────────────────── hero: title, the reward, the escrow drawn as slots ───────────────────────────── */

function Hero({
  c,
  stage,
  facts,
  money,
  reward,
  submitting,
  mine,
}: {
  c: PublicCampaign;
  stage: Stage;
  facts: CampaignFacts;
  money: Money;
  reward: string;
  /** The visitor can still enter: `canSubmitPost`, and nothing bars or blocks their wallet. */
  submitting: boolean;
  mine: boolean;
}) {
  const words = c.title.split(/\s+/);
  const open = stage === "open";
  const over = stage === "ended" || stage === "closed" || stage === "barred";
  const { submissions, passed, given } = facts;
  const { funded, closed, total, paidCount: paid } = money;
  const unit = c.prizes ? ["prize", "prizes"] : ["post", "posts"];
  const shown = Math.min(Math.max(total, 1), 60);
  const now = new Date();
  return (
    <section className="relative overflow-hidden bg-canvas px-5 pb-14 pt-32 text-white sm:px-6 md:pt-36">
      <div className="mx-auto max-w-6xl">
        <Link href="/explore" className="inline-flex min-h-11 items-center gap-1.5 rounded-full font-mono text-[11px] uppercase tracking-[0.18em] text-white/55 transition-colors hover:text-white">
          <ArrowLeft className="size-3.5" aria-hidden="true" /> All bounties
        </Link>
        <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-white/60">
          <span
            className={cx(
              "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-[11px] font-semibold uppercase tracking-wider",
              open ? "border-white/35 text-white" : "border-transparent bg-white/10 text-white/70",
            )}
          >
            <span aria-hidden="true" className={cx("size-1.5 rounded-full bg-current", open && "animate-ping")} />
            {STAGE_LABEL[stage]}
          </span>
          <Funder facts={facts} />
          <span>
            {submissions} {submissions === 1 ? "submission" : "submissions"}
          </span>
          {passed > 0 || (over && submissions > 0) ? <span>{passed} passed</span> : null}
          {over && c.prizes && submissions > 0 ? (
            <span>
              {given} {given === 1 ? "prize" : "prizes"} given
            </span>
          ) : null}
          {paid > 0 ? <span className="text-accent">{paid} paid</span> : null}
          <span>{open ? `closes ${formatRelative(c.deadlineAt, now)}` : stage === "closed" ? `closed ${formatDateShort(c.closedAt ?? c.deadlineAt)}` : `deadline ${formatDateShort(c.deadlineAt)}`}</span>
          <span className="hidden sm:inline">Reviewed by a person</span>
        </div>
        <h1 className={`mt-6 max-w-5xl text-[clamp(2.6rem,7.2vw,6.8rem)] leading-[0.9] [overflow-wrap:anywhere] ${FONT}`} style={{ fontVariationSettings: axes(84, 850) }}>
          {words.map((w, i) => (
            <span key={i} className="mr-[0.22em] inline-block overflow-y-clip -mt-[0.12em] pt-[0.12em] pb-[0.06em] align-top">
              <span className="inline-block animate-rise" style={{ animationDelay: `${80 + i * 55}ms` }}>
                {w}
              </span>
              {/* The gap is a margin; this space is what a screen reader or a search engine reads between words. */}
              {" "}
            </span>
          ))}
        </h1>

        <div className="mt-12 grid items-end gap-8 md:grid-cols-[1fr_auto] md:gap-10">
          {/* On a phone the reward always sits above its words, so a short one ("2") stays as big as a long one. */}
          <div className="flex flex-col gap-y-3 sm:flex-row sm:flex-wrap sm:items-end sm:gap-x-5">
            {/* Yellow is money in escrow: an unfunded bounty's reward is a promise, set in white. */}
            <p className={cx(`text-[clamp(6.5rem,19vw,15rem)] leading-[0.78] ${FONT}`, funded ? "text-accent" : "text-white")} style={{ fontVariationSettings: axes(62, 900) }}>
              {reward}
            </p>
            <div className="pb-3">
              <p className="text-xl font-semibold">USDC{publicEnv.isMainnet ? "" : <span className="ml-2 font-mono text-[11px] uppercase tracking-[0.14em] text-white/55">testnet</span>}</p>
              <p className="text-sm text-white/60">{c.prizes ? `prize pool · ${c.prizes.length} ${c.prizes.length === 1 ? "winner" : "winners"}` : "per paid post"}</p>
              <p className="mt-2 max-w-[16rem] text-xs leading-relaxed text-white/55">
                {c.prizes
                  ? "Passes are eligible; after the deadline the funder picks the winners and gives each a place. The escrow takes its 0.3% protocol fee from each prize. "
                  : `The escrow takes its 0.3% protocol fee from each payout, so ${reward} arrives as ${amount(netOfFee(c.rewardAmount))}. `}
                {publicEnv.isMainnet ? "Paid in USDC on Stellar mainnet." : "Testnet USDC, not real money."}
              </p>
            </div>
          </div>
          <div data-bar-hide className="flex flex-wrap gap-3 pb-3">
            {submitting ? (
              <a href="#submit" className="group inline-flex items-center gap-2 rounded-full bg-accent px-7 py-4 font-semibold text-black transition-transform hover:scale-[1.03]">
                Submit your post <ArrowRight className="size-4 transition-transform group-hover:translate-x-1" aria-hidden="true" />
              </a>
            ) : mine ? (
              <a href="#submit" className="group inline-flex items-center gap-2 rounded-full bg-white px-7 py-4 font-semibold text-black transition-transform hover:scale-[1.03]">
                Your submission <ArrowRight className="size-4 transition-transform group-hover:translate-x-1" aria-hidden="true" />
              </a>
            ) : null}
            {c.escrowContractId ? (
              <a
                href={publicEnv.explorerContractUrl(c.escrowContractId)}
                target="_blank"
                rel="noreferrer"
                title={c.escrowContractId}
                className="inline-flex items-center gap-2 rounded-full border border-white/20 px-6 py-4 text-sm font-semibold transition-colors hover:bg-white hover:text-black"
              >
                Escrow <span className="font-mono">{truncateMiddle(c.escrowContractId, 6, 6)}</span> <ArrowUpRight className="size-4" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        </div>

        {c.prizes ? <PrizeList prizes={c.prizes} /> : null}

        <div className="mt-12">
          <div className="grid gap-1 sm:gap-1.5" style={{ gridTemplateColumns: `repeat(${Math.min(shown, 30)}, minmax(0, 1fr))` }} aria-hidden="true">
            {Array.from({ length: shown }, (_, i) => {
              const done = i < paid;
              return (
                <span
                  key={i}
                  className={cx(
                    "h-8 animate-pop rounded-[5px] sm:h-10 md:h-14 md:rounded-md",
                    done ? "bg-accent" : !funded ? "border border-dashed border-white/20" : closed ? "bg-white/[0.04]" : "border border-white/15",
                  )}
                  style={{ animationDelay: `${500 + i * 22}ms` }}
                />
              );
            })}
          </div>
          <p className="mt-3 flex flex-wrap justify-between gap-2 font-mono text-[11px] uppercase tracking-[0.16em] text-white/55">
            {!funded ? (
              <>
                <span>
                  {total} {total === 1 ? unit[0] : unit[1]} {over ? "budgeted" : "once funded"}
                  {total > shown ? ` (first ${shown} shown)` : ""}
                </span>
                <span>
                  {amount(money.budget)} USDC budget · {money.fundSent ? "sent to escrow, not recorded yet" : over ? "never put in escrow" : "not in escrow yet"}
                </span>
              </>
            ) : closed ? (
              <>
                <span>
                  <span className="text-accent">{paid} paid</span> of {total} · closed{total > shown ? ` (first ${shown} shown)` : ""}
                </span>
                <span>
                  {amount(money.paid)} of {amount(money.budget)} USDC paid out · {remainderLine(c, facts, money.missing)}
                </span>
              </>
            ) : (
              <>
                <span>
                  <span className="text-accent">{paid} paid</span> · {open ? `${money.open} still payable` : "no new posts"}
                  {total > shown ? ` (first ${shown} shown)` : ""}
                </span>
                <span>{money.missing ?? `${amount(money.left)} of ${amount(money.budget)} USDC ${open ? "left" : "still"} in escrow`}</span>
              </>
            )}
          </p>
        </div>
      </div>
    </section>
  );
}

/**
 * Who funds it. The name is what the team wrote in its access request, so the
 * wallet stands beside it: that one is the escrow's own funder and can be checked.
 */
function Funder({ facts }: { facts: CampaignFacts }) {
  const { team, funder, funderPage } = facts;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2">
      {team ? (
        <span>
          by <span className="font-semibold text-white">{team}</span>
        </span>
      ) : (
        "by"
      )}
      <a
        href={publicEnv.explorerAccountUrl(funder)}
        target="_blank"
        rel="noreferrer"
        title={funder}
        aria-label={`Funder's wallet ${shortKey(funder)} on Stellar Expert`}
        className="rounded-sm font-mono text-[13px] underline decoration-white/25 underline-offset-4 hover:text-white"
      >
        {shortKey(funder)} ↗
      </a>
      {funderPage ? (
        <Link href={profilePath(funder)} className="rounded-sm underline decoration-white/25 underline-offset-4 hover:text-white">
          funder&rsquo;s page
        </Link>
      ) : null}
    </span>
  );
}

/** A winner campaign's prizes by place, public before anyone posts. Equal prizes read as one "N × X" line. */
function PrizeList({ prizes }: { prizes: readonly string[] }) {
  const pill = "inline-flex items-baseline gap-2 rounded-full border border-white/15 px-4 py-2 text-sm";
  const label = "font-mono text-[11px] uppercase tracking-[0.12em] text-white/55";
  const first = prizes[0];
  return (
    <div className="mt-10">
      <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-white/55">Prizes by place</p>
      {prizes.length > 1 && first !== undefined && allEqual(prizes) ? (
        <p className="mt-3 flex">
          <span className={pill}>
            <span className={label}>{`${prizes.length} places`}</span>
            <span className="font-semibold">{`${prizes.length} × ${amount(first)} USDC`}</span>
          </span>
        </p>
      ) : (
        <ol className="mt-3 flex flex-wrap gap-2">
          {prizes.map((p, i) => (
            <li key={i} className={pill}>
              <span className={label}>{ordinal(i + 1)}</span>
              <span className="font-semibold">{amount(p)} USDC</span>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-3 text-xs text-white/55">The funder may give fewer places; prizes not given go back to the funder.</p>
    </div>
  );
}

/* ───────────────────────────── the ticket: the clock, your steps, the budget ───────────────────────────── */

/** What the date on the ticket is, by stage. */
const TICKET_DATE: Record<Stage, string> = {
  open: "Closes in",
  ended: "Ended",
  paused: "Not taking posts · deadline",
  unfunded: "Opens when funded · closes",
  barred: "Never funded · deadline",
  closed: "Closed",
};

function Ticket({ c, stage, money, result, children }: { c: PublicCampaign; stage: Stage; money: Money; result: Tally | null; children: ReactNode }) {
  const open = stage === "open";
  return (
    <div data-surface="dark" className="rounded-[28px] bg-black p-6 text-white shadow-[0_24px_48px_-28px_rgba(0,0,0,0.45)] sm:p-7 sm:shadow-[0_40px_100px_-40px_rgba(0,0,0,0.6)]">
      <p className="mb-3 font-mono text-[11px] uppercase tracking-[0.18em] text-white/55">
        {TICKET_DATE[stage]}
      </p>
      {open ? (
        <TicketClock deadline={c.deadlineAt.toISOString()} label={formatDateShort(c.deadlineAt)} />
      ) : (
        <p className={`text-[2.2rem] leading-none ${FONT}`} style={{ fontVariationSettings: axes(80, 800) }}>
          {formatDateShort(stage === "closed" ? (c.closedAt ?? c.deadlineAt) : c.deadlineAt)}
        </p>
      )}

      {result ? (
        <div className="mt-7 border-t border-white/10 pt-6">
          <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-white/55">{result.title}</p>
          <p className={`mt-3 text-[clamp(3.5rem,6vw,4.5rem)] leading-[0.8] ${FONT}`} style={{ fontVariationSettings: axes(62, 900) }}>
            <span className={result.count > 0 ? "text-accent" : undefined}>{result.count}</span>
            <span className="text-white/45"> / {result.of}</span>
          </p>
          <p className="mt-2 text-sm text-white/60">{result.unit}</p>
        </div>
      ) : null}

      <div className="mt-6 border-t border-white/10 pt-5">{children}</div>

      <dl className="mt-6 grid grid-cols-2 gap-4 border-t border-white/10 pt-4 text-sm">
        <div>
          <dt className="font-mono text-[10px] uppercase tracking-wider text-white/55">Budget</dt>
          <dd className="mt-1 font-semibold">{amount(money.budget)} USDC</dd>
        </div>
        {!money.funded ? (
          <div>
            <dt className="font-mono text-[10px] uppercase tracking-wider text-white/55">{stage === "unfunded" ? "In escrow" : "Funded"}</dt>
            <dd className="mt-1 font-semibold text-white/70">{money.fundSent ? "Not recorded yet" : stage === "unfunded" ? "Not yet" : "Never"}</dd>
          </div>
        ) : result ? (
          <>
            <div>
              <dt className="font-mono text-[10px] uppercase tracking-wider text-white/55">Paid out</dt>
              <dd className="mt-1 font-semibold">{amount(money.paid)} USDC</dd>
            </div>
            <div className="col-span-2">
              <dt className="font-mono text-[10px] uppercase tracking-wider text-white/55">{result.restLabel}</dt>
              <dd className="mt-1 font-semibold">{result.rest}</dd>
            </div>
          </>
        ) : (
          <div>
            <dt className="font-mono text-[10px] uppercase tracking-wider text-white/55">Left</dt>
            <dd className="mt-1 font-semibold">{money.missing ?? `${amount(money.left)} USDC`}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

/**
 * Streams in after the page: the balance read from the ledger in this minute
 * (`cachedEscrowBalance`), capped so it can't hang.
 */
async function LiveEscrowCard({
  slug,
  contractId,
  ...rest
}: {
  slug: string;
  contractId: string;
  budget: string;
  recorded: string | null;
  closed: boolean;
  remainderTxHash: string | null;
}) {
  let balance: string | null = null;
  try {
    balance = await within(cachedEscrowBalance(contractId, rest.recorded), BALANCE_TIMEOUT_MS);
  } catch (e) {
    log.warn("escrow balance read failed", { slug, err: e instanceof Error ? e.message : String(e) });
  }
  return <EscrowCard contractId={contractId} balance={balance} {...rest} />;
}
