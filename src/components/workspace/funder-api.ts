import { throwIfExpired } from "@/components/tx-window";
import { fetchOrSay } from "@/lib/send-json";

/** A refused payouts call: the server's message, and the submission ids an approve finished on chain before it stopped. */
export class PayoutsError extends Error {
  constructor(
    message: string,
    readonly finished: string[],
  ) {
    super(message);
    this.name = "PayoutsError";
  }
}

function finishedOf(json: { details?: unknown }): string[] {
  const details = json.details;
  const finished = typeof details === "object" && details !== null && "finished" in details ? details.finished : undefined;
  return Array.isArray(finished) ? finished.filter((x): x is string => typeof x === "string") : [];
}

/** POST to the campaign's payouts route; a non-2xx answer throws the server's message as a PayoutsError. */
export async function payoutsCall<T = unknown>(campaignId: string, body: unknown): Promise<T> {
  const res = await fetchOrSay(`/api/campaigns/${encodeURIComponent(campaignId)}/payouts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { message?: string; details?: unknown };
  if (!res.ok) throwIfExpired(json);
  if (!res.ok) throw new PayoutsError(json.message ?? `request failed (${res.status})`, finishedOf(json));
  return json;
}
