import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense, type ReactNode } from "react";
import { CopyLink } from "@/components/copy-link";
import { EscrowActions } from "@/components/escrow-actions";
import { EscrowBalance, EscrowBalanceLoading } from "@/components/escrow-balance";
import { FundingReadinessPanel, type LimitItem } from "@/components/funding-readiness";
import { SignedOut } from "@/components/signed-out";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { BlockedFunder } from "@/components/workspace/blocked-wallet";
import { boardRows } from "@/components/workspace/board-rows";
import { budgetLine, dateLine, describeStep, foundersStep, linkHint, plural, reReviewLine, StagePill, stepOwner, unpaidLine } from "@/components/workspace/campaign-phase";
import { slotParts } from "@/components/workspace/campaign-list";
import { ClosePanel } from "@/components/workspace/close-panel";
import { LimitMeter } from "@/components/workspace/limit-meter";
import { ax, figure, figureAxes, figureSize, freeSlots, isZero, Label, Pieces, RiseWords, SlotLegend, SlotMeter } from "@/components/workspace/kit";
import { ActivityLog, Lifecycle, lifecycleNodes } from "@/components/workspace/lifecycle";
import { MoneyStory } from "@/components/workspace/money-story";
import { CountUp } from "@/components/workspace/motion-bits";
import { BOARD_HEADING_ID, BoardSelection, SelectForStep, SubmissionsBoard, type PayLock, type WinnerBoard } from "@/components/workspace/submissions-board";
import { approvable } from "@/components/workspace/winner-picks";
import { funderLimits, pinnedDisputeResolver, publicFundingSources, sealedDualReviewEnabled } from "@/config/env";
import { publicEnv } from "@/config/public-env";
import { db } from "@/db/client";
import type { Campaign, EscrowOp, Payout } from "@/db/schema";
import { coversBudget, ESCROW_DUST_STROOPS, fromStroops, toStroops } from "@/escrow/amount";
import { campaignStage, closeBlockers, deadlinePassed, leftOver, NO_SUBMISSIONS, nextStep, payoutState, tooLateToFund, withUnrecorded, type NextStep, type SubmissionCounts } from "@/domain/campaign-status";
import { describePrizes, prizeSum } from "@/domain/prizes";
import { currentUser } from "@/lib/current-user";
import { formatDateShort, formatUsdc } from "@/lib/format";
import { log } from "@/lib/logger";
import { openableCampaigns } from "@/services/access";
import { fundingReadiness, fundMayLand, fundSubmitted, getCampaignBySlug, horizonFunderAccountReader, limitRefusal, submissionCountsFor } from "@/services/campaign";
import { closeShown, ledgerBalance, settledOutside, within, type SettledOutside } from "@/services/escrow-balance";
import { listOps, lookedUp } from "@/services/escrow-ops";
import { blockedAmong, blockState } from "@/services/moderation";
import { submissionsForFunder } from "@/services/payout";
import { sharedFundingCounts } from "@/services/review";
import { lapsedSealedSubmissions } from "@/services/submission-counts";
import { otherWalletsOfX } from "@/services/x-account";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Campaign" };

/** The page waits this long for Horizon before it shows the wallet as not checked. */
const READINESS_TIMEOUT_MS = 4_000;

