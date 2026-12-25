import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { XAccountSection } from "@/components/x-account-section";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

type Props = Omit<Parameters<typeof XAccountSection>[0], "wallet">;
const markup = (props: Props): string => renderToStaticMarkup(createElement(XAccountSection, { wallet: "G_ME", ...props }));
const render = (props: Props): string =>
  markup(props)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ");

describe("profile X account section", () => {
  it("connected: shows since when and a disconnect button, with no confirm until it is pressed", () => {
    const html = markup({ connectedSince: "13 Oct 2026, 12:00 UTC", available: true, notice: null });
    const text = render({ connectedSince: "13 Oct 2026, 12:00 UTC", available: true, notice: null });
    expect(text).toContain("Connected since 13 Oct 2026, 12:00 UTC.");
    expect(text.replace(/&#x27;/g, "'")).toContain("Proofwork keeps the account's ID and when it was connected, nothing else from X.");
    expect(text).toContain("Disconnect");
    expect(text).not.toContain("Disconnect X");
    expect(html).not.toContain("/api/x/connect");
  });

  it("not connected: links to Sign in with X returning to the profile", () => {
    const html = markup({ connectedSince: null, available: true, notice: null });
    expect(html).toContain('href="/api/x/connect?slug=profile&amp;wallet=G_ME"');
    expect(html).toContain('href="/data"');
    expect(html).not.toContain("Disconnect");
  });

  it("not connected and X unavailable: nothing to press", () => {
    const html = markup({ connectedSince: null, available: false, notice: null });
    expect(html).not.toContain("/api/x/connect");
    expect(html).toContain("not available yet");
  });

  it("shows the outcome notice of the last connect attempt", () => {
    expect(render({ connectedSince: null, available: true, notice: { tone: "fail", text: "This X account is connected to another wallet." } })).toContain(
      "This X account is connected to another wallet.",
    );
  });
});
