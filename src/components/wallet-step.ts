import { capital, clause } from "@/lib/format";
import { NoAnswerError } from "@/lib/send-json";
import { signedOut } from "@/lib/signed-out";
import { isSignatureRejection, walletErrorMessage } from "@/wallet/errors";
import { answerOf, MoneyCallError } from "./money-call";

/** A transaction the server prepared for the wallet to sign. */
export interface PreparedStep {
  opId: string;
  unsignedXdr: string;
}

/** Why a step did not finish. Only `cancelled` and `not-sent` mean that nothing went out. */
export type StepStop =
  | { kind: "cancelled" }
  | {
      /**
       * `not-prepared`: the server would not build it. An earlier press may have sent one, so nothing is said about that.
       * `not-sent`: the wallet failed, or the server stopped it before it was sent.
       * `refused`: Stellar did not take it; the message says why, or that nothing was changed.
       * `open`: it was sent, now or by an earlier press, and is not settled; the message says what to do.
       * `unknown`: it was handed over, and the answer was lost or an error; it may be on chain.
       */
      kind: "not-prepared" | "not-sent" | "refused" | "open" | "unknown";
      message: string;
      /** The request got no answer at all. */
      noAnswer?: true;
    };

export type StepEnd<R> =
  | { kind: "done"; result: R }
  /** The server found it on chain, from an earlier press: `details` names its transaction. */
  | { kind: "recorded"; details: Record<string, unknown> }
  /** The server had nothing to build, or the page took it back. */
  | { kind: "nothing" }
  | StepStop;

function stopped(e: unknown, at: "prepare" | "submit"): StepEnd<never> {
  const message = walletErrorMessage(e);
  const answer = answerOf(e);
  if (answer === "done" && e instanceof MoneyCallError) return { kind: "recorded", details: e.details };
  if (answer === "open" || answer === "refused") return { kind: answer, message };
  if (at === "submit" && answer === "not-sent") return { kind: "not-sent", message };
  return { kind: at === "prepare" ? "not-prepared" : "unknown", message, ...(e instanceof NoAnswerError ? { noAnswer: true as const } : {}) };
}

/**
 * One step a wallet signs: prepare, sign, submit. It never throws. A cancel is
 * read only from the signing itself; a server answer is never taken for one,
 * whatever its text says. `beforeSign` sees what was prepared before the
 * wallet is asked, and false signs nothing.
 */
export async function walletStep<P extends PreparedStep, R>(deps: {
  prepare: () => Promise<P | null>;
  beforeSign?: (op: P) => boolean;
  sign: (unsignedXdr: string) => Promise<string>;
  submit: (op: { opId: string; signedXdr: string }) => Promise<R>;
}): Promise<StepEnd<R>> {
  let op: P | null;
  try {
    op = await deps.prepare();
  } catch (e) {
    return stopped(e, "prepare");
  }
  if (!op || deps.beforeSign?.(op) === false) return { kind: "nothing" };
  let signedXdr: string;
  try {
    signedXdr = await deps.sign(op.unsignedXdr);
  } catch (e) {
    return isSignatureRejection(e) ? { kind: "cancelled" } : { kind: "not-sent", message: walletErrorMessage(e) };
  }
  try {
    return { kind: "done", result: await deps.submit({ opId: op.opId, signedXdr }) };
  } catch (e) {
    return stopped(e, "submit");
  }
}

export const CANCELLED = "Signature cancelled in your wallet";

export interface Notice {
  tone: "muted" | "fail";
  text: string;
}

/** The line for a step that did not finish. `step` is the noun the page uses for it: "fund", "close", "return". */
export function describeStop(stop: StepStop, step: string): Notice {
  switch (stop.kind) {
    case "cancelled":
      return { tone: "muted", text: `${CANCELLED}. Nothing was sent.` };
    case "not-prepared":
      return { tone: "fail", text: `${capital(step)} not prepared: ${clause(stop.message)}.` };
    case "not-sent":
      return { tone: "fail", text: `${clause(stop.message)}. Nothing was sent.` };
    case "refused":
      return { tone: "fail", text: `${capital(clause(stop.message))}.` };
    case "open":
      return { tone: "muted", text: `${capital(clause(stop.message))}.` };
    case "unknown":
      return { tone: "fail", text: `The ${step} may have reached the chain; refresh to see (${stop.message}).` };
  }
}

/** Whether the page is out of date after this, for the reasons `makesStale` in src/lib/send-json.ts gives. */
export function isStale(end: StepEnd<unknown>): boolean {
  return end.kind !== "cancelled" && !("noAnswer" in end) && !signedOut.get();
}
