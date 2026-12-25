import { afterEach, describe, expect, it, vi } from "vitest";
import { MoneyCallError } from "@/components/money-call";
import { describeStop, walletStep } from "@/components/wallet-step";
import { errorResponse } from "@/lib/http";
import { enforce, type Limiter } from "@/lib/ratelimit";

/**
 * Every money route asks the rate limiter first. When the limiter cannot be
 * asked, the request stops there: nothing was sent, exactly as when the limit
 * is reached.
 */
const down: Limiter = { name: "payout", limit: async () => Promise.reject(new Error("fetch failed")) };
const full: Limiter = { name: "payout", limit: async () => ({ success: false }) };

/** The answer a signed step gets when `limiter` stops its submit, read the way the page reads it. */
async function submitThrough(limiter: Limiter) {
  const res = await enforce(limiter, "payout:G").then(
    () => new Response("{}"),
    (e: unknown) => errorResponse(e),
  );
  const json = (await res.json()) as { message: string; details: Record<string, unknown> | null };
  const end = await walletStep({
    prepare: async () => ({ opId: "op_1", unsignedXdr: "xdr" }),
    sign: async () => "signed",
    submit: () => Promise.reject(new MoneyCallError(json.message, res.status, json.details ?? {})),
  });
  if (end.kind === "done" || end.kind === "recorded" || end.kind === "nothing") throw new Error("not a stop");
  return describeStop(end, "close").text;
}

afterEach(() => vi.restoreAllMocks());

describe("a signed step stopped by the rate limiter", () => {
  it("over the limit: says that nothing was sent", async () => {
    expect(await submitThrough(full)).toContain("Nothing was sent.");
  });

  it("limiter down: says so too, and not that the close may be on chain", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const text = await submitThrough(down);
    expect.soft(text).not.toContain("may have reached the chain");
    expect.soft(text).toContain("Nothing was sent.");
  });
});
