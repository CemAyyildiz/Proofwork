import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPIRED_MESSAGE as EXPIRED } from "@/lib/errors";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));

const { call, runError } = await import("@/components/escrow-actions");
const { TxExpiredError } = await import("@/components/tx-window");
const { payoutsCall } = await import("@/components/workspace/funder-api");
const { closeSubmitNotice } = await import("@/components/workspace/close-panel");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("escrow action requests", () => {
  it("an HTML error page answers with its status instead of a JSON parse error", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    await expect(call("cmp_1", { action: "prepare", kind: "fund" })).rejects.toThrow("request failed (502)");
  });

  it("a JSON refusal keeps the server's message", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ message: "campaign is closed" }, { status: 409 }));
    await expect(call("cmp_1", { action: "prepare", kind: "fund" })).rejects.toThrow("campaign is closed");
  });

  it("an EXPIRED answer throws a TxExpiredError with the server's message", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "EXPIRED", message: EXPIRED }, { status: 409 }));
    await expect(call("cmp_1", { action: "submit", kind: "fund" })).rejects.toBeInstanceOf(TxExpiredError);
    await expect(payoutsCall("cmp_1", { action: "submit", kind: "close" })).rejects.toThrow(new TxExpiredError(EXPIRED));
    vi.stubGlobal("fetch", async () => Response.json({ error: "CONFLICT", message: "operation already submitted" }, { status: 409 }));
    await expect(payoutsCall("cmp_1", { action: "submit", kind: "close" })).rejects.not.toBeInstanceOf(TxExpiredError);
  });

  it("an expired submit says nothing was sent, never that it may have reached the chain", () => {
    const text = runError("submit", new TxExpiredError(EXPIRED));
    expect(text).toBe(`${EXPIRED.replace(/\.$/, "")}. Nothing was sent.`);
    expect(text).not.toMatch(/may have reached/);
  });

  it("a close submit refused as expired says nothing was sent; any other failure may have landed", () => {
    expect(closeSubmitNotice(new TxExpiredError(EXPIRED))).toEqual({ tone: "fail", text: `${EXPIRED.slice(0, -1)}. Nothing was sent.` });
    expect(closeSubmitNotice(new Error("request failed (502)"))).toEqual({
      tone: "fail",
      text: "The close may have reached the chain; refresh to see (request failed (502)).",
    });
  });

  it("a wallet rejection reads as a cancelled signature", () => {
    expect(runError("sign", { code: -4, message: "User rejected the request" })).toBe("Signature cancelled");
    expect(runError("sign", new Error("wallet locked"))).toBe("wallet locked");
  });

  it("an error after the signed transaction was sent says it may have landed", () => {
    expect(runError("submit", new Error("request failed (504)."))).toBe(
      "request failed (504). The transaction may have reached the chain: refresh the page before trying again.",
    );
    expect(runError("prepare", new Error("deploy the escrow first"))).toBe("deploy the escrow first");
  });
});
