import Link from "next/link";
import type { ReactNode } from "react";
import { AppealButton } from "@/components/appeal-button";
import { payoutAhead, prizeStep, stageOf, timelineView, type PrizeStep, type Stage, type XNotice } from "@/components/contributor-state";
import { PANEL_TITLE_ID, PanelLive } from "@/components/site/panel-live";
import { Stamp } from "@/components/site/stamp";
import { StepList, StepNote, StepRow } from "@/components/site/steps";
import { axes, FONT } from "@/components/site/type";
import { HashChip } from "@/components/ui/hash-chip";
import { WalletButton } from "@/components/wallet-button";
import { PayoutWallet, WalletOnboarding } from "@/components/wallet-onboarding";
import { XConnectStep } from "@/components/x-connect";
import { XNoticeText } from "@/components/x-notice";
import { publicEnv } from "@/config/public-env";
import type { Decision } from "@/db/schema";
import { ordinal } from "@/domain/prizes";
import { profileTabPath, settingsPath } from "@/domain/profile";
import { reasonLabel, SIGNALS } from "@/domain/rubric";
import { hiddenPostNote, holdNote, NO_RE_REVIEW_NOW, UNRECORDED_PAYOUT } from "@/domain/submission-state";
import { netOfFee } from "@/escrow/amount";
import { formatDateShort, formatUsdc, shortKey, truncateMiddle } from "@/lib/format";
import type { EntryBar, MySubmission, PublicCampaign } from "@/services/submission";

/** Varial's own site (Freighter's new name); the Wallets Kit modal links it too when the extension is missing. */
const VARIAL_URL = "https://varialwallet.com";

/*
 * What the black ticket on a bounty page holds, by state: connect, the X and
 * wallet steps and the form, the reason no post is taken, or your own
 * submission's timeline with its decisions.
 */

function PanelTitle({ children }: { children: ReactNode }) {
  return (
    <h2 id={PANEL_TITLE_ID} tabIndex={-1} className={`rounded-sm text-[1.6rem] leading-none ${FONT}`} style={{ fontVariationSettings: axes(90, 800) }}>
      {children}
    </h2>
  );
}

interface PanelProps {
  c: PublicCampaign;
  stage: Stage;
  signedIn: boolean;
  pubkey: string | null;
  mine: MySubmission | null;
  xConnected: boolean;
  /** False when the deployment has no X credentials: the step says submissions are not possible yet, and the form stays locked. */
  xAvailable: boolean;
  xNote: XNotice | null;
  /** Winner campaign: places no payout holds yet. Null on a per-post campaign. */
  placesLeft?: number | null;
  /** Posts of the campaign that still wait for a review or a re-review. */
  inReview?: number;
  /** The signed-in wallet's block by ops: it cannot submit, appeal or be given a prize, and the panel says why. Null = not blocked. */
  blocked?: { reason: string } | null;
  /** This wallet or its X account can enter no post here, so it is not led through the steps to one. */
  bar?: EntryBar | null;
  /** The funder's wallet is blocked: no post is taken and no new prize can be given. */
  funderBlocked?: boolean;
  /** The funder's close is on its way: no post, re-review or new prize meanwhile. */
  closing?: boolean;
  /** A sealed review's decision is final: no re-review is offered. */
  sealed?: boolean;
}

export function SubmissionPanel(props: PanelProps) {
  const { mine } = props;
  return (
    <PanelLive step={mine ? `${mine.submission.id}:${mine.submission.status}` : "none"}>
      <Panel {...props} />
    </PanelLive>
  );
}

