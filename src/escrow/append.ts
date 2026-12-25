import { AppError } from "@/lib/errors";
import type { EscrowMilestone, MilestoneInput } from "./port";

/** The submission a milestone pays: the first word of its description. */
const submissionOf = (m: { description: string }) => m.description.split(" ", 1)[0] ?? "";

/**
 * Refuses a milestone for a submission the escrow already pays. The escrow
 * contract itself takes the same milestone twice, and an append whose reply
 * was lost, or whose effect a node behind the network did not show, is asked
 * for again. `held` must come from a read made just before the append.
 */
export function assertNotAppended(held: readonly EscrowMilestone[], wanted: readonly MilestoneInput[]): void {
  const twice = wanted.find((w) => held.some((h) => h.receiver === w.receiver && submissionOf(h) === submissionOf(w)));
  if (twice) {
    throw new AppError("CONFLICT", `${submissionOf(twice)} is already on the escrow, from an earlier try; press again to go on from there`);
  }
}
