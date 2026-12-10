import { z } from "zod";
import { requireUser } from "@/lib/current-user";
import { jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { eraseProfile } from "@/services/profile";

export const runtime = "nodejs";

/** Erases the session wallet's profile fields. The body names nothing; the session names the wallet. */
export const POST = jsonRoute(z.object({}).strict(), async () => {
  const user = await requireUser();
  await enforce(limiters.account, `account:erase:${user.pubkey}`);
  await eraseProfile(user);
  return { ok: true };
});
