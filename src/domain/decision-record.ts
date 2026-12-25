import { z } from "zod";
import { SIGNALS } from "./rubric";

const recordSchema = z.object({
  submission: z.string(),
  campaign: z.string(),
  reviewer: z.string(),
  outcome: z.string(),
  reason: z.string(),
  signals: z.record(z.string(), z.boolean()),
  appealOf: z.string().nullable(),
  decidedAt: z.string(),
});

/** What a page shows about a decision, from the database's own columns. */
export interface ShownDecision {
  submission: string;
  campaign: string;
  reviewer: string;
  outcome: string;
  reason: string;
  signals: Record<string, boolean>;
  /** Hash of the decision this one re-reviews, or null. */
  appealOf: string | null;
  decidedAt: Date;
}

/**
 * The shown values that differ from the hashed record, in words. The hash
 * covers the record alone, so a changed column would otherwise stand beside a
 * green check. A record that cannot be read vouches for nothing: `["everything"]`.
 */
export function differsFromRecord(canonicalJson: string, shown: ShownDecision): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(canonicalJson);
  } catch {
    return ["everything"];
  }
  const r = recordSchema.safeParse(parsed);
  if (!r.success) return ["everything"];
  const rec = r.data;
  const differs: Array<[words: string, yes: boolean]> = [
    ["submission", rec.submission !== shown.submission],
    ["campaign", rec.campaign !== shown.campaign],
    ["outcome", rec.outcome !== shown.outcome],
    ["reason", rec.reason !== shown.reason],
    ["answers", SIGNALS.some((s) => rec.signals[s.id] !== shown.signals[s.id])],
    ["reviewer", rec.reviewer !== shown.reviewer],
    ["earlier decision", rec.appealOf !== shown.appealOf],
    ["time", new Date(rec.decidedAt).getTime() !== shown.decidedAt.getTime()],
  ];
  return differs.filter(([, yes]) => yes).map(([words]) => words);
}
