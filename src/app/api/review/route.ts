import { getLedger } from "@/escrow";
import { requireUser } from "@/lib/current-user";
import { AppError } from "@/lib/errors";
import { jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { holdsRoleAnywhere } from "@/services/auth";
import { decide, decideSchema } from "@/services/review";

export const runtime = "nodejs";
/** The most Vercel Hobby allows; see MONEY_ROUTE_MAX_DURATION_S in src/lib/duration.ts. */
export const maxDuration = 300;

export const POST = jsonRoute(decideSchema, async (input) => {
  const user = await requireUser();
  // Every well-formed request is counted per session wallet, before the role check.
  await enforce(limiters.review, `review:${user.pubkey}`);
  // A wallet with no reviewer grant anywhere is refused here, before the submission is
  // looked up. Whether a grant covers this submission's campaign is `decide`'s to check:
  // `user.roles` holds global grants only, and a campaign-scoped reviewer must get through.
  if (!user.roles.has("reviewer") && !(await holdsRoleAnywhere(user.pubkey, "reviewer"))) throw AppError.forbidden("requires reviewer role");
  const d = await decide(input, user, getLedger());
  return { id: d.id, outcome: d.outcome, reasonCode: d.reasonCode, txHash: d.txHash, ledgerKey: d.ledgerKey };
});
