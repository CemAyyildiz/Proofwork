import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

const { closeNotice } = await import("@/components/workspace/close-panel");

/** The close panel's own lines; how a step stops is told by `describeStop` (wallet-step.test.ts). */
describe("closeNotice", () => {
  const closed = { tone: "muted", text: "Campaign closed. Anything left in the escrow goes back to the funder when the dispute resolver returns it." };

  it("a close that landed is closed, whether this press or an earlier one did it", () => {
    expect(closeNotice({ kind: "done", result: null })).toEqual(closed);
    expect(closeNotice({ kind: "recorded", details: {} })).toEqual(closed);
  });

  it("a close the server refuses is not prepared, and nothing is said about what was sent", () => {
    expect(closeNotice({ kind: "not-prepared", message: "1 submission waits for review" })).toEqual({ tone: "fail", text: "Close not prepared: 1 submission waits for review." });
    expect(closeNotice({ kind: "unknown", message: "request failed (502)" })).toEqual({
      tone: "fail",
      text: "The close may have reached the chain; refresh to see (request failed (502)).",
    });
  });
});
