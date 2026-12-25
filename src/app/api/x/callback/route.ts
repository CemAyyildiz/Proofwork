import { cookies } from "next/headers";
import { deviceOf, noCampaignPath, returnPath, startedFrom, type XOutcome, type XReturn } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { clientIp, redirectTo } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforce, limiters } from "@/lib/ratelimit";
import { readSession } from "@/lib/session";
import { callbackQuerySchema, failedOutcome, finishConnect, FLOW_COOKIE, flowCookieOptions, flowTarget, stateTarget } from "@/services/x-account";
import { getX } from "@/x";

export const runtime = "nodejs";

/**
 * X sends the contributor back here, by navigation, so every answer is a
 * redirect, never JSON. The flow cookie is cleared whatever happens next, so
 * the same callback opened again in that browser finds no flow state. That is
 * the only way a flow is spent: the server keeps no record of used flows, and
 * a concurrent or replayed request still carrying the cookie would reach X,
 * where the single-use authorization code stops it.
 */
export async function GET(req: Request): Promise<Response> {
  /** Back to where the flow started, or to the campaign list when nothing of ours says where that was. */
  const back = (target: XReturn | null, outcome: XOutcome): Response => {
    log.info("x connect ended", { from: startedFrom(target), outcome, device: deviceOf(req.headers.get("user-agent")) });
    return redirectTo(target ? returnPath(target, outcome) : noCampaignPath(outcome));
  };
  const parsed = callbackQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  // A query that fails the schema carries no usable state: the flow is refused.
  const query = parsed.success ? parsed.data : {};
  let flowToken: string | undefined;
  try {
    const jar = await cookies();
    flowToken = jar.get(FLOW_COOKIE)?.value;
    jar.set(FLOW_COOKIE, "", { ...flowCookieOptions(), maxAge: 0 });

    const session = await readSession();
    // With neither cookie the visit reaches neither X nor the database, so it is not counted:
    // people behind one address, each sent back to another browser, would use up each other's tries.
    if (flowToken !== undefined || session) await enforce(limiters.x, `x-callback:${clientIp(req)}:${session?.pk ?? "anon"}`);
    const user = await currentUser();
    const { slug, next, outcome } = await finishConnect({ pubkey: user?.pubkey ?? null, flowToken, query, x: getX() });
    return back(slug === null ? null : { slug, ...(next ? { next } : {}) }, outcome);
  } catch (e) {
    const outcome = failedOutcome("callback", e);
    let target: XReturn | null = null;
    try {
      target = flowTarget(flowToken) ?? stateTarget(query.state);
    } catch {
      // Checking a signature needs the environment too; if that is what failed, there is no campaign to name.
    }
    return back(target, outcome);
  }
}
