import { z } from "zod";
import { requireUser } from "@/lib/current-user";
import { clientIp, jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { unbindXAccount } from "@/services/x-account";

export const runtime = "nodejs";

/**
 * Disconnects the session wallet's X account. The body names nothing; the
 * session names the wallet, and the service refuses while it has work in flight.
 */
export const POST = jsonRoute(z.object({}).strict(), async (_input, req) => {
  const user = await requireUser();
  await enforce(limiters.x, `x-disconnect:${clientIp(req)}:${user.pubkey}`);
  await unbindXAccount(user);
  return { ok: true };
});
