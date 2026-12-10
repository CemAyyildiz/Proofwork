import { z } from "zod";
import { funderLimits } from "@/config/env";
import { getEscrow, getPlatformKeys } from "@/escrow";
import { requireUser } from "@/lib/current-user";
import { AppError } from "@/lib/errors";
import { jsonRoute, parseRouteId } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { abandonCampaign, confirmDeploy, confirmFund, fundSubmitted, horizonFunderAccountReader, prepareDeploy, prepareFund } from "@/services/campaign";

export const runtime = "nodejs";
/** The most Vercel Hobby allows; see MONEY_ROUTE_MAX_DURATION_S in src/lib/duration.ts. */
export const maxDuration = 300;

/**
 * Funder-side escrow operations. `prepare` returns an unsigned XDR for the
 * wallet; `submit` takes the signed XDR back and confirms it on-chain.
 * `abandon` closes a campaign whose escrow was deployed and never funded,
 * after reading that the escrow is empty; it signs and sends nothing.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("prepare"), kind: z.enum(["deploy", "fund"]) }),
  z.object({ action: z.literal("submit"), kind: z.enum(["deploy", "fund"]), opId: z.string().min(1).max(64), signedXdr: z.string().min(1).max(20_000) }),
  z.object({ action: z.literal("abandon") }),
]);

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const { id: rawId } = await ctx.params;
  return jsonRoute(schema, async (input) => {
    const id = parseRouteId(rawId);
    const user = await requireUser(id);
    // Every action reads the escrow or Horizon, so each is counted per wallet, under its own key.
    await enforce(limiters.escrowPrepare, `escrow-${input.action}:${user.pubkey}`);
    // Deploy and a first fund put new money in, so they need the funder role.
    // A fund already sent to the network is different: the budget may be in
    // the escrow with the campaign not yet marked funded, and its owner must
    // be able to reconcile that after losing the role. A rebuilt fund is back
    // at `intent`, so it cannot be submitted without the role either. The
    // services check ownership.
    const reconcilingFund = input.action !== "abandon" && input.kind === "fund" && (await fundSubmitted(id));
    if (!user.roles.has("funder") && !reconcilingFund) throw AppError.forbidden("requires funder role");
    const escrow = getEscrow();
    if (input.action === "abandon") {
      // The escrow is read first and must be empty; nothing is signed or sent.
      const c = await abandonCampaign(id, user, escrow);
      return { closedAt: c.closedAt };
    }
    const keys = getPlatformKeys();
    const actor = { pubkey: user.pubkey, platformAdmin: keys.admin, platformOps: keys.ops };
    if (input.action === "prepare") {
      // The caps and the wallet are checked where a transaction is built: a fund that already
      // reached the network is reconciled first and never meets the wallet check.
      const account = horizonFunderAccountReader();
      return input.kind === "deploy"
        ? prepareDeploy(id, actor, escrow, { limits: funderLimits(), account })
        : prepareFund(id, actor, escrow, account);
    }
    const args = { campaignId: id, opId: input.opId, signedXdr: input.signedXdr };
    // A deploy meets the caps a second time here, before its signed transaction is sent: one prepared
    // while the funder was under the caps is refused if other deploys have used them up since.
    return input.kind === "deploy" ? confirmDeploy(args, actor, escrow, funderLimits()) : confirmFund(args, actor, escrow);
  })(req);
}
