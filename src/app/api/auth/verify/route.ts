import { z } from "zod";
import { pubkeySchema } from "@/domain/wallet-auth";
import { clientIp, jsonRoute, requestHost } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { setSessionCookie } from "@/lib/session";
import { consumeChallenge, needsProfile, recordSignIn, rolesFor } from "@/services/auth";

export const runtime = "nodejs";

const answered = {
  pubkey: pubkeySchema,
  // As `issueChallenge` writes it: base64url. Anything else, a NUL byte above all, is a bad request, not a database error.
  nonce: z.string().min(16).max(64).regex(/^[A-Za-z0-9_-]+$/),
};
// One proof, never both. A challenge transaction with all the 20 signatures an envelope can hold is about 2,300 characters.
const schema = z.union([
  z.strictObject({ ...answered, signature: z.string().min(64).max(128) }),
  z.strictObject({ ...answered, transaction: z.string().min(1).max(2_600) }),
]);

export const POST = jsonRoute(
  schema,
  async (input, req) => {
    await enforce(limiters.loginIp, `verify:ip:${clientIp(req)}`);
    await enforce(limiters.auth, `verify:${clientIp(req)}:${input.pubkey}`);
    const { pubkey } = await consumeChallenge(input, requestHost(req));
    // Register the account and read everything the answer needs first: a failed write or read must not leave a session cookie behind a login error.
    await recordSignIn(pubkey);
    const roles = [...(await rolesFor(pubkey, null))];
    const prompt = await needsProfile(pubkey);
    await setSessionCookie(pubkey);
    return { pubkey, roles, needsProfile: prompt };
  },
  { anyWallet: true },
);