function Panel({
  c,
  stage,
  signedIn,
  pubkey,
  mine,
  xConnected,
  xAvailable,
  xNote,
  placesLeft = null,
  inReview = 0,
  blocked = null,
  bar = null,
  funderBlocked = false,
  closing = false,
  sealed = false,
}: PanelProps) {
  // Only a withdrawn row (an in-flight post removed from X) gives the place back. A removed post
  // that was paid or failed keeps its timeline, without the link.
  const withdrawn = mine?.submission.withdrawnAt ? mine.submission : null;
  if (mine && !withdrawn) {
    return (
      <>
        <PanelTitle>Your submission</PanelTitle>
        {blocked ? <BlockedNotice reason={blocked.reason} /> : null}
        <Timeline mine={mine} campaign={c} placesLeft={placesLeft} inReview={inReview} blocked={blocked !== null} funderBlocked={funderBlocked} closing={closing} sealed={sealed} />
      </>
    );
  }
  // A removed post frees the wallet's place: the notice, then the submit flow while the campaign is open.
  const removed = withdrawn ? <RemovedNotice at={withdrawn.postRemovedAt ?? withdrawn.withdrawnAt ?? withdrawn.submittedAt} /> : null;
  if (removed && stage !== "open") {
    return (
      <>
        <PanelTitle>Your submission</PanelTitle>
        {removed}
      </>
    );
  }
  if (stage !== "open") {
    return (
      <>
        <PanelTitle>Submissions</PanelTitle>
        <p className="mt-4 rounded-2xl bg-white/[0.06] p-4 text-sm leading-relaxed text-white/70">
          {stage === "paused" && !funderBlocked ? BEING_CLOSED : SHUT[stage]}
        </p>
        {/* Before its budget is in escrow a campaign takes no post, so nobody has one here. */}
        {!signedIn && c.funded ? (
          <>
            <p className="mt-4 text-[13px] leading-relaxed text-white/70">Submitted a post here? Connect your wallet to see its review and prize.</p>
            <WalletButton pubkey={null} variant="secondary" inlineError className="mt-3 flex-wrap" />
          </>
        ) : null}
      </>
    );
  }
  if (!signedIn || !pubkey) {
    return (
      <>
        <PanelTitle>Submit your post</PanelTitle>
        <StepList className="mt-6">
          <StepRow state="current" title="Connect a Stellar wallet">
            <StepNote>
              Any reward is paid to that wallet in USDC. If the wallet is new, this page{" "}
              {publicEnv.isMainnet ? "shows how to open it and adds the USDC trustline" : "activates it on testnet and adds USDC"} before you submit.
              {publicEnv.isMainnet ? " A new wallet also needs about 2 XLM, sent from an exchange or another wallet." : null}
            </StepNote>
            <WalletButton pubkey={null} inlineError className="mt-3.5 flex-wrap [&>button]:h-12 [&>button]:px-6 [&>button]:text-[15px]" />
            {xNote ? <XNoticeText notice={xNote} className="mt-3 text-[13px]" /> : null}
            <details className="group/ft mt-4 rounded-2xl bg-white/[0.06]">
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-2xl px-4 py-3 text-[13px] font-semibold [&::-webkit-details-marker]:hidden">
                {publicEnv.isMainnet ? "First time?" : "First time? About a minute"}
                <span aria-hidden="true" className="text-white/60 transition-transform group-open/ft:rotate-45">
                  +
                </span>
              </summary>
              <ol className="list-decimal space-y-1.5 pb-4 pl-9 pr-4 text-[13px] leading-relaxed text-white/65 marker:font-mono marker:text-white/55">
                <li>
                  <a href={VARIAL_URL} target="_blank" rel="noreferrer" className="rounded-sm font-semibold text-accent hover:underline">
                    Install Varial ↗
                  </a>{" "}
                  (formerly Freighter) and create a wallet.
                </li>
                <li>{publicEnv.isMainnet ? "Keep Varial on Main Net, the network it starts on." : "In Varial settings, switch the network to Testnet."}</li>
                <li>Come back to this tab, reload it and press Connect wallet. A page that was open before the install does not see the wallet.</li>
              </ol>
            </details>
          </StepRow>
          <StepRow state="pending" title="Connect your X account">
            <StepNote>Only posts from that account are accepted.</StepNote>
          </StepRow>
          <StepRow state="pending" title="Paste the link to your post">
            <StepNote>One post per wallet, read by a person.</StepNote>
          </StepRow>
        </StepList>
      </>
    );
  }
  if (blocked) {
    return (
      <>
        {removed}
        <PanelTitle>Submissions</PanelTitle>
        <BlockedNotice reason={blocked.reason} />
        {xNote ? <XNoticeText notice={xNote} className="mt-3 text-[13px]" /> : null}
      </>
    );
  }
  if (bar) {
    return (
      <>
        {removed}
        <PanelTitle>Submissions</PanelTitle>
        <p className="mt-4 rounded-2xl bg-white/[0.06] p-4 text-sm leading-relaxed text-white/70">{BARRED[bar]}</p>
      </>
    );
  }
  return (
    <>
      {removed}
      <PanelTitle>{removed ? "Submit a new post" : "Submit your post"}</PanelTitle>
      <StepList className="mt-5">
        <StepRow state="done" title="Wallet connected">
          <StepNote>
            <span className="font-mono" title={pubkey}>
              {shortKey(pubkey)}
            </span>{" "}
            · any reward is paid here.
          </StepNote>
        </StepRow>
        <XConnectStep campaignSlug={c.slug} wallet={pubkey} connected={xConnected} available={xAvailable} notice={xNote} />
        <WalletOnboarding key={pubkey} campaignSlug={c.slug} address={pubkey} x={{ connected: xConnected, available: xAvailable }} amount={c.rewardAmount} />
      </StepList>
    </>
  );
}

