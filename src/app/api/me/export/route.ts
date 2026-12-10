import { z } from "zod";
import { env } from "@/config/env";
import { requireUser } from "@/lib/current-user";
import { jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { ownData, ownDataFilename } from "@/services/own-data";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Downloads everything Proofwork stores keyed to the session wallet, as a
 * JSON attachment. The wallet comes from the session; the request names nothing.
 */
export const GET = jsonRoute(z.object({}), async () => {
  const user = await requireUser();
  await enforce(limiters.account, `account:export:${user.pubkey}`);
  const data = await ownData(user, env.STELLAR_NETWORK);
  return new Response(JSON.stringify(data, null, 2), {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${ownDataFilename(env.STELLAR_NETWORK, user.pubkey)}"`,
      "cache-control": "no-store",
    },
  });
});
