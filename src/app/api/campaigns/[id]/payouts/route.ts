import { z } from "zod";
import { getEscrow } from "@/escrow";
import { requireUser } from "@/lib/current-user";
import { AppError } from "@/lib/errors";
import { jsonRoute, parseRouteId } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { canManageCampaign } from "@/services/access";
import { getCampaignById } from "@/services/campaign";
import { MAX_PLACES } from "@/domain/prizes";
import { approveForPayout, approveWinners, confirmClose, confirmReleaseOp, prepareClose, prepareReleaseOp } from "@/services/payout";

export const runtime = "nodejs";
/** The most Vercel Hobby allows; see MONEY_ROUTE_MAX_DURATION_S in src/lib/duration.ts. */
export const maxDuration = 300;

const submissionIds = z
  .array(z.string().min(1).max(64))
  .min(1)
  .max(50)
  // A repeated id would be approved or released twice in one request; refuse rather than dedupe.
  .refine((ids) => new Set(ids).size === ids.length, "duplicate submission id");

/**
 * A winner campaign's places, one per submission. A place out of range for
 * the campaign, or given twice, is the service's to refuse: it knows the
 * prize list and answers a reused place as a conflict.
 */
const winners = z
  .array(z.object({ submissionId: z.string().min(1).max(64), place: z.number().int().min(1).max(MAX_PLACES) }))
  .min(1)
  .max(MAX_PLACES)
  .refine((ws) => new Set(ws.map((w) => w.submissionId)).size === ws.length, "duplicate submission id");

const schema = z.discriminatedUnion("action", [
  // Per-post campaigns approve submissions; winner campaigns give places. Exactly one of the two.
  z
    // `dryRun` checks the whole selection, any size, and writes nothing: the funder page asks it before approving in chunks.
    .object({ action: z.literal("approve"), submissionIds: submissionIds.optional(), winners: winners.optional(), dryRun: z.boolean().optional() })
    .refine((b) => (b.submissionIds === undefined) !== (b.winners === undefined), "send either submissionIds or winners"),
  // A release is built only for the submissions the funder selected; a close takes none.
  z.discriminatedUnion("kind", [
    z.object({ action: z.literal("prepare"), kind: z.literal("release"), submissionIds }),
    z.object({ action: z.literal("prepare"), kind: z.literal("close") }),
  ]),
  z.object({ action: z.literal("submit"), kind: z.enum(["release", "close"]), opId: z.string().min(1).max(64), signedXdr: z.string().min(1).max(20_000) }),
]);

/**
 * Final approval and release, for the campaign's owner with the funder role
 * or, without it, for the owner of a funded campaign (`canManageCampaign`):
 * a funder whose access was revoked can still pay out what it already funded.
 * A close needs no role: it brings money back, also what somebody sent to an
 * escrow that was never funded. Every service below checks ownership again.
 * Create, deploy and fund keep the role gate.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id: rawId } = await ctx.params;
  return jsonRoute(schema, async (input) => {
    const id = parseRouteId(rawId);
    const user = await requireUser(id);
    await (input.action === "prepare" ? enforce(limiters.payoutPrepare, `payout-prepare:${user.pubkey}`) : enforce(limiters.payout, `payout:${user.pubkey}`));
    const c = await getCampaignById(id);
    if (!c) throw AppError.notFound("campaign");
    const rewardAction = input.action === "approve" || (input.action === "prepare" && input.kind === "release") || (input.action === "submit" && input.kind === "release");
    if (rewardAction && c.founderSealedReview) {
      if (!c.releaseSignerPubkey || user.pubkey !== c.releaseSignerPubkey) {
        throw AppError.forbidden("founder-sealed rewards require the configured founder wallet");
      }
    } else if (c.funderPubkey !== user.pubkey) {
      throw AppError.forbidden("not the funder of this campaign");
    } else if (rewardAction && !canManageCampaign(c, user)) {
      throw AppError.forbidden("requires funder role");
    }
    const escrow = getEscrow();
    switch (input.action) {
      case "approve": {
        const { winners: picks, submissionIds = [], dryRun = false } = input;
        await enforce(limiters.payoutPosts, `payout-posts:${user.pubkey}`, undefined, (picks ?? submissionIds).length);
        return picks
          ? approveWinners(id, picks, user, escrow, undefined, undefined, { dryRun })
          : approveForPayout(id, submissionIds, user, escrow, undefined, undefined, { dryRun });
      }
      case "prepare":
        return input.kind === "close" ? { ops: [await prepareClose(id, user, escrow)] } : { ops: await prepareReleaseOp(id, input.submissionIds, user, escrow) };
      case "submit": {
        const args = { campaignId: id, opId: input.opId, signedXdr: input.signedXdr };
        return input.kind === "close" ? confirmClose(args, user, escrow) : confirmReleaseOp(args, user, escrow);
      }
    }
  })(req);
}
