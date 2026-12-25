import { env } from "@/config/env";
import { db } from "@/db/client";
import { requireUser } from "@/lib/current-user";
import { downloadErrorResponse } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { X_CONNECTED_EXPORT_LIMIT, xConnected, xConnectedCsv } from "@/services/x-connected";

export const runtime = "nodejs";

/**
 * The wallets with a connected X account as a CSV download, for the operator.
 * No session is 401, or the way back to the admin page for a browser that
 * followed its link; the `ops` role is checked in the service, so any other
 * wallet is 403.
 */
export async function GET(req: Request): Promise<Response> {
  try {
    const user = await requireUser();
    await enforce(limiters.admin, `admin-x-accounts:${user.pubkey}`);
    const { rows } = await xConnected(user, db, X_CONNECTED_EXPORT_LIMIT);
    const day = new Date().toISOString().slice(0, 10);
    // BOM so Excel reads the file as UTF-8 (display names).
    return new Response(`\uFEFF${xConnectedCsv(rows)}`, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="proofwork-${env.STELLAR_NETWORK}-x-accounts-${day}.csv"`,
      },
    });
  } catch (e) {
    return downloadErrorResponse(e, req, "/admin");
  }
}