/** Why no post is taken, by stage. */
const SHUT: Record<Exclude<Stage, "open">, string> = {
  closed: "This campaign is closed.",
  ended: "The deadline has passed. This campaign no longer accepts submissions.",
  paused:
    "This campaign is not taking posts. Proofwork blocked the wallet that funds it, so no new prize can be given while that lasts. The budget stays in escrow.",
  unfunded: "Submissions open once the budget is in escrow.",
  barred: "This campaign was never funded, so it takes no posts.",
};
/** `paused` where the funder is not blocked. */
const BEING_CLOSED = "The funder is closing this campaign, so it takes no posts now. If it is still open in a few minutes, reload this page.";

/** Where the connected X account is shown and changed. */
const X_SETTINGS = (
  <Link href={settingsPath("connections")} className="font-semibold text-white/80 underline decoration-white/25 underline-offset-4 hover:text-white">
    Settings
  </Link>
);

/** Why this wallet can submit no post here. */
const BARRED: Record<EntryBar, ReactNode> = {
  funder: "This wallet funds this campaign, so it cannot submit a post here.",
  signer: "This wallet signs for this campaign's escrow, so it cannot submit a post here.",
  reviewer: "This wallet reviews posts on Proofwork, so it cannot submit one here.",
  "x-entered": (
    <>
      The X account connected to this wallet already entered this campaign from another wallet. One X account can enter a campaign once. See or change
      it in {X_SETTINGS}.
    </>
  ),
  // A blocked wallet has or had it. That is not said here, and not when such an account is connected either.
  "x-refused": "The X account connected to this wallet cannot enter campaigns here. If you think this is a mistake, write to @proofworkapp on X.",
};

/** What the signed-in wallet cannot do: ops blocked it, with the reason they gave. */
function BlockedNotice({ reason }: { reason: string }) {
  return (
    <div role="status" className="mt-4 rounded-2xl bg-white/[0.06] p-4 text-sm leading-relaxed text-white/70">
      <p>This wallet is blocked, so it cannot submit, connect X or request a re-review. Anything it was already given is still paid.</p>
      <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <span className="text-white/55">Reason: </span>
        {reason}
      </p>
      <p className="mt-2">If you think this is a mistake, write to @proofworkapp on X.</p>
    </div>
  );
}

/** Why the wallet's submission is gone: its post was deleted on X. */
function RemovedNotice({ at }: { at: Date }) {
  return (
    <p role="status" className="mb-6 mt-4 rounded-2xl bg-white/[0.06] p-4 text-sm leading-relaxed text-white/70">
      Your post was removed from X on {formatDateShort(at)}. Its record stays, but it can no longer pass or win.
    </p>
  );
}

