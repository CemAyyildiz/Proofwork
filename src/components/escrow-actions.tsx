"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { makesStale } from "@/lib/send-json";
import { escrowCall } from "@/components/money-call";
import { SIGN_WITHIN } from "@/components/tx-window";
import { Button } from "@/components/ui/button";
import { useFocusNext } from "@/components/use-focus-next";
import { useSaid } from "@/components/use-form-error";
import { describeStop, isStale, type Notice, type PreparedStep, walletStep } from "@/components/wallet-step";
import { signTransaction } from "@/wallet/kit";

type Stage = "draft" | "deployed" | "funded" | "closed";

/**
 * Drives one wallet-signed escrow op: prepare → sign in wallet → submit.
 * The server refuses a signed XDR whose hash differs from what it prepared.
 * On a deployed campaign that was never funded it also offers to abandon the
 * campaign, which signs nothing.
 */
export function EscrowActions({
  campaignId,
  funderPubkey,
  stage,
  offerStep = true,
  blocked = false,
  canAbandon = false,
  fundSent = false,
}: {
  campaignId: string;
  funderPubkey: string;
  stage: Stage;
  /** False for a campaign whose deadline passed before it was funded: deploy and fund are not offered, abandon still is. */
  offerStep?: boolean;
  /** A limit is reached, or the wallet is not ready or could not be checked: deploy and fund stay off. The server refuses them as well. */
  blocked?: boolean;
  /** Deployed, not funded, and no fund transaction can still land: the campaign can be given up. */
  canAbandon?: boolean;
  /** A fund transaction was sent before. With `canAbandon` it failed. */
  fundSent?: boolean;
}) {
  const router = useRouter();
  const [action, setAction] = useState<"deploy" | "fund" | "abandon" | null>(null);
  // A step stays busy until the refreshed page is here, so its button is never offered again once it is done.
  const [refreshing, startRefresh] = useTransition();
  const [working, setWorking] = useState(false);
  const busy = working || refreshing ? action : null;
  const [notice, setNotice] = useSaid<Notice>();
  const [confirming, setConfirming] = useState(false);
  const focusNext = useFocusNext();
  const id = useId();

  function begin(what: "deploy" | "fund" | "abandon") {
    setAction(what);
    setWorking(true);
    setNotice(null);
  }

  async function abandon() {
    begin("abandon");
    let stale = true;
    try {
      await escrowCall(campaignId, { action: "abandon" });
    } catch (e) {
      stale = makesStale(e);
      setNotice({ tone: "fail", text: e instanceof Error ? e.message : "failed" });
    }
    setWorking(false);
    setConfirming(false);
    if (stale) startRefresh(() => router.refresh());
  }

  async function run(kind: "deploy" | "fund") {
    begin(kind);
    const end = await walletStep({
      prepare: () => escrowCall<PreparedStep>(campaignId, { action: "prepare", kind }),
      sign: (xdr) => signTransaction(funderPubkey, xdr),
      submit: (op) => escrowCall(campaignId, { action: "submit", kind, ...op }),
    });
    // Done now or found done: the refreshed page says so itself.
    if (end.kind !== "done" && end.kind !== "recorded" && end.kind !== "nothing") setNotice(describeStop(end, kind));
    setWorking(false);
    if (isStale(end)) startRefresh(() => router.refresh());
  }

  if (stage === "closed") return null;
  // The forward step is the surface's one yellow action; while it is blocked, the readiness panel's fix is.
  const stepVariant = blocked ? "secondary" : "primary";
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        {stage === "draft" && offerStep ? (
          <Button variant={stepVariant} disabled={busy !== null || blocked} busy={busy === "deploy"} busyLabel={SIGN_WITHIN} onClick={() => run("deploy")}>
            1 · Deploy escrow
          </Button>
        ) : null}
        {stage === "deployed" && offerStep ? (
          <Button variant={stepVariant} disabled={busy !== null || blocked} busy={busy === "fund"} busyLabel={SIGN_WITHIN} onClick={() => run("fund")}>
            2 · Fund budget
          </Button>
        ) : null}
        {stage === "funded" ? <span className="text-sm text-accent">Funded. Contributors can submit.</span> : null}
        {notice ? (
          <span role={notice.tone === "fail" ? "alert" : "status"} className={notice.tone === "fail" ? "text-sm text-fail" : "text-sm text-white/60"}>
            {notice.text}
          </span>
        ) : null}
      </div>
      {stage === "deployed" && canAbandon ? (
        confirming ? (
          <div className="max-w-[680px] space-y-4 rounded-[20px] border border-fail-line bg-fail-soft p-5 text-sm leading-relaxed text-white/70">
            <p id={`${id}-asked`}>{abandonText(fundSent)}</p>
            <div className="flex flex-wrap items-center gap-3">
              <Button variant="danger" size="sm" disabled={busy !== null} busy={busy === "abandon"} busyLabel="Closing…" onClick={() => void abandon()}>
                Abandon campaign
              </Button>
              <Button
                id={`${id}-keep`}
                aria-describedby={`${id}-asked`}
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  focusNext(`${id}-abandon`);
                  setConfirming(false);
                }}
              >
                Keep it
              </Button>
            </div>
          </div>
        ) : (
          <button
            id={`${id}-abandon`}
            type="button"
            disabled={busy !== null}
            onClick={() => {
              focusNext(`${id}-keep`);
              setConfirming(true);
            }}
            className="inline-flex min-h-11 items-center text-sm text-fail underline decoration-fail/40 underline-offset-4 hover:decoration-fail disabled:opacity-35 md:min-h-0"
          >
            Abandon this campaign instead
          </button>
        )
      ) : null}
    </div>
  );
}

/** What abandoning means, and why nothing can be in the escrow. */
export function abandonText(fundSent: boolean): string {
  const why = fundSent ? "the fund transaction sent earlier failed and can no longer land" : "no fund transaction was ever sent for it";
  return `Nothing is in this escrow: ${why}, and the escrow is read to confirm it is empty before anything changes. Abandoning closes the campaign and frees its place under your limits. It cannot be funded afterwards.`;
}
