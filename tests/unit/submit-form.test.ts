import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hosts, screen, textOf } from "./drive";

/**
 * "Submit for review" on the campaign page. A refusal may be news to the page,
 * so it is asked for again; when the sign-in has ended it is not, because the
 * page of a visitor without one has no form, and the pasted link would go with
 * it. The header offers to connect in place (src/lib/signed-out.ts).
 */
const world = vi.hoisted(() => ({ refreshed: 0 }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => void world.refreshed++ }), usePathname: () => "/c/one" }));
vi.mock("@/components/site/panel-live", () => ({ useSay: () => () => undefined }));

const { SubmitForm } = await import("@/components/submit-form");
const { signedOut } = await import("@/lib/signed-out");
const LINK = "https://x.com/ada/status/1999999999999999999";
const OVER = "Your sign-in has ended. Connect your wallet again.";

beforeEach(() => {
  world.refreshed = 0;
  signedOut.set(false);
  vi.stubGlobal("FormData", class { get = () => LINK; });
});
afterEach(() => vi.unstubAllGlobals());

const field = (draw: ReturnType<typeof screen>) => hosts(draw()).find((h) => h.type === "input")!;
const alert = (draw: ReturnType<typeof screen>) => hosts(draw()).filter((h) => h.props["role"] === "alert").map((h) => textOf(h.children)).join(" ");

/** Pastes the link and presses Submit; the answer is `status` with `message`. */
async function submitted(status: number, message: string): Promise<ReturnType<typeof screen>> {
  const draw = screen(() => createElement(SubmitForm, { campaignSlug: "one", payTo: "GCDSL5MRXQ44BWITRLP23BUUKH3OA4ITCLYAMNDDASH4BGONXKWY2NX5" }));
  vi.stubGlobal("fetch", async () => Response.json({ error: "E", message, details: null }, { status }));
  (field(draw).props["onChange"] as (e: unknown) => void)({ target: { value: LINK } });
  await (hosts(draw()).find((h) => h.type === "form")!.props["onSubmit"] as (e: unknown) => Promise<void>)({ preventDefault: () => undefined, currentTarget: {} });
  return draw;
}

describe("a refused submission", () => {
  it("that is news to the page asks for the page again", async () => {
    expect(alert(await submitted(409, "you already submitted"))).toBe("you already submitted");
    expect(world.refreshed).toBe(1);
  });

  it("over a sign-in that has ended keeps the form and its link, and says so until the wallet is connected again", async () => {
    const draw = await submitted(401, OVER);
    expect(world.refreshed).toBe(0);
    expect(field(draw).props["value"]).toBe(LINK);
    expect(alert(draw)).toBe(OVER);
    // What a finished sign-in does (src/wallet/kit.ts, `login`).
    signedOut.set(false);
    expect(alert(draw)).toBe("");
    expect(field(draw).props["value"]).toBe(LINK);
  });
});