function passCount(d: Decision): number {
  return SIGNALS.filter((s) => d.signals[s.id] === true).length;
}

export function Timeline({
  mine,
  campaign: c,
  placesLeft = null,
  inReview = 0,
  blocked = false,
  funderBlocked = false,
  closing = false,
  sealed = false,
}: {
  mine: MySubmission;
  campaign: Pick<PublicCampaign, "open" | "prizes" | "closedAt" | "deadlineAt"> & Partial<Pick<PublicCampaign, "rewardAmount">>;
  /** Winner campaign: places no payout holds yet; unknown counts as every place free. */
  placesLeft?: number | null;
  inReview?: number;
  /** The wallet is blocked: no re-review is offered, and the step says why. */
  blocked?: boolean;
  funderBlocked?: boolean;
  closing?: boolean;
  sealed?: boolean;
}) {
  const s = mine.submission;
  const view = timelineView(mine, c.closedAt === null && !sealed && !closing);
  const { recorded, unrecorded, reReviewPending, canAppeal, paid } = view;
  /** A re-review is due to this post: it can be asked, or the step says what stands in the way. */
  const hasReReview = timelineView(mine, c.closedAt === null && !sealed).canAppeal;
  const latest = recorded.at(-1) ?? null;
  const context = { ...c, placesLeft: placesLeft ?? c.prizes?.length ?? 0, inReview, blocked, funderBlocked, closing };
  const prize = c.prizes === null ? null : prizeStep(mine, view, context);
  const ended = stageOf(c) === "ended";
  const hidden = hiddenPostNote({ ...s, decisions: mine.decisions, payout: mine.payout, campaign: { ...context, winners: c.prizes !== null }, canAskReReview: canAppeal && !blocked });
  /** Something is still to come for this post, so the contributor has a reason to look again. */
  const waiting =
    c.closedAt === null &&
    !paid &&
    mine.payout?.status !== "failed" &&
    (mine.payout !== null ? !closing : !blocked && s.postRemovedAt === null && prize?.kind !== "not-selected") &&
    (unrecorded || reReviewPending || latest?.outcome !== "FAIL");
  const shownUrl = s.workUrl.replace(/^https:\/\//, "");

  return (
    <>
      <StepList className="mt-6">
        <StepRow state="done" title="Submitted">
          <StepNote>
            {s.postRemovedAt ? (
              <span className="text-white/75">Your post was removed from X on {formatDateShort(s.postRemovedAt)}</span>
            ) : (
              <a href={s.workUrl} target="_blank" rel="noreferrer" title={s.workUrl} className="font-mono text-[12.5px] text-white/75 underline decoration-white/25 underline-offset-4 hover:text-white">
                {truncateMiddle(shownUrl, 24, 6)} ↗
              </a>
            )}
            <span className="block">{formatDateShort(s.submittedAt)}</span>
            {hidden ? (
              <span role="status" className="mt-2 block text-white/75">
                {hidden}
              </span>
            ) : null}
          </StepNote>
        </StepRow>

        {recorded.map((d, i) => {
          const isLast = d === latest;
          const pass = d.outcome === "PASS";
          return (
            <StepRow
              key={d.id}
              state={pass ? "done" : "fail"}
              title={
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {i > 0 || d.appealOf ? "Re-review" : "Reviewed"} · <span className={pass ? "text-pass" : "text-fail"}>{d.outcome}</span>
                  </span>
                  <Stamp outcome={pass ? "PASS" : "FAIL"} size="sm" delay={300 + i * 200} />
                </span>
              }
            >
              <StepNote>
                {passCount(d)} / {SIGNALS.length} · <span className="font-mono">{reasonLabel(d.reasonCode)}</span>
              </StepNote>
              {d.note ? (
                <blockquote className="mt-2.5 whitespace-pre-line rounded-2xl bg-white/[0.06] px-4 py-3 text-sm leading-relaxed text-white/75 [overflow-wrap:anywhere]">&ldquo;{d.note}&rdquo;</blockquote>
              ) : null}
              <Link href={`/verify/${d.id}`} className="mt-2.5 inline-flex rounded-sm text-[13.5px] font-semibold text-accent hover:underline">
                Verify decision on-chain →
              </Link>
              {isLast && hasReReview ? (
                blocked ? (
                  <StepNote>This wallet is blocked, so it cannot request a re-review.</StepNote>
                ) : closing ? (
                  <StepNote>{NO_RE_REVIEW_NOW}</StepNote>
                ) : (
                  <AppealButton submissionId={s.id} prizesGone={prize?.kind === "none-left"} />
                )
              ) : null}
            </StepRow>
          );
        })}

        {unrecorded ? (
          <StepRow state="current" title="Recording on Stellar">
            <StepNote>The decision is being written to Stellar. It shows here once the transaction confirms.</StepNote>
          </StepRow>
        ) : reReviewPending ? (
          <StepRow state="current" title="Re-review requested">
            <StepNote>A person will look again. The new decision is also written to Stellar.</StepNote>
          </StepRow>
        ) : recorded.length === 0 && s.status === "rejected" ? (
          <StepRow state="pending" title="Closed unreviewed">
            <StepNote>The campaign closed before this post was reviewed.</StepNote>
          </StepRow>
        ) : recorded.length === 0 ? (
          <StepRow state="current" title="In review">
            <StepNote>
              Waiting for review. Every post is read by a person.{" "}
              {funderBlocked ? null : c.prizes === null ? "A payment follows a pass, once the funder signs it." : picksWhen(c.deadlineAt, ended)}
            </StepNote>
          </StepRow>
        ) : null}

        {payoutAhead(mine, { ...context, prizes: c.prizes }) ? <PayoutWallet address={s.contributorPubkey} amount={mine.payout?.amount ?? c.rewardAmount} /> : null}

        {prize ? (
          <PrizeRow step={prize} />
        ) : paid ? (
          <StepRow
            state="done"
            title={
              <>
                Paid · <span className="text-accent">{formatUsdc(paid.amount)}</span> released
              </>
            }
          >
            <StepNote>{formatUsdc(netOfFee(paid.amount))} reached your wallet after the escrow&rsquo;s 0.3% protocol fee.</StepNote>
            <HashChip value={paid.releaseTxHash} href={publicEnv.explorerTxUrl(paid.releaseTxHash)} className="mt-2.5" />
          </StepRow>
        ) : mine.payout?.status === "failed" ? (
          <NotPaidRow place={null} />
        ) : (
          <StepRow state="pending" title="Paid">
            <StepNote>
              {perPostNote(mine, latest?.outcome === "FAIL" && reReviewPending ? null : (latest?.outcome ?? null), { closed: c.closedAt !== null, blocked, funderBlocked, closing })}
            </StepNote>
          </StepRow>
        )}
      </StepList>
      {waiting ? (
        <p className="mt-5 rounded-2xl bg-white/[0.06] px-4 py-3 text-[13px] leading-relaxed text-white/65">
          Proofwork sends no messages. For the result, come back here or open{" "}
          <Link href={profileTabPath("submissions")} className="rounded-sm font-semibold text-white underline decoration-white/30 underline-offset-4 hover:decoration-white">
            My submissions
          </Link>{" "}
          in the wallet menu.
        </p>
      ) : null}
    </>
  );
}

const picksWhen = (deadline: Date, ended: boolean) =>
  ended ? "The funder picks the winners once every post is reviewed." : `The funder picks the winners after ${formatDateShort(deadline)}.`;

/** The unpaid last step on a per-post campaign. `outcome` is the decision that stands, null while one is still to come. */
function perPostNote({ submission: s, payout }: MySubmission, outcome: Decision["outcome"] | null, c: { closed: boolean; blocked: boolean; funderBlocked: boolean; closing: boolean }): string {
  if (outcome === "FAIL") return "Only after a pass.";
  if (outcome === null) return s.status === "rejected" ? "The campaign closed without a payout for this post." : "Released from escrow to your wallet if it passes.";
  if (payout === null) {
    if (c.closed) return "The campaign closed without paying this post.";
    if (s.postRemovedAt) return "Your post was removed from X, so it can no longer be paid.";
    if (c.blocked) return holdNote("wallet", false);
    if (c.funderBlocked) return holdNote("funder", false);
    if (c.closing) return holdNote("close", false);
  }
  return c.closed || c.closing ? UNRECORDED_PAYOUT : "Released from escrow to your wallet once the funder signs.";
}

const placeName = (place: number | null) => (place === null ? "a prize" : `${ordinal(place)} place`);

/** A payout that ended without this wallet: its milestone was disputed, and the resolver sent the prize elsewhere. */
function NotPaidRow({ place }: { place: number | null }) {
  return (
    <StepRow state="fail" title={place === null ? "Not paid" : `${ordinal(place)} place · Not paid`}>
      <StepNote>This payout was disputed on the escrow contract and settled without paying this wallet. If you did not agree to that, write to @proofworkapp on X.</StepNote>
    </StepRow>
  );
}

/** A winner campaign's last step: the place won and its release, or why there is none yet. */
function PrizeRow({ step }: { step: PrizeStep }) {
  switch (step.kind) {
    case "paid":
      return (
        <StepRow
          state="done"
          title={
            <>
              Won {placeName(step.place)} · <span className="text-accent">{formatUsdc(step.amount)}</span> released
            </>
          }
        >
          <StepNote>{formatUsdc(netOfFee(step.amount))} reached your wallet after the escrow&rsquo;s 0.3% protocol fee.</StepNote>
          <HashChip value={step.releaseTxHash} href={publicEnv.explorerTxUrl(step.releaseTxHash)} className="mt-2.5" />
        </StepRow>
      );
    case "won":
      return (
        <StepRow state="current" title={`Won ${placeName(step.place)} · ${formatUsdc(step.amount)}`}>
          <StepNote>Released from escrow to your wallet once the funder signs.</StepNote>
        </StepRow>
      );
    case "unrecorded":
      return (
        <StepRow state="pending" title={`Won ${placeName(step.place)} · ${formatUsdc(step.amount)}`}>
          <StepNote>{UNRECORDED_PAYOUT}</StepNote>
        </StepRow>
      );
    case "not-paid":
      return <NotPaidRow place={step.place} />;
    case "not-selected":
      return (
        <StepRow state="pending" title="Not selected">
          <StepNote>Every prize went to another post, or the campaign closed without one for this post.</StepNote>
        </StepRow>
      );
    case "reviews-first":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>Your post is eligible. The funder picks the winners once every post is reviewed.</StepNote>
        </StepRow>
      );
    case "picking":
      return (
        <StepRow state="current" title="Prize">
          <StepNote>The deadline has passed. The funder is picking the winners among the passes.</StepNote>
        </StepRow>
      );
    case "after-deadline":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>Your post is eligible. The funder picks the winners after the deadline.</StepNote>
        </StepRow>
      );
    case "needs-pass":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>Only passes can win a prize.</StepNote>
        </StepRow>
      );
    case "if-passes":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>If it passes, the funder can pick it as a winner after the deadline.</StepNote>
        </StepRow>
      );
    case "if-passes-now":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>If it passes, the funder can pick it as a winner.</StepNote>
        </StepRow>
      );
    case "none-left":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>Every prize is already given. A pass would count on your profile only.</StepNote>
        </StepRow>
      );
    case "blocked":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>{holdNote("wallet", true)}</StepNote>
        </StepRow>
      );
    case "post-removed":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>Your post was removed from X, so it can no longer win a prize.</StepNote>
        </StepRow>
      );
    case "on-hold":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>{holdNote("funder", true)}</StepNote>
        </StepRow>
      );
    case "closing":
      return (
        <StepRow state="pending" title="Prize">
          <StepNote>{holdNote("close", true)}</StepNote>
        </StepRow>
      );
  }
}