export default async function CampaignPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const c = await getCampaignBySlug(slug);
  const user = await currentUser(c?.id ?? null);
  // A sign-in lasts a day, a campaign weeks: ask for the wallet before saying anything about the slug.
  if (!user) return <SignedOut />;
  if (!c || (await openableCampaigns([c], user, db)).length === 0) notFound();
  const now = new Date();
  const ops = await listOps(c.id);
  const subs = await submissionsForFunder(c.id);
  // The escrow controls' own stage names, not those of `campaignStage`.
  const escrowStage = c.closedAt ? "closed" : c.fundedAt ? "funded" : c.escrowContractId ? "deployed" : "draft";
  // All that is asked of the escrow is asked at once: while its node is slow, the page waits one time for it.
  const strayRead = escrowStage === "deployed" ? strayMoney(c) : null;
  const settledRead = c.closedAt === null ? settledPayouts(c, subs.flatMap((r) => r.payout ?? []), ops) : null;
  // The same counts as the lists and /admin, so no page names another stage or next step for this campaign. Only this
  // one also looks at the escrow for a close that some wallets send as soon as it is signed, with no word of it here.
  const countsWith = async (closing: string[]) => (await submissionCountsFor([c.id], db, closing)).get(c.id) ?? NO_SUBMISSIONS;
  const noted = await countsWith([]);
  const recorded = noted.escrow.sent === null && (await closeShown(c, db)) ? await countsWith([c.id]) : noted;
  // A close that was sent and is not recorded here: nothing but looking it up is offered.
  const closing = recorded.escrow.sent === "close";
  const over = c.closedAt !== null || closing;
  const lapsed = await lapsedSealedSubmissions(c.founderSealedReview ? [c.id] : [], db, now);
  const [xWallets, blocked, funderBlock, settled] = await Promise.all([
    otherWalletsOfX(subs.map((r) => r.submission)),
    blockedAmong(subs.map((r) => r.submission.contributorPubkey), db),
    blockState(c.funderPubkey, db),
    over ? null : settledRead,
  ]);
  const isOver = (p: Payout) => over || settled?.payouts.includes(p) === true;
  const rows = boardRows(subs, {
    createdAt: c.createdAt,
    now,
    shared: sharedFundingCounts(subs.map((r) => r.submission).filter((s) => s.withdrawnAt === null), publicFundingSources()),
    xWallets,
    blocked,
    funderBlocked: funderBlock !== null,
    lapsed,
    over: isOver,
  });
  const fundSent = escrowStage === "deployed" && (await fundSubmitted(c.id));
  const mayLand = fundSent && (await fundMayLand(c.id));
  // A fund recorded as failed is one to look up while it can still land. Once the escrow holds the budget, so is any fund
  // the wallet was given: some wallets send what they sign, and this one then reads as short of the budget it has paid.
  // A budget that none of them can have brought came from elsewhere, and no fund is built any more.
  const stray = await strayRead;
  const full = stray !== null && coversBudget(stray, c.budget);
  const lookUp = recorded.escrow.sent === null && (mayLand || (full && ops.some((op) => op.kind === "fund" && !lookedUp(op))));
  const counts: SubmissionCounts = {
    ...(settled ? withUnrecorded(recorded, settled.payouts.map((p) => p.status), settled.balance) : recorded),
    ...(lookUp ? { escrow: { ...recorded.escrow, sent: "fund" as const } } : full && recorded.escrow.sent === null ? { filled: stray } : {}),
    ...(user.roles.has("funder") ? {} : { revoked: true as const }),
    resolver: pinnedDisputeResolver(),
  };
  const winners: WinnerBoard | null = c.prizes ? { prizes: c.prizes, picking: deadlinePassed(c, now), deadline: formatDateShort(c.deadlineAt) } : null;
  const stage = campaignStage(c, counts, now);
  const step = nextStep(stage, c, counts, now);
  const notOffered = whyNotOffered(step, c);

  // The next step's transaction already went out and may have landed: only its button looks it up, so that stays on whatever the deadline, the limits or the wallet say.
  const sent = step.sent === true;
  // Deploy and fund are offered while one of them is the next step.
  const walletStep = isWalletStep(step.kind) ? step.kind : null;
  // What the step would be if nothing had been sent. The wallet matters only where that is a new transaction: after the deadline, say, one that was sent is looked up and no other follows.
  const otherwise = nextStep(stage, c, { ...counts, escrow: { ...counts.escrow, sent: null } }, now).kind;
  const readiness = isWalletStep(otherwise) ? await fundingReadiness(user.pubkey, c.budget, otherwise, horizonFunderAccountReader(READINESS_TIMEOUT_MS)) : null;
  // A campaign that does not fit under the funder's limits is refused at deploy and at fund; say so here, before the click. One whose step was sent is only looked up.
  const refusal = walletStep !== null && !sent ? await limitRefusal(user.pubkey, c, funderLimits()) : null;
  const limits = refusal ? limitItems(refusal.message, capsOf(refusal.details), c.budget, walletStep === "fund" ? "fund" : "deploy") : [];
  const overLimit = refusal !== null;
  // A fund that failed and can no longer land does not hold the campaign open; the escrow is read before it is given up.
  // Money in there goes back only through a close, so that replaces abandoning.
  const canGiveUp = escrowStage === "deployed" && !mayLand;
  const canAbandon = canGiveUp && stray === null && !closing;
  const open = stage === "open" || stage === "reviewing_and_paying" || stage === "ready_to_close";
  const canClose = open || (canGiveUp && stray !== null) || closing;
  const blockers = closeBlockers(stage, c, counts, now);

  const meter = slotParts(c, counts, now);
  const toPay = counts.payable;
  // A founder-sealed campaign's rewards are approved and released only by its release signer (the payouts route's rule); anyone else sees them read-only.
  const payLock: PayLock | null =
    c.founderSealedReview && (c.releaseSignerPubkey === null || c.releaseSignerPubkey !== user.pubkey)
      ? { founder: c.releaseSignerPubkey, sealedHref: sealedDualReviewEnabled() ? "/review/sealed" : null }
      : null;
  const escrowShape = { budget: c.budget, reward: c.rewardAmount };
  // Passes to approve, all needing a new milestone, and an escrow the approve guard says has no room for one: Approve is blocked (the board's own rule).
  const passes = rows.filter(approvable);
  // A winner campaign's prizes fit its budget by construction, so its passes never meet this.
  const noRoom = winners === null && passes.length > 0 && passes.every((r) => r.payoutStatus === null) && freeSlots(rows, escrowShape) === 0;
  // What stands between the funder and the deploy or fund button below, for the Next step panel.
  const stepOff = overLimit || (readiness !== null && readiness.status !== "ready" && !sent);
  const escrowFixes =
    walletStep === null
      ? null
      : {
          count: limits.length + (readiness?.status === "not-ready" && !sent ? readiness.missing.length : 0),
          blocked: stepOff,
        };
  // Which transactions below have a button on this page that takes them up again.
  const releasable = new Set(payLock ? [] : subs.flatMap((r) => (r.payout?.status === "approved" && !isOver(r.payout) ? [r.payout.milestoneIndex] : [])));
  const pressable = ({ kind, payload }: EscrowOp): boolean => {
    if (kind === "deploy" || kind === "fund") return walletStep === kind && !stepOff;
    if (kind === "dispute") return canClose && blockers.length === 0;
    return kind === "release" && releasable.has(Number(payload["milestoneIndex"]));
  };

  return (
    <div className="space-y-10">
      <Link href="/campaigns" className="inline-flex min-h-9 items-center gap-1.5 font-mono text-[11px] uppercase tracking-[0.18em] text-white/60 transition-colors hover:text-text">
        <span aria-hidden="true">←</span>&nbsp;Campaigns
      </Link>

      <header>
        <StagePill stage={stage} />
        <h1
          className="mt-5 max-w-[1000px] font-display text-[clamp(2.6rem,6vw,5.25rem)] leading-[0.9] [overflow-wrap:anywhere]"
          style={{ fontVariationSettings: ax(84, 850) }}
        >
          <RiseWords text={c.title} />
        </h1>
        <div className="mt-5 flex flex-wrap items-center gap-x-6 gap-y-3">
          <p className="font-mono text-[12px] text-white/60">
            <Pieces text={dateLine(c, stage, now)} />
          </p>
          <p className="flex flex-wrap items-center gap-2 text-[13px] text-white/55">
            <span>Signed in with</span>
            <HashChip value={user.pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(user.pubkey)} />
          </p>
        </div>
      </header>

      {funderBlock && c.closedAt === null && c.funderPubkey === user.pubkey ? <BlockedFunder reason={funderBlock.reason} /> : null}

      <MoneyHero campaign={c} counts={counts} meter={meter} toPay={toPay} now={now}>
        {c.escrowContractId ? (
          <div className="flex flex-wrap items-center gap-2">
            {c.fundedAt ? <HashChip value={c.escrowContractId} href={publicEnv.explorerContractUrl(c.escrowContractId)} /> : null}
            <Suspense fallback={<EscrowBalanceLoading />}>
              <EscrowBalance slug={c.slug} contractId={c.escrowContractId} />
            </Suspense>
          </div>
        ) : null}
      </MoneyHero>

      {/* The Next step panel can filter and tick the board below it, so both share one selection. */}
      <BoardSelection rows={rows} closed={over} escrow={escrowShape} payLock={payLock} winners={winners}>
      <NextStepStrip campaign={c} step={step} viewer={user.pubkey} payLock={payLock} escrowFixes={escrowFixes} noRoom={noRoom} />

      <Lifecycle nodes={lifecycleNodes(c, stage, step, ops, now)} />

      <div className="grid grid-cols-[minmax(0,1fr)] gap-10 min-[1360px]:grid-cols-[minmax(0,1fr)_340px]">
        <div className="min-w-0 space-y-12">
          {/* Once funded, the contract and its balance sit with the money above and nothing here is left to do. */}
          {c.fundedAt ? null : (
          <Section title="Escrow" headingId="escrow-heading">
            <div className="space-y-5 rounded-[28px] border border-white/[0.07] bg-[#0d0d0d] p-5 md:p-7">
              {c.escrowContractId ? (
                <p className="flex flex-wrap items-center gap-2 text-sm text-white/60">
                  <span>Contract</span>
                  <HashChip value={c.escrowContractId} href={publicEnv.explorerContractUrl(c.escrowContractId)} />
                </p>
              ) : (
                <p className="text-sm text-white/60">Not deployed yet.</p>
              )}
              {notOffered ? (
                <p className="max-w-[640px] text-sm text-white/65">
                  {notOffered}, so deploy and fund are not offered{canAbandon ? "; you can abandon it instead" : ""}.
                </p>
              ) : null}
              {counts.escrow.closedOnChain && stage !== "abandoned" ? (
                <p className="flex max-w-[640px] flex-wrap items-center gap-2 text-sm text-white/65">
                  {c.remainderTxHash ? (
                    <>
                      What this escrow held went back to your wallet.
                      <HashChip value={c.remainderTxHash} href={publicEnv.explorerTxUrl(c.remainderTxHash)} />
                    </>
                  ) : (
                    "The dispute resolver returns what this escrow holds to your wallet."
                  )}
                </p>
              ) : null}
              {/* One checklist: the limits the draft breaks, then what the wallet lacks. */}
              {walletStep && readiness ? (
                <FundingReadinessPanel
                  address={user.pubkey}
                  step={walletStep}
                  readiness={readiness}
                  sent={sent}
                  limits={limits}
                />
              ) : overLimit ? (
                <section aria-label="Limits" className="max-w-[680px] space-y-4 rounded-[22px] bg-white/[0.03] p-4 sm:p-5">
                  {limits.map((it) => (
                    <div key={it.key}>{it.body}</div>
                  ))}
                </section>
              ) : null}
              {(escrowStage === "draft" || escrowStage === "deployed") && (walletStep || canAbandon) ? (
                <EscrowActions
                  campaignId={c.id}
                  funderPubkey={c.funderPubkey}
                  stage={escrowStage}
                  offerStep={walletStep !== null}
                  blocked={stepOff}
                  canAbandon={canAbandon}
                  fundSent={fundSent}
                />
              ) : null}
            </div>
          </Section>
          )}

          {c.fundedAt ? (
            <Section
              title="Submissions and payouts"
              headingId={BOARD_HEADING_ID}
              aside={
                rows.some((r) => r.decisionId) ? (
                  <a
                    className="inline-flex min-h-9 items-center rounded-full border border-white/15 px-4 text-[13px] font-semibold text-white/75 transition-colors hover:border-white/40 hover:text-text"
                    href={`/api/campaigns/${encodeURIComponent(c.id)}/review-log?from=${encodeURIComponent(c.slug)}`}
                  >
                    Download review log
                  </a>
                ) : null
              }
            >
              <SubmissionsBoard campaignId={c.id} funderPubkey={c.funderPubkey} rows={rows} counts={counts} closed={over} ended={deadlinePassed(c, now)} escrow={escrowShape} payLock={payLock} winners={winners} />
            </Section>
          ) : null}

          {/* A funded campaign must always be closable: the panel renders without submissions too. So must an unfunded one with money in its escrow. */}
          {canClose ? (
            <div id="close" className="scroll-mt-24 xl:scroll-mt-10">
            <ClosePanel
              campaignId={c.id}
              funderPubkey={c.funderPubkey}
              blockers={blockers}
              unpaid={unpaidLine(counts, c.prizes, noRoom)}
              reReviews={c.founderSealedReview ? null : reReviewLine(subs.filter((r) => !blocked.has(r.submission.contributorPubkey)), now)}
              ended={deadlinePassed(c, now)}
              sent={closing}
              {...(stray === null ? {} : { unfunded: unfundedText(stray, c.budget, walletStep !== null) })}
            />
            </div>
          ) : null}

          {stage === "closed_awaiting_return" || stage === "settled" ? <MoneyStory campaign={c} stage={stage} counts={counts} ops={ops} releases={rows.flatMap((r) => r.releaseTxHash ?? [])} /> : null}

          <Section title="On-chain activity">
            <ActivityLog ops={ops} closed={c.closedAt !== null} pressable={pressable} />
          </Section>
        </div>

        <aside aria-label="Campaign record" className="min-w-0 space-y-5 min-[1360px]:sticky min-[1360px]:top-10 min-[1360px]:self-start">
          <div className="rounded-[28px] border border-white/[0.07] bg-[#0d0d0d] p-6">
            <Label>Details</Label>
            <dl className="mt-4 space-y-3.5 text-sm">
              {c.prizes ? (
                <Fact label="Prizes">{describePrizes(c.prizes, formatUsdc)}</Fact>
              ) : (
                <Fact label="Reward">{formatUsdc(c.rewardAmount)} per pass</Fact>
              )}
              <Fact label="Budget">{formatUsdc(c.budget)}</Fact>
              <Fact label="Created">{formatDateShort(c.createdAt)}</Fact>
              <Fact label="Deadline">{formatDateShort(c.deadlineAt)}</Fact>
              {c.closedAt ? <Fact label="Closed">{formatDateShort(c.closedAt)}</Fact> : null}
              <Fact label="Funder">
                <HashChip value={c.funderPubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(c.funderPubkey)} />
              </Fact>
              <Fact label="Dispute resolver">
                <HashChip value={c.disputeResolverPubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(c.disputeResolverPubkey)} />
              </Fact>
            </dl>
          </div>

          <div className="rounded-[28px] border border-white/[0.07] bg-[#0d0d0d] p-6">
            <Label>Contributor link</Label>
            <div className="mt-3">
              <CopyLink path={`/c/${c.slug}`} />
            </div>
            <p className="mt-2.5 text-[12.5px] leading-relaxed text-white/60">{linkHint(stage, { expired: deadlinePassed(c, now), paused: counts.paused, barred: counts.escrow.sent !== "fund" && (otherwise === "barred" || otherwise === "revoked"), closing })}</p>
          </div>

          <div data-surface="paper" className="rounded-[28px] bg-paper p-6 text-paper-ink">
            <Label className="text-black/60">Brief</Label>
            <p className="mt-3 whitespace-pre-wrap text-[15px] leading-relaxed [overflow-wrap:anywhere]">{c.brief}</p>
          </div>
        </aside>
      </div>
      </BoardSelection>
    </div>
  );
}

