import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { profilePath, promptPath } from "@/domain/profile";

const font = () => ({ variable: "font" });
vi.mock("next/font/google", () => ({ Anybody: font, Geist: font, Geist_Mono: font }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-nonce": "n0nce" }) }));
vi.mock("next/script", () => ({ default: ({ src, nonce }: { src?: string; nonce?: string }) => createElement("script", { src, nonce }) }));

const SRC = fileURLToPath(new URL("../../src", import.meta.url));
const read = (path: string) => readFileSync(join(SRC, path), "utf8");

/** Every component and page as one text: where a class has to appear to be used at all. */
const markup = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((f) => /\.tsx?$/.test(f))
  .map(read)
  .join("\n");

/** The root metadata as built for `network`: the network is read when the module loads. */
async function metadata(network: "testnet" | "mainnet") {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  return (await import("@/app/layout")).metadata;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("what a search engine is told about every page", () => {
  it("keeps the testnet site out of its index: the same pages, with money that is worth nothing", async () => {
    expect((await metadata("testnet")).robots).toEqual({ index: false });
    expect((await metadata("mainnet")).robots).toBeUndefined();
  });

  it("names each page's own address as the canonical one, on both networks", async () => {
    for (const network of ["testnet", "mainnet"] as const) expect((await metadata(network)).alternates).toEqual({ canonical: "./" });
  });
});

describe("the page views Vercel counts", () => {
  it("are counted by its own script, and only on Vercel", async () => {
    vi.resetModules();
    const { default: RootLayout } = await import("@/app/layout");
    const page = async () => renderToStaticMarkup(await RootLayout({ children: null }));
    vi.stubEnv("VERCEL", "1");
    expect(await page()).toContain('<script src="/_vercel/insights/script.js" nonce="n0nce">');
    vi.stubEnv("VERCEL", undefined);
    expect(await page()).not.toContain("<script");
  });

  it("are sent without a wallet's address: the script finds the function that takes it out in its queue", async () => {
    type View = { type: "pageview"; url: string };
    const browser: { vaq?: Array<[string, (view: View) => View]> } = {};
    vi.stubGlobal("window", browser);
    vi.resetModules();
    await import("@/app/layout");
    expect(browser.vaq?.map(([call]) => call)).toEqual(["beforeSend"]);
    const [[, beforeSend]] = browser.vaq as [[string, (view: View) => View]];
    const sent = (path: string) => beforeSend({ type: "pageview", url: `https://proofwork.online${path}` });
    const wallet = Keypair.random().publicKey();
    expect(sent(profilePath(wallet))).toEqual({ type: "pageview", url: "https://proofwork.online/u/wallet" });
    expect(sent(promptPath(profilePath(wallet))).url).toBe("https://proofwork.online/welcome?next=%2Fu%2Fwallet");
    for (const path of ["/", "/c/launch-week-wto3qi?x=connected", "/verify/dec_01JD"]) expect(sent(path).url).toBe(`https://proofwork.online${path}`);
  });
});

describe("the fonts every page preloads", () => {
  it("are each used by a class that appears in the pages", () => {
    const css = read("app/globals.css");
    const loaded = [...read("app/layout.tsx").matchAll(/variable: "(--font-[a-z-]+)"/g)].map((m) => m[1] as string);
    expect(loaded.length).toBeGreaterThan(0);
    for (const variable of loaded) {
      const tokens = [...css.matchAll(/--(font-[a-z]+): var\((--font-[a-z-]+)\)/g)].filter((m) => m[2] === variable).map((m) => m[1] as string);
      expect(tokens.some((token) => new RegExp(`[\\s"\`]${token}[\\s"\`]`).test(markup)), `${variable} is loaded for no class`).toBe(true);
    }
  });
});

describe("the stylesheet", () => {
  it("holds no rule for the removed draft designs", () => {
    expect(read("app/globals.css")).not.toMatch(/\.v3|\.lab\b|lab-marquee/);
  });
});
