import { sealedDualReviewEnabled } from "@/config/env";
import { requireUser } from "@/lib/current-user";
import { AppError } from "@/lib/errors";
import { errorResponse, parseRouteId } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { sealedReviewView } from "@/services/sealed-review";

export const runtime = "nodejs";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }): Promise<Response> {
  try {
    if (!sealedDualReviewEnabled()) throw AppError.notFound("sealed dual review");
    const user = await requireUser();
    const id = parseRouteId((await params).id);
    await enforce(limiters.admin, `sealed-review-view:${user.pubkey}`);
    return Response.json(await sealedReviewView(id, user));
  } catch (error) {
    return errorResponse(error);
  }
}