const isWalletStep = (kind: NextStep["kind"]): kind is "deploy" | "fund" => kind === "deploy" || kind === "fund";

/** Why an unfunded campaign cannot go live, as the start of a sentence. Null while deploy or fund is its next step, and for a block, which has a panel of its own. */
function whyNotOffered(step: NextStep, c: Campaign): string | null {
  if (step.kind === "expired") return `Deadline passed ${formatDateShort(c.deadlineAt)}. This campaign can take no submissions`;
  if (step.kind === "barred") return "This campaign can no longer go live";
  if (step.kind === "revoked") return "This wallet no longer has funder access";
  return null;
}

/** What the escrow of a campaign that was never funded holds, when it is a cent or more; null also when it cannot be read. */
async function strayMoney(c: Campaign): Promise<string | null> {
  if (!c.escrowContractId) return null;
  try {
    const held = toStroops(await within(ledgerBalance(c.escrowContractId), READINESS_TIMEOUT_MS));
    return held >= ESCROW_DUST_STROOPS ? fromStroops(held) : null;
  } catch (e) {
    log.warn("escrow of an unfunded campaign not readable", { slug: c.slug, err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** `settledOutside`, read only while the records have a payout open: the close does not wait for one that is over. Null also when the escrow cannot be read. */
async function settledPayouts(c: Campaign, payouts: readonly Payout[], ops: readonly EscrowOp[]): Promise<SettledOutside | null> {
  const open = payouts.filter((p) => payoutState(p.status, true) === "unrecorded");
  if (!c.escrowContractId || open.length === 0) return null;
  try {
    return await within(settledOutside(c.escrowContractId, open, ops), READINESS_TIMEOUT_MS);
  } catch (e) {
    log.warn("payouts not compared with the escrow", { slug: c.slug, err: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

/** Why an unfunded campaign can be closed, and what to do instead. `held` from the budget up may be a fund whose reply was lost. */
function unfundedText(held: string, budget: string, canFund: boolean): string {
  const close = "close it: the dispute resolver then returns the money to your wallet, less the escrow's 0.3% fee";
  const holds = `This escrow holds ${formatUsdc(held)}`;
  if (!canFund) return `${holds} although the campaign was never funded. To get the money back, ${close}.`;
  if (coversBudget(held, budget)) {
    return `${holds} and no fund of this campaign is recorded. If you sent it from here, press Fund budget first: that records it and nothing more leaves your wallet. If you give the campaign up, ${close}.`;
  }
  return `${holds} although the campaign was never funded. If you fund it, that money comes back with the remainder. If you give the campaign up, ${close}.`;
}

interface Cap {
  cap: "open_campaigns" | "open_budget";
  limit: string;
  used: string;
}

/** The refused caps from a limit refusal's details, as the service wrote them; anything else is dropped. */
function capsOf(details: Record<string, unknown> | undefined): Cap[] {
  const list = details?.caps;
  if (!Array.isArray(list)) return [];
  return list.flatMap((x: unknown): Cap[] => {
    if (typeof x !== "object" || x === null) return [];
    const { cap, limit, used } = x as Record<string, unknown>;
    if ((cap !== "open_campaigns" && cap !== "open_budget") || typeof limit !== "string" || typeof used !== "string") return [];
    return [{ cap, limit, used }];
  });
}

const LIMIT_STEP = { deploy: { done: "deployed", button: "Deploy" }, fund: { done: "funded", button: "Fund budget" } };
type LimitStep = keyof typeof LIMIT_STEP;

/**
 * A campaign that does not fit under the funder's limits, as checklist items:
 * one per limit it breaks, said in plain words from the refusal's figures,
 * each with a meter that runs past the cap. The service's exact refusal stays
 * one click away, folded. Amounts go to the meter as decimal strings.
 */
function limitItems(message: string, caps: Cap[], budget: string, step: LimitStep): LimitItem[] {
  const { done, button } = LIMIT_STEP[step];
  const parts = message.split("; ");
  const said = (prefix: string) => parts.find((p) => p.startsWith(prefix)) ?? (parts.length === 1 ? message : null);
  const exact = (part: string | null) =>
    part ? (
      <details className="group text-[12.5px] text-white/60">
        <summary className="inline-flex min-h-8 cursor-pointer list-none items-center gap-1.5 font-medium hover:text-text [&::-webkit-details-marker]:hidden">
          The refusal in full
          <span aria-hidden="true" className="text-[10px] transition-transform duration-200 group-open:rotate-180">
            ▾
          </span>
        </summary>
        <p className="mt-1 font-mono text-[11.5px] leading-relaxed [overflow-wrap:anywhere]">{`This campaign can't be ${done} while a limit is reached: ${part}.`}</p>
      </details>
    ) : null;
  const items = caps.map((k): LimitItem =>
    k.cap === "open_campaigns"
      ? {
          key: k.cap,
          title: Number(k.used) > Number(k.limit) ? `Open campaigns: ${k.used} in use, over the cap of ${k.limit}` : `Open campaigns: ${k.used} of ${k.limit} in use`,
          body: (
            <div className="space-y-3">
              <p className="text-white/75">{campaignsCapText(Number(k.used), Number(k.limit), button)}</p>
              <div>
                <LimitMeter label="Open campaigns" value={`${k.used} of ${k.limit} in use, plus this one`} used={Number(k.used)} max={Number(k.limit)} adding={1} over />
              </div>
              {exact(said("open-campaign"))}
            </div>
          ),
        }
      : {
          key: k.cap,
          title: `Open budget: no room for ${formatUsdc(budget)}`,
          body: (
            <div className="space-y-3">
              <p className="text-white/75">{budgetCapText(k.used, k.limit, budget, button)}</p>
              <div>
                <LimitMeter
                  label="Open budget"
                  value={`${formatUsdc(k.used)} of ${formatUsdc(k.limit)} in use, plus ${formatUsdc(budget)} here`}
                  used={k.used}
                  max={k.limit}
                  adding={budget}
                  over
                />
              </div>
              {exact(said("open-budget"))}
            </div>
          ),
        },
  );
  // A refusal whose details carry no caps is still said, as one item.
  return items.length > 0
    ? items
    : [
        {
          key: "limit",
          title: "A funder limit is reached",
          body: (
            <div className="space-y-3">
              <p className="text-white/75">This wallet is at one of its funder limits, so this campaign can&apos;t be {done} yet. Closing campaigns frees room; {button} stays off until this one fits.</p>
              {exact(message)}
            </div>
          ),
        },
      ];
}

/**
 * The open-campaign cap in words: this one needs used + 1 within the limit,
 * so used + 1 - limit campaigns must close first (services/campaign.ts).
 */
function campaignsCapText(used: number, limit: number, button: string): string {
  const toClose = Math.max(1, used + 1 - limit);
  const now =
    used > limit
      ? `This wallet runs ${used} open campaigns, more than the ${limit} it may have at once.`
      : `This wallet already runs ${used} of the ${limit} open campaigns it may have at once, so this one would be one too many.`;
  return `${now} ${toClose === 1 ? "Close one campaign first, or abandon one that was" : `Close ${toClose} campaigns first, or abandon those that were`} never funded; ${button} stays off until this one fits.`;
}

/**
 * The open-budget cap in words: this one needs used + budget within the
 * limit, so campaigns holding at least used + budget - limit must close first
 * (services/campaign.ts). A budget over the whole limit never fits.
 */
function budgetCapText(used: string, limit: string, budget: string, button: string): string {
  const u = toStroops(used);
  const l = toStroops(limit);
  const b = toStroops(budget);
  if (b > l) {
    return `This campaign's ${formatUsdc(budget)} is more than this wallet's whole ${formatUsdc(limit)} open budget, so it can't fit even with every other campaign closed.`;
  }
  const now =
    u > l
      ? `Open campaigns already hold ${formatUsdc(used)}, over this wallet's ${formatUsdc(limit)} open budget.`
      : `Open campaigns already hold ${formatUsdc(used)} of this wallet's ${formatUsdc(limit)} open budget, which leaves ${formatUsdc(fromStroops(l - u))}: not enough for this campaign's ${formatUsdc(budget)}.`;
  return `${now} Close campaigns with a budget of at least ${formatUsdc(fromStroops(u + b - l))} first, or abandon those that were never funded; ${button} stays off until this one fits.`;
}

/** A page section. `headingId` lets a control elsewhere on the page scroll to the heading and focus it. */
function Section({ title, headingId, aside, children }: { title: string; headingId?: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-4" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <h2
          id={headingId}
          tabIndex={headingId ? -1 : undefined}
          className="scroll-mt-24 font-display text-[clamp(1.75rem,3vw,2.4rem)] leading-none outline-none xl:scroll-mt-10"
          style={{ fontVariationSettings: ax(85, 830) }}
        >
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <dt className="text-white/60">{label}</dt>
      <dd className="text-right font-medium">{children}</dd>
    </div>
  );
}

/**
 * The money at a glance: what is left of the budget, what is ready to pay and
 * what has been paid, over the escrow drawn as one slot per reward. Figures
 * come from the recorded payouts; the live chain balance sits under them.
 */
function MoneyHero({ campaign: c, counts, meter, toPay, now, children }: { campaign: Campaign; counts: SubmissionCounts; meter: ReturnType<typeof slotParts>; toPay: number; now: Date; children: ReactNode }) {
  const funded = c.fundedAt !== null;
  const hero = figure(funded ? (c.closedAt ? counts.paidAmount : leftOver(c, counts)) : c.budget);
  const small = "block font-display leading-[0.82]";
  const reward = c.prizes ? prizeSum(c.prizes) : c.rewardAmount;
  // Nothing can be paid after the close, so a closed campaign shows how many it paid instead.
  const side = c.closedAt
    ? { label: "Posts paid", n: counts.paid, note: `of ${plural(counts.total, "submission", "submissions")}` }
    : { label: "Ready to pay", n: toPay, note: `${toPay - counts.awaitingSignature} to approve · ${counts.awaitingSignature} to release` };
  return (
    <section aria-label="Budget" className="rounded-[30px] border border-white/[0.07] bg-[#0d0d0d] p-5 md:p-8">
      <div className="flex flex-wrap items-end gap-x-16 gap-y-8">
        <div className="min-w-0">
          <Label>{funded ? (c.closedAt ? "Paid out" : "Left of budget") : "Budget"}</Label>
          <p className="mt-3">
            <span className={cx("block font-display text-[clamp(4rem,9.5vw,7.5rem)] leading-[0.8]", isZero(hero) && "text-white/60")} style={{ fontVariationSettings: figureAxes(hero) }}>
              <CountUp value={hero} />
            </span>
            <span className="mt-2 block text-[13px] text-white/60">
              {funded ? (c.closedAt ? "USDC released to contributors" : `USDC of ${figure(c.budget)} still in escrow`) : `USDC, ${budgetLine(c, counts, now)}`}
            </span>
          </p>
        </div>
        <div className="grid grid-cols-2 gap-x-10 gap-y-6 sm:gap-x-14">
          <div className="min-w-0">
            <Label>{side.label}</Label>
            <p className="mt-3">
              <span className={cx(small, figureSize(String(side.n)), side.n > 0 ? "text-text" : "text-white/60")} style={{ fontVariationSettings: figureAxes(String(side.n), 64, 900) }}>
                <CountUp value={String(side.n)} />
              </span>
              <span className="mt-2 block text-[13px] text-white/60">{side.note}</span>
            </p>
          </div>
          <div className="min-w-0">
            <Label>{c.prizes ? "Prize pool" : "Reward"}</Label>
            <p className="mt-3">
              <span className={cx(small, figureSize(figure(reward)))} style={{ fontVariationSettings: figureAxes(figure(reward), 64, 900) }}>
                {figure(reward)}
              </span>
              <span className="mt-2 block text-[13px] text-white/60">
                {c.prizes ? `USDC for ${plural(c.prizes.length, "winner", "winners")}` : "USDC per paid post"}
              </span>
            </p>
          </div>
        </div>
      </div>
      <div className="mt-9">
        {funded ? (
          <SlotMeter total={meter.total} parts={meter.parts} size="lg" />
        ) : (
          <div aria-hidden="true" className="flex gap-[3px]">
            {Array.from({ length: Math.min(meter.total, 48) }, (_, i) => (
              <span key={i} className="h-10 min-w-0 flex-1 rounded-md border border-dashed border-white/15 md:h-14" />
            ))}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          {funded ? (
            <SlotLegend parts={meter.parts} />
          ) : (
            <p className="font-mono text-[11px] uppercase tracking-[0.12em] text-white/55">
              {c.prizes
                ? `${plural(meter.total, "prize", "prizes")}${tooLateToFund(c, counts, now) ? "" : ", given after the deadline"}`
                : `${plural(meter.total, "reward", "rewards")}${tooLateToFund(c, counts, now) ? "" : " once the budget is in escrow"}`}
            </p>
          )}
          {children}
        </div>
      </div>
    </section>
  );
}

const quietLink =
  "inline-flex min-h-10 items-center rounded-full border border-white/15 px-4 text-[13px] font-semibold text-text transition-colors hover:border-white/40";

/**
 * The one next step, whose it is and, for a wallet's step, which wallet. Same
 * words as the list row. It is drawn as the page's call to action only while
 * it holds a control the viewer can use; a step that is blocked, or that waits
 * on another wallet, is a plain panel.
 */
function NextStepStrip({
  campaign: c,
  step,
  viewer,
  payLock,
  escrowFixes,
  noRoom,
}: {
  campaign: Campaign;
  step: NextStep;
  viewer: string;
  payLock: PayLock | null;
  /** Deploy or fund only: how many checklist items stand in the way, and whether the button below is off. */
  escrowFixes: { count: number; blocked: boolean } | null;
  /** The escrow has no room for another reward, so none of the passes can be approved. */
  noRoom: boolean;
}) {
  const described = describeStep(step, c);
  const owner = stepOwner(step, c);
  const mine = owner !== null && owner.wallet === viewer;
  const sealed = foundersStep(step, c) && payLock !== null;
  const n = step.count ?? 0;
  const body = sealed
    ? step.kind === "approve"
      ? `${plural(n, "submission", "submissions")} passed review. This campaign uses founder-sealed review: the founder wallet records each final decision, then approves and releases the reward. Nothing here waits on you.`
      : `${plural(n, "payout is", "payouts are")} approved on chain. This campaign uses founder-sealed review: the founder wallet signs each release. Nothing here waits on you.`
    : described.body;
  const escrowStep = (step.kind === "deploy" || step.kind === "fund") && escrowFixes !== null;
  const payStep = mine && c.fundedAt !== null && !c.closedAt && (step.kind === "approve" || step.kind === "release");
  // Passes the approve guard would refuse: nothing to select, so the panel is blocked and points to Close, which settles the campaign.
  const roomBlocked = payStep && !sealed && step.kind === "approve" && noRoom;
  const blocked = (escrowStep && escrowFixes.blocked) || roomBlocked;
  // The control this panel holds for the viewer, if any; only then is it yellow.
  const control: ReactNode = !mine ? null : roomBlocked ? (
    <a href="#close" className={quietLink}>
      Go to Close ↓
    </a>
  ) : payStep ? (
    <SelectForStep kind={step.kind === "approve" ? "approve" : "release"} />
  ) : escrowStep ? (
    <a href="#escrow-heading" className={quietLink}>
      {blocked ? (escrowFixes.count > 0 ? `Fix ${plural(escrowFixes.count, "item", "items")} first ↓` : "See what is missing ↓") : `Go to ${described.title} ↓`}
    </a>
  ) : step.kind === "close" ? (
    <a href="#close" className={quietLink}>
      Go to Close ↓
    </a>
  ) : null;
  const yours = mine && control !== null && !blocked;
  return (
    <section
      aria-label="Next step"
      className={cx(
        "relative overflow-hidden rounded-[28px] p-6 md:p-8",
        yours ? "border border-accent/50 bg-[linear-gradient(120deg,rgba(253,218,36,0.10),rgba(253,218,36,0.02)_45%,transparent)]" : "border border-white/[0.07] bg-[#0d0d0d]",
      )}
    >
      {yours ? <span aria-hidden="true" className="absolute inset-y-0 left-0 w-1 bg-accent" /> : null}
      <div className="flex flex-wrap items-end justify-between gap-6">
        <div className="min-w-0 max-w-[720px]">
          <Label className={yours ? "text-accent" : undefined}>{blocked ? "Next step · blocked" : "Next step"}</Label>
          <p className="mt-3 font-display text-[clamp(2rem,4vw,3.25rem)] leading-[0.92]" style={{ fontVariationSettings: ax(84, 850) }}>
            {described.title}
          </p>
          <p className="mt-3 text-[15px] leading-relaxed text-white/60">
            {body}
            {roomBlocked
              ? " The escrow has no room left for another reward, so they can't be approved. Close the campaign to settle it."
              : blocked
                ? " The checklist under Escrow says what to fix first."
                : ""}
          </p>
          {control ? <div className="mt-5">{control}</div> : null}
          {(sealed || step.kind === "review") && payLock?.sealedHref ? (
            <Link href={payLock.sealedHref} className={cx(quietLink, "mt-5")}>
              Open sealed reviews →
            </Link>
          ) : null}
        </div>
        {owner ? (
          <div className="flex flex-wrap items-center gap-2 text-[13px] text-white/60">
            <span>
              Waits on <span className="font-semibold text-text">{owner.label}</span>
              {mine ? " (you)" : ""}
            </span>
            {owner.wallet ? <HashChip value={owner.wallet} head={4} tail={4} href={publicEnv.explorerAccountUrl(owner.wallet)} /> : null}
          </div>
        ) : null}
      </div>
      {step.kind === "remainder" && c.disputeResolverPubkey === viewer ? (
        <Link href="/admin" className={cx(quietLink, "mt-5")}>
          Return the remainder from Admin →
        </Link>
      ) : null}
    </section>
  );
}
