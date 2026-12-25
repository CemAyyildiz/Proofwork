import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoneyCallError } from "@/components/money-call";
import { EXPIRED_MESSAGE } from "@/lib/errors";
import { elements, mount, press, said } from "./drive";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const { CHANGED_NOTICE, describeReturn, RemainderReturn, returnRemainder, startsOver } = await import("@/components/workspace/remainder-return");

const HASH = "f".repeat(64);
const SHOWN = { amount: "12.5", funder: "G_FUNDER" };
const FRESH = { opId: "op_1", unsignedXdr: "xdr_fresh", ...SHOWN };

function deps(over: { prepare?: () => Promise<typeof FRESH>; sign?: () => Promise<string>; submit?: () => Promise<{ txHash: string }> } = {}) {
  return {
    prepare: vi.fn(over.prepare ?? (async () => FRESH)),
    sign: vi.fn(over.sign ?? (async () => "signed_fresh")),
    submit: vi.fn(over.submit ?? (async () => ({ txHash: HASH }))),
  };
}

describe("returnRemainder", () => {
  it("prepares again right before the wallet asks and signs the fresh XDR, not the one the panel opened with", async () => {
    const d = deps();
    expect(await returnRemainder(SHOWN, d)).toEqual({ kind: "done", result: { txHash: HASH } });
    expect(d.prepare.mock.invocationCallOrder[0]).toBeLessThan(d.sign.mock.invocationCallOrder[0] ?? 0);
    expect(d.sign).toHaveBeenCalledWith("xdr_fresh");
    expect(d.submit).toHaveBeenCalledWith({ opId: "op_1", signedXdr: "signed_fresh" });
  });

  it.each([
    ["amount", { ...FRESH, amount: "10" }],
    ["funder", { ...FRESH, funder: "G_OTHER" }],
  ])("a different %s from the fresh prepare signs nothing and hands back the new figures", async (_, fresh) => {
    const d = deps({ prepare: async () => fresh });
    expect(await returnRemainder(SHOWN, d)).toEqual({ kind: "changed", prepared: fresh });
    expect(d.sign).not.toHaveBeenCalled();
    expect(d.submit).not.toHaveBeenCalled();
  });

  it("a return an earlier press made is found, with its transaction, and nothing is signed", async () => {
    const returned = new MoneyCallError("the remainder was already returned", 409, { reason: "confirmed", txHash: HASH });
    const d = deps({ prepare: () => Promise.reject(returned) });
    expect(await returnRemainder(SHOWN, d)).toEqual({ kind: "recorded", details: { reason: "confirmed", txHash: HASH } });
    expect(d.sign).not.toHaveBeenCalled();
  });
});

describe("what the panel says and where it goes", () => {
  const changed = { kind: "changed", prepared: { ...FRESH, amount: "10" } } as const;

  it("figures that changed: nothing was signed, and the panel shows the new ones", () => {
    expect(describeReturn(changed)).toEqual({ tone: "fail", text: CHANGED_NOTICE });
    expect(CHANGED_NOTICE).toContain("Nothing was signed.");
  });

  it("a refused prepare says that no return was prepared, never that nothing was sent", () => {
    expect(describeReturn({ kind: "not-prepared", message: "campaign is not closed." })).toEqual({ tone: "fail", text: "Return not prepared: campaign is not closed." });
    expect(describeReturn({ kind: "unknown", message: "request failed (502)" })).toEqual({
      tone: "fail",
      text: "The return may have reached the chain; refresh to see (request failed (502)).",
    });
  });

  it("the confirm panel stays with its figures for anything that sent nothing; it starts over once a return may be on its way", () => {
    for (const stop of [
      { kind: "cancelled" },
      { kind: "not-sent", message: EXPIRED_MESSAGE },
      { kind: "not-prepared", message: "m" },
      { kind: "refused", message: "m" },
      changed,
    ] as const) {
      expect(startsOver(stop), stop.kind).toBe(false);
    }
    expect(startsOver({ kind: "unknown", message: "m" })).toBe(true);
    expect(startsOver({ kind: "open", message: "m" })).toBe(true);
  });
});

describe("a return whose answer was lost", () => {
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  afterEach(() => vi.unstubAllGlobals());

  it("is shown as done by the next press, with its transaction, and the row it stands on is not taken away", async () => {
    const answers = [
      answer(FRESH), // Return remainder
      answer(FRESH), // Sign and return: built again
      answer({ error: "INTERNAL", message: "internal error" }, 500), // sent, and the answer is lost
      answer({ error: "CONFLICT", message: `the remainder return already confirmed (tx ${HASH})`, details: { reason: "confirmed", txHash: HASH, milestoneIndex: null } }, 409),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => answers.shift()!));
    const draw = mount(RemainderReturn, { campaignId: "cmp_1", resolver: "G_RESOLVER" });
    press(draw(), "Return remainder");
    await vi.waitFor(() => press(draw(), "Sign and return"));
    await vi.waitFor(() => expect(said(draw())).toContain("The return may have reached the chain"));

    // The panel is back at its first button, so that is what the resolver presses.
    press(draw(), "Return remainder");
    await vi.waitFor(() => expect(said(draw())).toContain("The remainder was returned to the funder"));
    expect(answers).toEqual([]);
    expect(said(draw())).not.toContain("not prepared");
    expect(elements(draw()).map((p) => p["value"])).toContain(HASH);
    // A refresh takes the row away, and with it the only line about this return.
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("RemainderReturn", () => {
  it("starts as one Return remainder button; nothing is shown as returned before the server says so", () => {
    const html = renderToStaticMarkup(createElement(RemainderReturn, { campaignId: "cmp_1", resolver: "G_RESOLVER" }));
    expect(html).toMatch(/<button[^>]*>.*?Return remainder.*?<\/button>/);
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("Settled");
    expect(html).not.toContain("Nothing was sent");
  });
});
