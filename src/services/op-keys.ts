/**
 * Idempotency key parts for a prize's escrow ops. Shared by whatever writes
 * them and looks them up again, so the two cannot drift. No "server-only":
 * scripts import it.
 */
export function deliverKeyParts(campaignId: string, submissionId: string): Array<string | number> {
  return ["deliver", campaignId, submissionId];
}

export function approveKeyParts(campaignId: string, submissionId: string): Array<string | number> {
  return ["approve", campaignId, submissionId];
}

export function releaseKeyParts(campaignId: string, milestoneIndex: number): Array<string | number> {
  return ["release", campaignId, milestoneIndex];
}
