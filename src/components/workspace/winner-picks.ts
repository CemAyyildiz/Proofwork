import { isReadyToPay } from "@/domain/campaign-status";
import { ordinal } from "@/domain/prizes";
import { formatUsdc, shortKey } from "@/lib/format";
import type { BoardRow } from "./submissions-board";

/** Said right above the approve button: the server refuses to change a place, and nothing in the app undoes an approval. */
export const FINAL_PICKS = "A place cannot be changed after you approve it. The campaign can close only when every winner you approved is released.";

/** A pass the funder can still approve: no payout yet, or one that stopped half way. */
export const approvable = (r: Pick<BoardRow, "status" | "outcome" | "payoutStatus" | "barred">): boolean => isReadyToPay(r) && r.outcome === "PASS" && !r.barred;

/** One winner as the funder is about to approve it. */
export interface PickLine {
  submissionId: string;
  shortId: string;
  /** Null when the post was removed from X. */
  postUrl: string | null;
  place: string;
  prize: string;
  wallet: string;
  /** This place was given before and its payout stopped half way: approving finishes it. */
  started: boolean;
}

/** The place a row stands for: the one its payout already holds, else the one picked for it. */
export function placeOf(r: Pick<BoardRow, "submissionId" | "place">, picks: ReadonlyMap<string, number>): number | undefined {
  return r.place ?? picks.get(r.submissionId);
}

/** The winners an approval would cover, first place first. `rows` are the ones it may act on. */
export function pickLines(rows: readonly BoardRow[], picks: ReadonlyMap<string, number>, prizes: readonly string[]): PickLine[] {
  return rows
    .flatMap((r) => {
      const place = placeOf(r, picks);
      return place === undefined ? [] : [{ r, place }];
    })
    .sort((a, b) => a.place - b.place)
    .map(({ r, place }) => ({
      submissionId: r.submissionId,
      shortId: r.shortId,
      postUrl: r.postRemoved ? null : r.workUrl,
      place: ordinal(place),
      prize: formatUsdc(prizes[place - 1] ?? "0"),
      wallet: shortKey(r.contributor),
      started: r.payoutStatus !== null,
    }));
}

/** The picks whose rows are on screen. Returns the same map when none is hidden. */
export function shownPicks(picks: ReadonlyMap<string, number>, visible: readonly Pick<BoardRow, "submissionId">[]): ReadonlyMap<string, number> {
  const shown = new Set(visible.map((r) => r.submissionId));
  const kept = [...picks].filter(([id]) => shown.has(id));
  return kept.length === picks.size ? picks : new Map(kept);
}
