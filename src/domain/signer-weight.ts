import { z } from "zod";

/** The part of a Horizon account body that says how much weight its signatures need. */
export const thresholdsSchema = z.object({ low_threshold: z.number(), med_threshold: z.number() });

/** Both a contract call and a trustline need the medium threshold, and any transaction the low one. A threshold of 0 still takes a signature. */
export function neededWeight(t: z.infer<typeof thresholdsSchema>): number {
  return Math.max(1, t.low_threshold, t.med_threshold);
}
