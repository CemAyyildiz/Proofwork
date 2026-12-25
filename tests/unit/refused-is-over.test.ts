import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { answerOf, moneyCall } from "@/components/money-call";
import { errorResponse } from "@/lib/http";
import { contestOnNet, type Contest } from "./contest-on-net";

/** The page goes by the `reason` that the server's refusal carries through the route. */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await c.leave();
});

it("a step that Stellar did not take is over for the page too: it does not warn that it may be on chain", async () => {
  c.net.plan("refused");
  const refusal = await c.press("deploy").then(() => null, (e: unknown) => e);
  vi.stubGlobal("fetch", async () => errorResponse(refusal));
  const seen = await moneyCall("/api/campaigns/cmp_w/escrow", {}).then(() => null, (e: unknown) => e);
  expect((seen as Error).message).toBe("Stellar did not take the transaction; nothing was changed. Press again to build a new one");
  expect(answerOf(seen)).toBe("refused");
});
