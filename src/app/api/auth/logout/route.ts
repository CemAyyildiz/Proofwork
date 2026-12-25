import { z } from "zod";
import { AppError } from "@/lib/errors";
import { clientIp, jsonRoute } from "@/lib/http";
import { PAGE_WALLET_HEADER } from "@/lib/page-wallet";
import { enforce, limiters } from "@/lib/ratelimit";
import { clearSessionCookie, issuedAt, readSession } from "@/lib/session";
import { isRevoked, revokeSessions } from "@/services/auth";

export const runtime = "nodejs";

const OTHERS_LEFT = "This browser is signed out, but your other devices may still be signed in. Connect your wallet again and sign out on all devices once more.";

/**
 * Signs this browser out, whatever else fails, and ends every other sign-in of
 * its wallet. `everywhere` is false when this browser had no sign-in left to
 * end the others with, or had another wallet's than the page showed.
 */
export const POST = jsonRoute(
  z.object({}),
  async (_input, req) => {
    // Logout writes a revocation row, so it is limited per address like the rest of login.
    // Signing out must still work when the limiter's backend is down, and past the limit it still clears this browser.
    try {
      await enforce(limiters.authIp, `logout:ip:${clientIp(req)}`, OTHERS_LEFT);
    } catch (e) {
      if (!(e instanceof AppError && e.code === "UNAVAILABLE")) {
        await clearSessionCookie();
        throw e;
      }
    }
    const s = await readSession();
    // This browser first: it stays signed out even when the revocation below cannot be written.
    await clearSessionCookie();
    if (!s || (req.headers.get(PAGE_WALLET_HEADER) ?? s.pk) !== s.pk) return { ok: true, everywhere: false };
    try {
      // A token that was already signed out must not end the sessions the wallet opened since.
      if (await isRevoked(s.pk, issuedAt(s))) return { ok: true, everywhere: false };
      await revokeSessions(s.pk);
    } catch (cause) {
      throw new AppError("UNAVAILABLE", OTHERS_LEFT, undefined, { cause });
    }
    return { ok: true, everywhere: true };
  },
  { anyWallet: true },
);
