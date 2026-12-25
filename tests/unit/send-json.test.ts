import { afterEach, describe, expect, it, vi } from "vitest";
import { dotDecimal } from "@/components/campaign-form";
import { fetchOrSay, NoAnswerError, sendJson } from "@/lib/send-json";

const answer = (body: string, status = 200) => vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status })));

afterEach(() => vi.unstubAllGlobals());

describe("sendJson", () => {
  it("returns the route's answer", async () => {
    answer('{"slug":"a"}');
    await expect(sendJson("/api/x", { a: 1 })).resolves.toEqual({ slug: "a" });
    expect(fetch).toHaveBeenCalledWith("/api/x", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
  });

  it("no answer at all: it may have been saved all the same, so the page never says it did not arrive", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const lost = sendJson("/api/x", {});
    await expect(lost).rejects.toBeInstanceOf(NoAnswerError);
    await expect(lost).rejects.toThrow("Proofwork did not answer, so this may or may not have been saved. Reload the page before you try again.");
  });

  it("a host's HTML error page is a sentence, not a parse error", async () => {
    answer("<html>Gateway Timeout</html>", 504);
    await expect(sendJson("/api/x", {})).rejects.toThrow(/^Proofwork could not answer \(504\)\./);
  });

  it("the route's message, or the first refused field under its label", async () => {
    answer('{"message":"campaign is closed"}', 409);
    await expect(sendJson("/api/x", {})).rejects.toThrow("campaign is closed");
    answer('{"message":"invalid","details":{"issues":[{"path":["prizes",1],"message":"must be positive"}]}}', 400);
    await expect(sendJson("/api/x", {}, { labels: { prizes: "Prizes" } })).rejects.toThrow("Prizes: must be positive");
  });
});

describe("fetchOrSay", () => {
  it("replaces the browser's words and does not claim that nothing was sent", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Load failed"))));
    const lost = fetchOrSay("/api/x", {});
    await expect(lost).rejects.toBeInstanceOf(NoAnswerError);
    await expect(lost).rejects.toThrow(/^Proofwork did not answer\. Check your connection\.$/);
  });
});

describe("dotDecimal", () => {
  it.each([
    ["0,5", "0.5"],
    [" 12,25 ", "12.25"],
    ["0,125", "0.125"],
    ["1.5", "1.5"],
    ["1,000", "1,000"],
    ["1,000,000", "1,000,000"],
    ["1.000,5", "1.000,5"],
    ["", ""],
  ])("%j reads as %j", (typed, read) => expect(dotDecimal(typed)).toBe(read));
});
