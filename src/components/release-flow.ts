import { clause } from "@/lib/format";
import { CANCELLED, type PreparedStep, type StepStop, walletStep } from "./wallet-step";

/** A release transaction the server prepared for one of the selected payouts. */
export type PreparedRelease = PreparedStep;

export interface ReleasedPayout {
  milestoneIndex: number;
  txHash: string;
}

export interface ReleaseResult {
  /** Every selected payout known to be on chain, in order, with its tx hash: sent in this run, or found there by it. */
  released: ReleasedPayout[];
  /** Selected payouts that this run did not send because it stopped. */
  unsent: number;
  stop: StepStop | null;
}

export interface ReleaseDeps {
  submissionIds: string[];
  /** The server's next release among the selection, or null when none is left. */
  prepare: (submissionIds: string[]) => Promise<PreparedRelease | null>;
  sign: (unsignedXdr: string) => Promise<string>;
  submit: (op: { opId: string; signedXdr: string }) => Promise<ReleasedPayout>;
  /** Called before the wallet is asked for the n-th of `total` signatures. */
  onProgress?: (n: number, total: number) => void;
}

/** The payout a server's "already confirmed" names, or null when it names none. */
function named(details: Record<string, unknown>): ReleasedPayout | null {
  const { txHash, milestoneIndex } = details;
  return typeof txHash === "string" && typeof milestoneIndex === "number" ? { txHash, milestoneIndex } : null;
}

/**
 * Releases the selected payouts one transaction at a time: each envelope
 * carries the funder account's sequence number, so the next is prepared only
 * after the last one is confirmed. A payout the server finds on chain, because
 * an earlier press sent it and its answer was lost, counts as released and the
 * run goes on. Anything else that stops a step stops the run.
 */
export async function releaseSelected({ submissionIds, prepare, sign, submit, onProgress }: ReleaseDeps): Promise<ReleaseResult> {
  const selection = [...new Set(submissionIds)];
  const total = selection.length;
  const released: ReleasedPayout[] = [];
  const stopped = (stop: StepStop): ReleaseResult => ({
    released,
    // The payout that was sent and is not settled is neither released nor unsent.
    unsent: total - released.length - (stop.kind === "open" || stop.kind === "unknown" ? 1 : 0),
    stop,
  });

  // Each round takes one payout out of the selection, so `total` rounds are enough.
  for (let round = 0; round < total; round++) {
    const end = await walletStep({
      prepare: () => prepare(selection),
      beforeSign: () => (onProgress?.(released.length + 1, total), true),
      sign,
      submit,
    });
    if (end.kind === "nothing") break;
    if (end.kind !== "done" && end.kind !== "recorded") return stopped(end);
    const payout = end.kind === "done" ? end.result : named(end.details);
    if (!payout || released.some((r) => r.txHash === payout.txHash)) return stopped({ kind: "not-prepared", message: "release already confirmed" });
    released.push(payout);
  }
  return { released, unsent: 0, stop: null };
}

export interface ReleaseOutcome {
  tone: "ok" | "muted" | "fail";
  /** "1 of 3 released": shown before the released tx links. Null when nothing was released. */
  headline: string | null;
  /** What did not happen, and why. Empty when every selected payout was released. */
  detail: string;
}

/** The funder-facing outcome of a release run over `total` selected payouts. */
export function describeRelease(result: ReleaseResult, total: number): ReleaseOutcome {
  const done = result.released.length;
  const headline = done > 0 ? `${done} of ${total} released` : null;
  const stop = result.stop;
  const left = (what: string) => (result.unsent > 0 ? ` ${result.unsent} ${what}.` : "");

  if (!stop) {
    const skipped = total - done;
    if (skipped === 0) return { tone: "ok", headline, detail: "" };
    if (done === 0) {
      const what = total === 1 ? "The selected payout can't be released" : `None of the ${total} selected payouts can be released`;
      return { tone: "muted", headline, detail: `${what} (not approved, already paid or not in this campaign).` };
    }
    return { tone: "ok", headline, detail: `${skipped} not releasable (not approved, already paid or not in this campaign).` };
  }

  switch (stop.kind) {
    case "cancelled":
      return { tone: "muted", headline, detail: done === 0 ? `${CANCELLED}. Nothing was sent.` : `${CANCELLED};${left("not sent")}` };
    case "not-sent":
      return { tone: "fail", headline, detail: `Release stopped: ${clause(stop.message)}.${done === 0 ? " Nothing was sent." : left("not sent")}` };
    case "not-prepared":
    case "refused":
      return { tone: "fail", headline, detail: `Release stopped: ${clause(stop.message)}.${done === 0 ? "" : left("not released")}` };
    case "open":
      return { tone: "muted", headline, detail: `Payout ${done + 1} of ${total} is not confirmed yet: ${clause(stop.message)}.${left("not sent")}` };
    case "unknown":
      return { tone: "fail", headline, detail: `Payout ${done + 1} of ${total} may have reached the chain; refresh to see (${stop.message}).${left("not sent")}` };
  }
}
