import { z } from "zod";
import { returnSlugSchema } from "@/domain/x-connect";
import { toCsv } from "@/lib/csv";
import { AppError } from "@/lib/errors";
import { requireUser } from "@/lib/current-user";
import { downloadErrorResponse } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { REVIEW_LOG_COLUMNS, reviewLog } from "@/services/review";

export const runtime = "nodejs";

const schema = z.object({
  id: z.string().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/),
  format: z.enum(["csv", "json"]).default("csv"),
});

/**
 * Review log export for reviewers and the campaign's funder; see `reviewLog`.
 * The link on the campaign's own page gives its slug as `from`, so that a
 * funder whose sign-in has ended comes back there: the review page, where the
 * other links are, lists no log for them.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const query = new URL(req.url).searchParams;
  try {
    const { id } = await ctx.params;
    const format = query.get("format") ?? undefined;
    const parsed = schema.safeParse({ id, format });
    if (!parsed.success) {
      throw AppError.validation("invalid request", { issues: parsed.error.issues.map((i) => ({ path: i.path, message: i.message })) });
    }
    const user = await requireUser(parsed.data.id);
    // The export joins every decision of the campaign: counted per wallet, like the operator's reads.
    await enforce(limiters.admin, `review-log:${user.pubkey}`);
    const { campaign, rows } = await reviewLog(parsed.data.id, user);
    const headers = { "Cache-Control": "no-store" };
    if (parsed.data.format === "json") {
      return Response.json(rows, { headers });
    }
    // BOM so Excel reads the file as UTF-8 (Turkish characters in notes).
    return new Response(`\uFEFF${toCsv(REVIEW_LOG_COLUMNS, rows)}`, {
      headers: {
        ...headers,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="review-log-${campaign.slug}.csv"`,
      },
    });
  } catch (e) {
    const from = returnSlugSchema.safeParse(query.get("from"));
    return downloadErrorResponse(e, req, from.success ? `/campaigns/${from.data}` : "/review");
  }
}
