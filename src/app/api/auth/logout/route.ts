import { z } from "zod";
import { AppError } from "@/lib/errors";
import { clientIp, jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { clearSessionCookie, issuedAt, readSession } from "@/lib/session";
import { isRevoked, revokeSessions } from "@/services/auth";

export const runtime = "nodejs";

export const POST = jsonRoute(z.object({}), async (_input, req) => {
  // Logout writes a revocation row, so it is limited per address like the rest of login.
  // Signing out must still work when the limiter's backend is down, and past the limit it still clears this browser.
  try {
    await enforce(limiters.authIp, `logout:ip:${clientIp(req)}`);
  } catch (e) {
    if (!(e instanceof AppError && e.code === "UNAVAILABLE")) {
      await clearSessionCookie();
      throw e;
    }
  }
  const s = await readSession();
  // A token that was already signed out must not end the sessions the wallet opened since.
  if (s && !(await isRevoked(s.pk, issuedAt(s)))) await revokeSessions(s.pk);
  await clearSessionCookie();
  return { ok: true };
});
