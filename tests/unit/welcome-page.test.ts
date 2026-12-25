import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** The last welcome step on mainnet: it must not call a wallet ready that cannot be paid yet. */
vi.mock("server-only", () => ({}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => ({ pubkey: "GDXGQ7VJ2Y6XJ3KZ5L4M8N2P7R9S3T6U1W4X8Y2Z5A7B9C3D6EQR4F2A", roles: new Set() }) }));
vi.mock("@/services/profile", () => ({ getOwnProfile: async () => ({ displayName: "Ada", bio: "" }) }));
vi.mock("@/db/client", () => ({ db: null }));
vi.mock("@/services/moderation", () => ({ blockState: async () => null }));
vi.mock("@/services/x-account", () => ({ xAccountFor: async () => ({ xUserId: "1", connectedAt: new Date() }) }));
vi.mock("@/config/env", () => ({ env: {}, xConfig: () => null }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "", WalletCancelled: class extends Error {} }));

const render = async (network: "testnet" | "mainnet", step: string) => {
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  const { default: WelcomePage } = await import("@/app/welcome/page");
  return renderToStaticMarkup((await WelcomePage({ searchParams: Promise.resolve({ step }) })) as ReactElement);
};
const lastStep = async (network: "testnet" | "mainnet") => {
  const html = await render(network, "done");
  return html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
};

beforeEach(() => vi.resetModules());

describe("the last welcome step", () => {
  it.each(["testnet", "mainnet"] as const)("on %s promises no payment and says the wallet is not checked yet", async (network) => {
    const t = await lastStep(network);
    expect(t).not.toMatch(/account is ready/i);
    expect(t).not.toMatch(/submitted and paid/i);
    expect(t).toContain("Posts you submit are checked against it");
    expect(t).toMatch(/must be able to receive USDC/);
    expect(t).toMatch(/The campaign page checks it/);
    expect(t).toContain("(not checked here)");
  });

  it("names the first XLM a new wallet needs on mainnet, where nobody hands it out", async () => {
    expect(await lastStep("mainnet")).toMatch(/about 2 XLM from an exchange or another wallet/);
    vi.resetModules();
    expect(await lastStep("testnet")).not.toMatch(/2 XLM/);
  });
});

describe("the X step", () => {
  it("links to what is stored, and says that the connection's dates are kept too", async () => {
    const html = await render("mainnet", "x");
    expect(html).toContain('href="/data"');
    expect(html).toMatch(/the account&#x27;s ID and when it was connected/);
  });
});
