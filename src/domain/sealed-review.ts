import { z } from "zod";
import type { SealedReview } from "@/db/schema";
import { evaluate, reasonCodeSchema, RUBRIC_VERSION, signalsSchema, validateReason } from "./rubric";

export const sealedAssessmentSchema = z
  .object({
    v: z.literal(1),
    roundId: z.string().regex(/^[1-9]\d*$/),
    campaignId: z.string().min(1),
    submissionId: z.string().min(1),
    rubric: z.literal(RUBRIC_VERSION),
    reviewer: z.string().min(1),
    signals: signalsSchema,
    reasonCode: reasonCodeSchema,
    note: z.string().trim().min(3).max(1000),
  })
  .superRefine((value, ctx) => {
    const reason = validateReason(value.signals, value.reasonCode);
    if (!reason.ok) ctx.addIssue({ code: "custom", path: ["reasonCode"], message: reason.message });
  });

export type SealedAssessment = z.infer<typeof sealedAssessmentSchema>;

/** Fixed field order: these exact bytes are timelock-encrypted by the SDK. */
export function sealedAssessmentJson(value: SealedAssessment): string {
  const parsed = sealedAssessmentSchema.parse(value);
  return JSON.stringify({
    v: parsed.v,
    roundId: parsed.roundId,
    campaignId: parsed.campaignId,
    submissionId: parsed.submissionId,
    rubric: parsed.rubric,
    reviewer: parsed.reviewer,
    signals: parsed.signals,
    reasonCode: parsed.reasonCode,
    note: parsed.note,
  });
}

export function parseSealedAssessment(json: string): SealedAssessment {
  return sealedAssessmentSchema.parse(JSON.parse(json));
}

export function assessmentOutcome(value: Pick<SealedAssessment, "signals">): "PASS" | "FAIL" {
  return evaluate(value.signals).outcome;
}

export function assessmentsAgree(left: SealedAssessment, right: SealedAssessment): boolean {
  return assessmentOutcome(left) === assessmentOutcome(right);
}

/** How long after the deadline a founder-sealed submission without a round still waits for one. Only the campaign's creator can open it, so skipping it must not pay off at once. */
export const SEALED_GRACE_MS = 7 * 24 * 60 * 60_000;

/**
 * Whether an undecided submission of a founder-sealed campaign can no longer
 * be judged, so that it stops holding up the places and the close. A
 * submission gets one round only. After the campaign's deadline it is over
 * when that round expired, was never opened before its commit deadline, or
 * was open and nobody revealed in time; with no round at all, once the grace
 * period has passed. It does not ask whether the feature is switched on.
 */
export function sealedReviewLapsed(deadlineAt: Date, round: Pick<SealedReview, "status" | "commitDeadline" | "revealDeadline"> | null, now: Date): boolean {
  const passed = (d: Date) => d.getTime() <= now.getTime();
  if (!passed(deadlineAt)) return false;
  if (round === null) return now.getTime() - deadlineAt.getTime() >= SEALED_GRACE_MS;
  switch (round.status) {
    case "expired":
      return true;
    case "draft":
      return passed(round.commitDeadline);
    case "open":
      return passed(round.revealDeadline);
    default:
      return false;
  }
}
