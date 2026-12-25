import { afterEach, describe, expect, it, vi } from "vitest";
import { answerOf, type MoneyAnswer, moneyCall, MoneyCallError } from "@/components/money-call";
import { TxExpiredError } from "@/components/tx-window";
import { EXPIRED_MESSAGE } from "@/lib/errors";
import { NoAnswerError } from "@/lib/send-json";

/** The one client of the routes that move money: what it throws, and what each answer says about the money. */

afterEach(() => vi.unstubAllGlobals());

const answer = (body: string, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));
const call = () => moneyCall("/api/campaigns/cmp_1/payouts", { action: "submit" });

describe("moneyCall", () => {
  it("posts JSON and returns the route's answer", async () => {
    answer('{"txHash":"ab"}');
    await expect(call()).resolves.toEqual({ txHash: "ab" });
    expect(fetch).toHaveBeenCalledWith("/api/campaigns/cmp_1/payouts", { method: "POST", headers: { "content-type": "application/json" }, body: '{"action":"submit"}' });
  });

  it("a success nobody can read is an error, never an empty success", async () => {
    answer('{"txHash":"ab');
    await expect(call()).rejects.toMatchObject({ name: "MoneyCallError", status: 200, message: "Proofwork's answer could not be read" });
  });

  it("a refusal keeps the server's message, its status and what the route let through", async () => {
    answer('{"error":"CONFLICT","message":"release already confirmed","details":{"reason":"confirmed","txHash":"ab"}}', 409);
    await expect(call()).rejects.toMatchObject({ status: 409, message: "release already confirmed", details: { reason: "confirmed", txHash: "ab" } });
    answer("<html>Bad gateway</html>", 502);
    await expect(call()).rejects.toMatchObject({ status: 502, message: "request failed (502)", details: {} });
  });

  it("an expired transaction and a request without an answer have their own errors", async () => {
    answer(JSON.stringify({ error: "EXPIRED", message: EXPIRED_MESSAGE }), 409);
    await expect(call()).rejects.toThrow(new TxExpiredError(EXPIRED_MESSAGE));
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    await expect(call()).rejects.toBeInstanceOf(NoAnswerError);
  });
});

describe("answerOf", () => {
  const refused = (status: number, details: Record<string, unknown> = {}) => new MoneyCallError("m", status, details);

  it.each<[string, unknown, MoneyAnswer]>([
    ["a step that is on chain and recorded", refused(409, { reason: "confirmed" }), "done"],
    ["a step another request is sending", refused(409, { reason: "in-progress" }), "open"],
    ["a step that was sent and is not settled", refused(409, { reason: "unresolved" }), "open"],
    ["a signature Stellar did not accept", refused(409, { reason: "signature" }), "refused"],
    ["a check that stopped it before the send", refused(409, { sent: false }), "not-sent"],
    ["a chain that could not be read before the send", refused(502, { sent: false }), "not-sent"],
    ["an expired transaction", new TxExpiredError(EXPIRED_MESSAGE), "not-sent"],
    ["bad input", refused(400), "not-sent"],
    ["no session", refused(401), "not-sent"],
    ["not the funder", refused(403), "not-sent"],
    ["no such step", refused(404), "not-sent"],
    ["a rate limit", refused(429), "not-sent"],
    ["any other conflict", refused(409), "unknown"],
    ["a provider error", refused(502), "unknown"],
    ["an answer nobody could read", refused(200), "unknown"],
    ["no answer", new NoAnswerError("m"), "unknown"],
    ["something else", "x", "unknown"],
  ])("%s", (_name, error, expected) => expect(answerOf(error)).toBe(expected));
});
