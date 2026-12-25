"use client";

import { useId, useState } from "react";
import { answerOf, MoneyCallError, remainderCall } from "@/components/money-call";
import { SIGN_WITHIN } from "@/components/tx-window";
import { Button } from "@/components/ui/button";
import { HashChip } from "@/components/ui/hash-chip";
import { Pill } from "@/components/ui/pill";
import { useFocusNext } from "@/components/use-focus-next";
import { useSaid } from "@/components/use-form-error";
import { describeStop, type Notice, type PreparedStep, type StepEnd, type StepStop, walletStep } from "@/components/wallet-step";
import { publicEnv } from "@/config/public-env";
import { formatUsdc } from "@/lib/format";
import { walletErrorMessage } from "@/wallet/errors";
import { signTransaction } from "@/wallet/kit";

/** What the server prepared: the unsigned return, with the amount and receiver it read from chain. */
export interface PreparedReturn extends PreparedStep {
  amount: string;
  funder: string;
}

/** The fresh prepare read another amount or funder than the panel shows: nothing was signed. */
interface Changed {
  kind: "changed";
  prepared: PreparedReturn;
}

/** The line for a fresh prepare whose figures differ from the ones the resolver confirmed. */
export const CHANGED_NOTICE = "The escrow changed since this was shown. Check the amount and receiver, then press Sign and return again. Nothing was signed.";

/**
 * Prepare again, then sign and submit. Trustless Work's transaction expires
 * about 2 minutes after it is built, so it is built right before the wallet
 * asks, not when the panel opened. The wallet signs only figures the panel
 * already showed: different ones stop here.
 */
export async function returnRemainder(
  shown: Pick<PreparedReturn, "amount" | "funder">,
  deps: {
    prepare: () => Promise<PreparedReturn>;
    sign: (unsignedXdr: string) => Promise<string>;
    submit: (op: { opId: string; signedXdr: string }) => Promise<{ txHash: string }>;
  },
): Promise<StepEnd<{ txHash: string }> | Changed> {
  let changed: Changed | undefined;
  const end = await walletStep({
    ...deps,
    beforeSign: (fresh: PreparedReturn) => {
      if (fresh.amount === shown.amount && fresh.funder === shown.funder) return true;
      changed = { kind: "changed", prepared: fresh };
      return false;
    },
  });
  return changed ?? end;
}

/** The line shown for a press that returned nothing. */
export function describeReturn(end: StepStop | Changed): Notice {
  return end.kind === "changed" ? { tone: "fail", text: CHANGED_NOTICE } : describeStop(end, "return");
}

/**
 * Whether the panel goes back to its first button. "Sign and return" builds a
 * fresh transaction on every press, so the confirm panel stays with its
 * figures for anything that sent nothing. Only a return that may be on its way
 * starts over.
 */
export function startsOver(end: StepStop | Changed): boolean {
  return end.kind === "unknown" || end.kind === "open";
}

/**
 * "Return remainder" for the campaign's dispute resolver. The server reads
 * the balance and the funder from chain and builds the one transfer; this
 * shows both before the wallet is asked, then signs in the resolver's own
 * wallet. The page is not reloaded after a return: the row would leave the
 * list, so the outcome stays here.
 */
export function RemainderReturn({ campaignId, resolver }: { campaignId: string; resolver: string }) {
  const [phase, setPhase] = useState<"idle" | "preparing" | "confirm" | "signing">("idle");
  const [prepared, setPrepared] = useState<PreparedReturn | null>(null);
  const [notice, setNotice] = useSaid<Notice>();
  /** Null as the amount: an earlier press returned it, and the panel never showed how much. */
  const [done, setDone] = useState<{ txHash: string | null; amount: string | null } | null>(null);
  const focusNext = useFocusNext();
  const id = useId();

  const prepareCall = () => remainderCall<PreparedReturn>(campaignId, { action: "prepare" });

  async function prepare() {
    setPhase("preparing");
    setNotice(null);
    try {
      setPrepared(await prepareCall());
      focusNext(`${id}-cancel`);
      setPhase("confirm");
    } catch (e) {
      const answer = answerOf(e);
      if (answer === "done") return showDone(e instanceof MoneyCallError ? e.details : {}, null);
      setNotice(describeStop({ kind: answer === "open" ? "open" : "not-prepared", message: walletErrorMessage(e) }, "return"));
      setPhase("idle");
    }
  }

  function showDone(details: Record<string, unknown>, amount: string | null) {
    const txHash = details["txHash"];
    setDone({ txHash: typeof txHash === "string" ? txHash : null, amount });
  }

  async function signAndReturn(shown: PreparedReturn) {
    setPhase("signing");
    setNotice(null);
    const end = await returnRemainder(shown, {
      prepare: prepareCall,
      sign: (xdr) => signTransaction(resolver, xdr),
      submit: (op) => remainderCall<{ txHash: string }>(campaignId, { action: "submit", ...op }),
    });
    if (end.kind === "done") return showDone({ txHash: end.result.txHash }, shown.amount);
    if (end.kind === "recorded") return showDone(end.details, shown.amount);
    if (end.kind === "nothing") return setPhase("idle");
    setNotice(describeReturn(end));
    setPhase(startsOver(end) ? "idle" : "confirm");
    if (startsOver(end)) setPrepared(null);
    else if (end.kind === "changed") setPrepared(end.prepared);
  }

  if (done) {
    return (
      <div role="status" className="space-y-2.5">
        <Pill tone="pass">Settled</Pill>
        <p className="text-sm text-white/65">
          {done.amount === null ? "The remainder was returned to the funder." : `${formatUsdc(done.amount)} returned to the funder, less the Trustless Work protocol fee.`}
        </p>
        {done.txHash ? <HashChip value={done.txHash} href={publicEnv.explorerTxUrl(done.txHash)} /> : null}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {prepared && (phase === "confirm" || phase === "signing") ? (
        <div className="rounded-[22px] bg-white/[0.04] p-5">
          <div id={`${id}-asked`}>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              <span className="font-display text-[44px] leading-none text-accent" style={{ fontVariationSettings: `"wdth" 62, "wght" 900` }}>
                {formatUsdc(prepared.amount)}
              </span>
              <span aria-hidden="true" className="text-white/60">
                →
              </span>
              <span className="sr-only">to</span>
              <HashChip value={prepared.funder} head={4} tail={4} href={publicEnv.explorerAccountUrl(prepared.funder)} />
              <span className="text-white/55">(the funder)</span>
            </p>
            <p className="mt-3 text-[13px] leading-relaxed text-white/60">
              The whole escrow balance, read from Stellar just now, goes to the wallet that funded the campaign, less the Trustless
              Work protocol fee. Your wallet shows the transaction before you sign.
            </p>
          </div>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button size="sm" busy={phase === "signing"} busyLabel={SIGN_WITHIN} onClick={() => void signAndReturn(prepared)}>
              Sign and return
            </Button>
            <Button
              id={`${id}-cancel`}
              aria-describedby={`${id}-asked`}
              size="sm"
              variant="secondary"
              disabled={phase === "signing"}
              onClick={() => {
                focusNext(`${id}-return`);
                setPhase("idle");
                setPrepared(null);
                setNotice(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button id={`${id}-return`} size="sm" busy={phase === "preparing"} busyLabel="Reading the escrow…" onClick={() => void prepare()}>
          Return remainder
        </Button>
      )}
      {notice ? (
        <p role={notice.tone === "fail" ? "alert" : "status"} className={notice.tone === "fail" ? "text-sm text-fail" : "text-sm text-white/60"}>
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
