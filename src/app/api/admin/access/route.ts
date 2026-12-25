import { z } from "zod";
import { db } from "@/db/client";
import { pubkeySchema } from "@/domain/wallet-auth";
import { requireUser } from "@/lib/current-user";
import { jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { decideRequest, grantReviewer, revokeFunder, revokeReviewer } from "@/services/access";

export const runtime = "nodejs";

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["approve", "reject"]), requestId: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/) }),
  z.object({ action: z.enum(["revoke", "grant_reviewer", "revoke_reviewer"]), pubkey: pubkeySchema }),
]);

/**
 * Operator decisions on funder access and the reviewer role. The `ops` role is checked in the
 * service against the session wallet; nothing here trusts the caller.
 */
export const POST = jsonRoute(schema, async (input) => {
  const user = await requireUser();
  await enforce(limiters.admin, `admin:${user.pubkey}`);
  switch (input.action) {
    case "revoke":
      return revokeFunder(input.pubkey, user, db);
    case "grant_reviewer":
      return grantReviewer(input.pubkey, user, db);
    case "revoke_reviewer":
      return revokeReviewer(input.pubkey, user, db);
    default: {
      const r = await decideRequest({ requestId: input.requestId, decision: input.action }, user, db);
      return { id: r.id, status: r.status };
    }
  }
});
