import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The layout above /c/<slug> answers for an unknown slug before the page
 * does, so the old links' way to the testnet deployment has to be here too.
 */
const world = vi.hoisted(() => ({ campaign: null as { slug: string } | null }));

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock("@/services/submission", () => ({ publicCampaign: async () => world.campaign }));

/** The layout as built for `network`: the network is read when the module loads. */
async function layoutOn(network: "testnet" | "mainnet") {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  const { default: Layout } = await import("@/app/(public)/c/[slug]/layout");
  return (slug: string) => Layout({ children: createElement("p", null, "the campaign"), params: Promise.resolve({ slug }) });
}

afterEach(() => {
  vi.unstubAllEnvs();
  world.campaign = null;
});

describe("/c/<slug> layout", () => {
  it("on mainnet sends a slug it does not know to the testnet deployment, where links from before the launch still open", async () => {
    const layout = await layoutOn("mainnet");
    await expect(layout("try-proofwork-post-honest-feedback-on-x-wto3qi")).rejects.toThrow(
      "NEXT_REDIRECT https://testnet.proofwork.online/c/try-proofwork-post-honest-feedback-on-x-wto3qi",
    );
  });

  it("on testnet an unknown slug is not found", async () => {
    await expect((await layoutOn("testnet"))("no-such")).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("a known slug shows the page on either network", async () => {
    world.campaign = { slug: "launch" };
    for (const network of ["testnet", "mainnet"] as const) {
      expect(renderToStaticMarkup((await (await layoutOn(network))("launch")) as ReactElement)).toBe("<p>the campaign</p>");
    }
  });
});
