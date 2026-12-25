import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ImageResponse } from "next/og";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OgCard } from "@/components/og/card";
import { shareFooter } from "@/components/site/campaign-texts";

const card = (title: string) => createElement(OgCard, { eyebrow: "E", title, footer: "f" });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the share image", () => {
  it("draws a title with an emoji without asking any other server", async () => {
    const outside: string[] = [];
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string) => {
      // The library carries its own drawing code as a data URL.
      if (String(url).startsWith("data:")) return real(url);
      outside.push(String(url));
      throw new Error("fetch failed");
    });
    const png = new Uint8Array(await new ImageResponse(card("Launch week 🚀 for everyone 👩‍💻🇹🇷\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}") as ReactElement, { width: 1200, height: 630 }).arrayBuffer());
    expect([...png.slice(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(outside).toEqual([]);
  });

  it("keeps the words of the title, digits and Turkish letters included", () => {
    expect(renderToStaticMarkup(card("🚀 Şubat 2026: #1 ödül ⭐️ 3x"))).toContain(">Şubat 2026: #1 ödül 3x<");
  });

  it("has a title even when only emoji were given", () => {
    expect(renderToStaticMarkup(card("🚀🚀"))).toContain(">A Proofwork bounty<");
    // The flag of Scotland: its last characters are drawn as nothing.
    expect(renderToStaticMarkup(card("\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"))).toContain(">A Proofwork bounty<");
  });
});

describe("the campaign's line on it", () => {
  const winners = { prizes: ["50", "30"], rewardAmount: "50" };

  it("says paid from escrow only of an open campaign", () => {
    expect(shareFooter(winners, "open")).toBe("80 USDC prize pool · 2 winners · reviewed by a person · paid from escrow");
    expect(shareFooter(winners, "unfunded")).toBe("80 USDC prize pool · 2 winners · reviewed by a person");
    expect(shareFooter(winners, "ended")).toBe("80 USDC prize pool · 2 winners · reviewed by a person · deadline passed");
    expect(shareFooter(winners, "closed")).toBe("80 USDC prize pool · 2 winners · reviewed by a person · closed");
    expect(shareFooter({ prizes: null, rewardAmount: "5" }, "paused")).toBe("5 USDC per approved post · reviewed by a person · not taking posts");
  });
});
