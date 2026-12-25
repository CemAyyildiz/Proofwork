"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { payoutsCall } from "@/components/money-call";
import { SIGN_WITHIN } from "@/components/tx-window";
import { Button } from "@/components/ui/button";
import { useFocusNext } from "@/components/use-focus-next";
import { useSaid } from "@/components/use-form-error";
import { describeStop, isStale, type Notice, type PreparedStep, type StepEnd, walletStep } from "@/components/wallet-step";
import type { CloseBlocker } from "@/domain/campaign-status";
import { signTransaction } from "@/wallet/kit";
import { CLOSE_SENT, describeBlocker, STUCK_RELEASE } from "./campaign-phase";

/** The line under the panel once a close ended. One that was on chain already is as closed as one signed now. */
export function closeNotice(end: StepEnd<unknown>): Notice {
  if (end.kind === "nothing") return { tone: "muted", text: "Nothing to sign." };
  if (end.kind === "done" || end.kind === "recorded") {
    return { tone: "muted", text: "Campaign closed. Anything left in the escrow goes back to the funder when the dispute resolver returns it." };
  }
  return describeStop(end, "close");
}

/**
 * Close campaign. It ends the campaign for good, so it asks once more before
 * the wallet does. Every blocker is listed, and the button's title carries
 * them too. A blocker arriving with a refresh takes the confirmation back
 * down. The server checks the same conditions again. A close that was sent
 * already (`sent`) was confirmed then: the button looks it up at once.
 */
export function ClosePanel({
  campaignId,
  funderPubkey,
  blockers,
  unpaid,
  reReviews = null,
  ended,
  unfunded,
  sent = false,
}: {
  campaignId: string;
  funderPubkey: string;
  blockers: CloseBlocker[];
  /** What closing now would leave unpaid (`unpaidLine`), or null. */
  unpaid: string | null;
  /** Who loses the right to a re-review by it (`reReviewLine`), or null. */
  reReviews?: string | null;
  /** The deadline has passed: submissions are already shut. */
  ended: boolean;
  /** For a campaign that was never funded and whose escrow holds money all the same: why it can be closed. */
  unfunded?: string;
  /** A close went out and is not recorded here (`NextStep.sent`). */
  sent?: boolean;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [signing, setSigning] = useState(false);
  // Busy until the refreshed page is here, so a close that went through is not offered again.
  const [refreshing, startRefresh] = useTransition();
  const busy = working || refreshing;
  const [notice, setNotice] = useSaid<Notice>();
  const focusNext = useFocusNext();
  const id = useId();
  const reasons = blockers.map(describeBlocker);
  const blocked = reasons.length > 0;
  const blockKey = reasons.join("|");

  // Re-checked whenever the blockers change: a new one takes the confirmation down.
  const [seenKey, setSeenKey] = useState(blockKey);
  if (seenKey !== blockKey) {
    setSeenKey(blockKey);
    if (blockKey !== "") setConfirming(false);
  }

  async function close() {
    setWorking(true);
    setNotice(null);
    const end = await walletStep({
      prepare: async () => (await payoutsCall<{ ops: PreparedStep[] }>(campaignId, { action: "prepare", kind: "close" })).ops[0] ?? null,
      sign: (xdr) => {
        setSigning(true);
        return signTransaction(funderPubkey, xdr);
      },
      submit: (op) => payoutsCall(campaignId, { action: "submit", kind: "close", ...op }),
    });
    setSigning(false);
    setNotice(closeNotice(end));
    if (end.kind === "done" || end.kind === "recorded") setConfirming(false);
    setWorking(false);
    if (isStale(end)) startRefresh(() => router.refresh());
  }

  return (
    <div className="rounded-[28px] border border-white/[0.07] bg-[#0d0d0d] p-6 md:p-8">
      <div className="flex flex-wrap items-start justify-between gap-5">
        <div className="max-w-[600px]">
          <h3 className="font-display text-[clamp(1.6rem,2.6vw,2.1rem)] leading-none" style={{ fontVariationSettings: `"wdth" 85, "wght" 830` }}>
            Close campaign
          </h3>
          <p className="mt-3 text-sm leading-relaxed text-white/60">
            {sent ? CLOSE_SENT : (unfunded ?? `${ended ? "Submissions are shut." : "Closing now stops new submissions before the deadline."} Closing records the end on Stellar; the dispute resolver then returns anything left in the escrow to the funder's wallet.`)}
          </p>
          {reReviews && !sent ? <p className="mt-2 text-sm leading-relaxed text-white/75">{reReviews}</p> : null}
        </div>
        {sent ? (
          <Button size="sm" busy={busy} busyLabel={signing ? SIGN_WITHIN : "Looking it up…"} onClick={() => void close()}>
            Finish the close
          </Button>
        ) : !confirming ? (
          <Button
            id={`${id}-close`}
            variant="danger"
            size="sm"
            disabled={blocked || busy}
            title={blocked ? reasons.join("; ") : undefined}
            onClick={() => {
              focusNext(`${id}-keep`);
              setConfirming(true);
            }}
          >
            Close campaign
          </Button>
        ) : null}
      </div>

      {blocked ? (
        <div className="mt-5 rounded-[20px] bg-white/[0.03] p-4">
          <p className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Close is off until these clear</p>
          <ul className="mt-3 space-y-2 text-[13.5px] text-white/75">
            {reasons.map((r) => (
              <li key={r} className="flex gap-2">
                <span aria-hidden="true" className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                {r}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {blockers.some((b) => b.kind === "release") ? <p className="mt-3 text-[13px] leading-relaxed text-white/60">{STUCK_RELEASE}</p> : null}

      {confirming && !blocked && !sent ? (
        <div className="mt-5 rounded-[20px] border border-fail-line bg-fail-soft p-5">
          <div id={`${id}-asked`}>
            <p className="text-[15px] font-semibold text-text">This cannot be undone.</p>
            <p className="mt-1.5 text-[13.5px] leading-relaxed text-white/70">
              The campaign takes no new submissions or payouts after this.
              {unpaid ? ` ${unpaid}` : ""}
            </p>
          </div>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button variant="danger" size="sm" busy={busy} busyLabel={SIGN_WITHIN} onClick={() => void close()}>
              Sign and close
            </Button>
            <Button
              id={`${id}-keep`}
              aria-describedby={`${id}-asked`}
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => {
                focusNext(`${id}-close`);
                setConfirming(false);
              }}
            >
              Keep it open
            </Button>
          </div>
        </div>
      ) : null}

      {notice ? (
        <p role={notice.tone === "fail" ? "alert" : "status"} className={notice.tone === "fail" ? "mt-4 text-sm text-fail" : "mt-4 text-sm text-white/55"}>
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
