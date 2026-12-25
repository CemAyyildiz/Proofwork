import { cookies } from "next/headers";
import { db } from "@/db/client";
import { deviceOf, noCampaignPath, returnPath, startedFrom, xReturn, type XOutcome } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { clientIp, redirectTo } from "@/lib/http";
import { log } from "@/lib/logger";
import { enforce, limiters } from "@/lib/ratelimit";
import { readSession } from "@/lib/session";
import { blockState } from "@/services/moderation";
import { connectQuerySchema, failedOutcome, FLOW_COOKIE, flowCookieOptions, startConnect } from "@/services/x-account";
import { getX } from "@/x";

export const runtime = "nodejs";

/**
 * Starts Sign in with X for the session wallet. Reached by a plain link from
 * the campaign page, the settings and the welcome flow, so every answer is a
 * redirect, never JSON: on to X, back to that page with the reason, or to the
 * campaign list when the request names no start.
 */
export async function GET(req: Request): Promise<Response> {
  const query = connectQuerySchema.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!query.success) {
    log.warn("x connect without a campaign slug");
    return redirectTo(noCampaignPath("retry"));
  }
  const target = xReturn(query.data.slug, query.data.next);
  // One line per start and one per ending, so the log shows how many never came back from X.
  const trace = { from: startedFrom(target), device: deviceOf(req.headers.get("user-agent")) };
  const back = (outcome: XOutcome) => {
    log.info("x connect ended", { ...trace, outcome });
    return redirectTo(returnPath(target, outcome));
  };

  try {
    // The cookie alone names the wallet for the limit key; the database is asked only after the limit.
    const session = await readSession();
    await enforce(limiters.x, `x-connect:${clientIp(req)}:${session?.pk ?? "anon"}`);
    const user = await currentUser();
    const started = startConnect({ pubkey: user?.pubkey ?? null, shown: query.data.wallet, ...target, x: getX() });
    if (started.to === "campaign") return back(started.outcome);
    // The way back refuses a blocked wallet too, but by then its owner has allowed Proofwork on X for nothing.
    if (user && (await blockState(user.pubkey, db))) return back("blocked");
    (await cookies()).set(FLOW_COOKIE, started.flowToken, flowCookieOptions());
    log.info("x connect started", trace);
    return redirectTo(started.url);
  } catch (e) {
    return back(failedOutcome("connect", e));
  }
}
