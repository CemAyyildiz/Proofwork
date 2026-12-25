import { z } from "zod";
import { funderLimits, pinnedDisputeResolver } from "@/config/env";
import { getEscrow, getPlatformKeys } from "@/escrow";
import { requireUser } from "@/lib/current-user";
import { AppError } from "@/lib/errors";
import { jsonRoute, parseRouteId } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { abandonCampaign, confirmDeploy, confirmFund, deploySubmitted, fundToLookUp, getCampaignById, horizonFunderAccountReader, prepareDeploy, prepareFund, type FunderAccountReader } from "@/services/campaign";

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

/**
 * A prepare for an owner without the funder role: it finds what was sent, and
 * hands the wallet nothing new to sign. The wallet is read once nothing was
 * found and a transaction would be built next, so it reads as empty here and
 * that refusal is said as what it is.
 */
async function lookUpOnly<T>(kind: "deploy" | "fund", prepare: (account: FunderAccountReader) => Promise<T>): Promise<T> {
  let notFound = false;
  try {
    return await prepare(async () => {
      notFound = true;
      return { kind: "no-account" };
    });
  } catch (e) {
    if (!notFound) throw e;
    throw AppError.forbidden(`the ${kind} transaction sent earlier has not gone through, and a new one needs funder access, which this wallet no longer has`);
  }
}

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const { id: rawId } = await ctx.params;
  return jsonRoute(schema, async (input) => {
    const id = parseRouteId(rawId);
    const user = await requireUser(id);
    // Every action reads the escrow or Horizon, so each is counted per wallet, under its own key.
    await enforce(limiters.escrowPrepare, `escrow-${input.action}:${user.pubkey}`);
    // A new deploy or fund puts new money in, so it needs the funder role. An
    // owner who lost the role can still have one that was sent looked up, which
    // preparing does, since the budget may be in the escrow with the campaign
    // not marked funded; and abandon a campaign that was never funded, which
    // takes nothing from the wallet. Anybody else gets one and the same answer,
    // whatever became of the campaign. The services check ownership again.
    const mayStart = user.roles.has("funder");
    const own = mayStart ? undefined : await getCampaignById(id);
    const mayFinish = own?.funderPubkey === user.pubkey && (input.action === "abandon" || (input.action === "prepare" && (await (input.kind === "deploy" ? deploySubmitted(id) : fundToLookUp(own, getEscrow())))));
    if (!mayStart && !mayFinish) throw AppError.forbidden("requires funder role");
    const escrow = getEscrow();
    if (input.action === "abandon") {
      // The escrow is read first and must be empty; nothing is signed or sent.
      const c = await abandonCampaign(id, user, escrow);
      return { closedAt: c.closedAt };
    }
    const keys = getPlatformKeys();
    const actor = { pubkey: user.pubkey, platformAdmin: keys.admin, platformOps: keys.ops, pinnedDisputeResolver: pinnedDisputeResolver() };
    if (input.action === "prepare") {
      // The caps and the wallet are checked where a transaction is built: a fund that already
      // reached the network is reconciled first and never meets the wallet check.
      const { kind } = input;
      const prepare = (account: FunderAccountReader) => (kind === "deploy" ? prepareDeploy : prepareFund)(id, actor, escrow, { limits: funderLimits(), account });
      return mayStart ? prepare(horizonFunderAccountReader()) : lookUpOnly(kind, prepare);
    }
    const args = { campaignId: id, opId: input.opId, signedXdr: input.signedXdr };
    // The caps are met a second time here, before the signed transaction is sent: one prepared while
    // the funder was under them is refused if other deploys have used them up since.
    return (input.kind === "deploy" ? confirmDeploy : confirmFund)(args, actor, escrow, funderLimits());
  })(req);
}
