import Link from "next/link";
import type { ReactNode } from "react";
import { AppealButton } from "@/components/appeal-button";
import { payoutAhead, prizeStep, timelineView, type PrizeStep, type Stage, type XNotice } from "@/components/contributor-state";
import { netOfFee } from "@/components/site/amount";
import { Stamp } from "@/components/site/stamp";
import { StepList, StepNote, StepRow } from "@/components/site/steps";
import { axes, FONT } from "@/components/site/type";
import { HashChip } from "@/components/ui/hash-chip";
import { WalletButton } from "@/components/wallet-button";
import { PayoutWallet, WalletOnboarding } from "@/components/wallet-onboarding";
import { XConnectStep } from "@/components/x-connect";
import { publicEnv } from "@/config/public-env";
import type { Decision } from "@/db/schema";
import { POST_HIDDEN } from "@/domain/post-state";
import { ordinal } from "@/domain/prizes";
import { SIGNALS } from "@/domain/rubric";
import { formatDateShort, formatUsdc, shortKey, truncateMiddle } from "@/lib/format";
import type { MySubmission, PublicCampaign } from "@/services/submission";

/** Varial's own site (Freighter's new name); the Wallets Kit modal links it too when the extension is missing. */
const VARIAL_URL = "https://varialwallet.com";

/*
 * What the black ticket on a bounty page holds, by state: connect, the X and
 * wallet steps and the form, the reason no post is taken, or your own
 * submission's timeline with its decisions.
 */

function PanelTitle({ children }: { children: ReactNode }) {
  return (
    <h2 className={`text-[1.6rem] leading-none ${FONT}`} style={{ fontVariationSettings: axes(90, 800) }}>
      {children}
    </h2>
  );
}

export function SubmissionPanel({
  c,
  stage,
  signedIn,
  pubkey,
  mine,
  xConnected,
  xAvailable,
  xNote,
  placesLeft = null,
  blocked = null,
}: {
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
  /** The signed-in wallet's block by ops: it cannot submit or appeal, and the panel says why. Null = not blocked. */
  blocked?: { reason: string } | null;
}) {
  // Only a withdrawn row (an in-flight post removed from X) gives the place back. A removed post
  // that was paid or failed keeps its timeline, without the link.
  const withdrawn = mine?.submission.withdrawnAt ? mine.submission : null;
  if (mine && !withdrawn) {
    return (
      <>
        <PanelTitle>Your submission</PanelTitle>
        <Timeline mine={mine} campaign={c} placesLeft={placesLeft} blocked={blocked !== null} />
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
          {stage === "closed"
            ? "This campaign is closed."
            : stage === "ended"
              ? "The deadline has passed. This campaign no longer accepts submissions."
              : "Submissions open once the budget is in escrow."}
        </p>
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
            </StepNote>
            <WalletButton pubkey={null} inlineError className="mt-3.5 flex-wrap [&>button]:h-12 [&>button]:px-6 [&>button]:text-[15px]" />
            {xNote ? (
              <p role="status" className="mt-3 text-[13px] text-white/60">
                {xNote.text}
              </p>
            ) : null}
            <details className="group/ft mt-4 rounded-2xl bg-white/[0.06]">
              <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-2xl px-4 py-3 text-[13px] font-semibold [&::-webkit-details-marker]:hidden">
                First time? About a minute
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
                <li>Come back to this tab and press Connect wallet.</li>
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
        {xNote ? (
          <p role="status" className="mt-3 text-[13px] text-white/60">
            {xNote.text}
          </p>
        ) : null}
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
        <XConnectStep campaignSlug={c.slug} connected={xConnected} available={xAvailable} notice={xNote} />
        <WalletOnboarding key={pubkey} campaignSlug={c.slug} address={pubkey} x={{ connected: xConnected, available: xAvailable }} />
      </StepList>
    </>
  );
}

/** Why the signed-in wallet cannot submit: ops blocked it, with the reason they gave. */
function BlockedNotice({ reason }: { reason: string }) {
  return (
    <div role="status" className="mt-4 rounded-2xl bg-white/[0.06] p-4 text-sm leading-relaxed text-white/70">
      <p>This wallet is blocked, so it cannot submit, connect X or request a re-review.</p>
      <p className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">
        <span className="text-white/55">Reason: </span>
        {reason}
      </p>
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
  blocked = false,
}: {
  mine: MySubmission;
  campaign: Pick<PublicCampaign, "open" | "prizes" | "closedAt" | "deadlineAt">;
  /** Winner campaign: places no payout holds yet; unknown counts as every place free. */
  placesLeft?: number | null;
  /** The wallet is blocked: no re-review is offered, and the step says why. */
  blocked?: boolean;
}) {
  const s = mine.submission;
  const view = timelineView(mine, c.closedAt === null);
  const { recorded, unrecorded, reReviewPending, canAppeal, paid } = view;
  const latest = recorded.at(-1) ?? null;
  const shownUrl = s.workUrl.replace(/^https:\/\//, "");

  return (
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
          {s.postHiddenAt && !s.postRemovedAt ? (
            <span role="status" className="mt-2 block text-white/75">
              {POST_HIDDEN}. Its review and payout wait until X shows it again.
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
              {passCount(d)} / {SIGNALS.length} · <span className="font-mono">{d.reasonCode}</span>
            </StepNote>
            {d.note ? (
              <blockquote className="mt-2.5 rounded-2xl bg-white/[0.06] px-4 py-3 text-sm leading-relaxed text-white/75 [overflow-wrap:anywhere]">&ldquo;{d.note}&rdquo;</blockquote>
            ) : null}
            <Link href={`/verify/${d.id}`} className="mt-2.5 inline-flex rounded-sm text-[13.5px] font-semibold text-accent hover:underline">
              Verify decision on-chain →
            </Link>
            {isLast && !pass && canAppeal && !s.postRemovedAt ? (
              blocked ? (
                <StepNote>This wallet is blocked, so it cannot request a re-review.</StepNote>
              ) : (
                <AppealButton submissionId={s.id} />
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
          <StepNote>Waiting for review. Every post is read by a person.</StepNote>
        </StepRow>
      ) : null}

      {payoutAhead(mine, { ...c, placesLeft: placesLeft ?? c.prizes?.length ?? 0 }) ? <PayoutWallet address={s.contributorPubkey} /> : null}

      {c.prizes !== null ? (
        <PrizeRow step={prizeStep(mine, view, { ...c, placesLeft: placesLeft ?? c.prizes.length })} />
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
      ) : (
        <StepRow state="pending" title="Paid">
          <StepNote>
            {latest?.outcome === "FAIL" && !reReviewPending
              ? "Only after a pass."
              : latest?.outcome === "PASS"
                ? c.closedAt && !mine.payout
                  ? "The campaign closed without paying this post."
                  : "Released from escrow to your wallet once the funder signs."
                : s.status === "rejected"
                  ? "The campaign closed without a payout for this post."
                  : "Released from escrow to your wallet if it passes."}
          </StepNote>
        </StepRow>
      )}
    </StepList>
  );
}

const placeName = (place: number | null) => (place === null ? "a prize" : `${ordinal(place)} place`);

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
    case "not-selected":
      return (
        <StepRow state="pending" title="Not selected">
          <StepNote>Every prize went to another post, or the campaign closed without one for this post.</StepNote>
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
  }
}
