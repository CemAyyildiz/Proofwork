import { fetchOrSay } from "@/lib/send-json";
import { throwIfExpired, TxExpiredError } from "./tx-window";

/** A refusal by one of the routes that move money, or an answer from one that cannot be read. */
export class MoneyCallError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** What the route let through of the error's details (`src/lib/http.ts`). */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "MoneyCallError";
  }
}

/** POST to a route that moves money. A success that cannot be read throws too: it must not pass for one that says nothing. */
export async function moneyCall<T = unknown>(path: string, body: unknown): Promise<T> {
  const res = await fetchOrSay(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  // A proxy or platform error page is HTML, not JSON: the status still says what happened.
  const json = (await res.json().catch(() => null)) as (T & { message?: unknown; details?: unknown }) | null;
  if (res.ok && json !== null) return json;
  throwIfExpired(json);
  const said = typeof json?.message === "string" ? json.message : res.ok ? "Proofwork's answer could not be read" : `request failed (${res.status})`;
  const details = json?.details;
  throw new MoneyCallError(said, res.status, typeof details === "object" && details !== null ? { ...details } : {});
}

const campaignRoute = (campaignId: string, route: string) => `/api/campaigns/${encodeURIComponent(campaignId)}/${route}`;

/** The funder's deploy, fund and abandon. */
export const escrowCall = <T = unknown>(campaignId: string, body: unknown) => moneyCall<T>(campaignRoute(campaignId, "escrow"), body);
/** The funder's approvals, releases and close. */
export const payoutsCall = <T = unknown>(campaignId: string, body: unknown) => moneyCall<T>(campaignRoute(campaignId, "payouts"), body);
/** The dispute resolver's return of what is left. */
export const remainderCall = <T = unknown>(campaignId: string, body: unknown) => moneyCall<T>(campaignRoute(campaignId, "remainder"), body);

/** What a failed call says about the step's transaction. */
export type MoneyAnswer =
  /** On chain and recorded. */
  | "done"
  /** Sent, by this request or another one, and not settled yet. */
  | "open"
  /** Stellar did not take it: it is over, and nothing was changed. */
  | "refused"
  /** Stopped before anything was sent. */
  | "not-sent"
  /** Nobody can tell from the answer: it may be on chain. */
  | "unknown";

/** Statuses these routes answer before they send anything: bad input, no session, not this wallet's campaign, no such step, rate limit. A 409 is not one of them. */
const BEFORE_SEND = new Set([400, 401, 403, 404, 429]);

const REASONS: Partial<Record<string, MoneyAnswer>> = { confirmed: "done", "in-progress": "open", unresolved: "open", signature: "refused", refused: "refused" };

export function answerOf(e: unknown): MoneyAnswer {
  if (e instanceof TxExpiredError) return "not-sent";
  if (!(e instanceof MoneyCallError)) return "unknown";
  const reason = e.details["reason"];
  const known = typeof reason === "string" ? REASONS[reason] : undefined;
  if (known) return known;
  return e.details["sent"] === false || BEFORE_SEND.has(e.status) ? "not-sent" : "unknown";
}

/** The submission ids an approve request finished on chain before it stopped. */
export function finishedOf(e: unknown): string[] {
  const finished = e instanceof MoneyCallError ? e.details["finished"] : undefined;
  return Array.isArray(finished) ? finished.filter((x): x is string => typeof x === "string") : [];
}
