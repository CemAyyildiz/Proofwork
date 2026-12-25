import { z } from "zod";
import { requireUser } from "@/lib/current-user";
import { clientIp, jsonRoute } from "@/lib/http";
import { enforce, limiters } from "@/lib/ratelimit";
import { createSubmission } from "@/services/submission";
import { xAccountFor } from "@/services/x-account";

export const runtime = "nodejs";

const schema = z.object({
  campaignSlug: z.string().min(1).max(80),
  workUrl: z.string().min(1).max(300),
});

export const POST = jsonRoute(schema, async (input, req) => {
  const user = await requireUser();
  await enforce(limiters.submit, `submit:${clientIp(req)}:${user.pubkey}`);
  // And by wallet alone: each accepted-path submission costs an X lookup, and a wallet changing IPs must not spend that quota.
  await enforce(limiters.submit, `submit:wallet:${user.pubkey}`);
  // A refused try stores nothing and can be repeated, so the ten-minute limit alone would let one wallet read 720 posts a day.
  await enforce(limiters.submitDay, `submit:day:${user.pubkey}`, "This wallet tried to submit 20 times in the last 24 hours, the most it can. Try again tomorrow.");
  // And by X account: it can move to another wallet at any time, and a wallet costs next to nothing.
  const x = await xAccountFor(user.pubkey);
  if (x) await enforce(limiters.submitDay, `submit:day:x:${x.xUserId}`, "This X account tried to submit 20 times in the last 24 hours, the most it can. Try again tomorrow.");
  const s = await createSubmission(input, user);
  return { id: s.id, shortId: s.shortId, workUrl: s.workUrl };
});
