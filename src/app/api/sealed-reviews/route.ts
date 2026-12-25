import { sealedDualReviewEnabled } from "@/config/env";
import { getLedger } from "@/escrow";
import { requireUser } from "@/lib/current-user";
import { AppError } from "@/lib/errors";
import { jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import {
  finalizeSealedReview,
  prepareSealedReview,
  recordSealedClear,
  recordSealedCommit,
  recordSealedReveal,
  registerSealedReview,
  sealedReviewActionSchema,
} from "@/services/sealed-review";

export const runtime = "nodejs";
/** The most Vercel Hobby allows; see MONEY_ROUTE_MAX_DURATION_S in src/lib/duration.ts. */
export const maxDuration = 300;

export const POST = jsonRoute(sealedReviewActionSchema, async (input) => {
  if (!sealedDualReviewEnabled()) throw AppError.notFound("sealed dual review");
  const user = await requireUser();
  await enforce(limiters.review, `sealed-review:${user.pubkey}`);
  switch (input.action) {
    case "prepare": {
      const round = await prepareSealedReview(input, user);
      return { round };
    }
    case "register":
      await registerSealedReview(input, user);
      return { ok: true };
    case "commit":
      await recordSealedCommit(input, user);
      return { ok: true };
    case "reveal":
      await recordSealedReveal(input, user);
      return { ok: true };
    case "clear":
      return recordSealedClear(input, user);
    case "finalize":
      return finalizeSealedReview(input, user, getLedger());
  }
});
