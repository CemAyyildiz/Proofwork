import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountState } from "@/wallet/onboarding";

/** The wallet as the page has read it. Reading happens in an effect, which a static render does not run. */
const read = vi.hoisted(() => ({ account: null as AccountState | null }));
vi.mock("react", async (original) => {
  const react = await original<typeof import("react")>();
  const isCheck = (v: unknown) => typeof v === "object" && v !== null && (v as { status?: unknown }).status === "checking";
  return { ...react, useState: (initial: unknown) => react.useState(isCheck(initial) && read.account ? { status: "read", account: read.account } : initial) };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => undefined, logout: async () => undefined }));

const { PayoutWallet, WalletOnboarding } = await import("@/components/wallet-onboarding");
const { WalletSection } = await import("@/components/settings-panels");

const ADDRESS = "GCDSL5MRXQ44BWITRLP23BUUKH3OA4ITCLYAMNDDASH4BGONXKWY2NX5";
const X = { connected: true, available: true };
const holding = (balance: string, limit: string): AccountState => ({ kind: "ready", sequence: "1", line: { balance, limit, buyingLiabilities: "0.0000000" } });
const html = (e: ReactElement) => renderToStaticMarkup(e).replaceAll("&#x27;", "'");

beforeEach(() => {
  read.account = holding("95.0000000", "100.0000000");
});

describe("a wallet whose USDC limit has no room for the amount", () => {
  it("is not told that it can receive USDC while a payout cannot reach it, and is offered the signature that fixes it", () => {
    const page = html(createElement(PayoutWallet, { address: ADDRESS, amount: "10" }));
    expect(page).not.toMatch(/can receive USDC/);
    expect(page).toContain("a payout can't reach it");
    expect(page).toContain("Its trustline has room for 5 USDC, and up to 10 USDC is to come.");
    expect(page).toMatch(/<button(?![^>]*disabled="")[^>]*>(?:(?!<\/button>).)*Raise the USDC limit/);
  });

  it("cannot submit until the limit is raised", () => {
    const page = html(createElement(WalletOnboarding, { campaignSlug: "c", address: ADDRESS, x: X, amount: "10" }));
    expect(page).toContain("Raise the USDC limit");
    expect(page).not.toContain("Add USDC trustline");
    expect(/<input[^>]*name="workUrl"[^>]*>/.exec(page)?.[0]).toMatch(/disabled=""/);
  });

  it("is left alone when the amount fits", () => {
    expect(html(createElement(PayoutWallet, { address: ADDRESS, amount: "5" }))).toBe("");
    const page = html(createElement(WalletOnboarding, { campaignSlug: "c", address: ADDRESS, x: X, amount: "5" }));
    expect(page).toContain("Wallet can receive USDC");
  });

  it("without a trustline is still asked to add one", () => {
    read.account = { kind: "no-trustline", sequence: "1" };
    const page = html(createElement(PayoutWallet, { address: ADDRESS, amount: "10" }));
    expect(page).toContain("Add USDC trustline");
    expect(page).not.toContain("Raise the USDC limit");
  });
});

describe("the trustline in settings", () => {
  const settings = () => html(createElement(WalletSection, { address: ADDRESS }));

  it("promises payouts only as far as the limit goes", () => {
    expect(settings()).toContain("USDC trustline open, with room for 5 USDC. A larger payout cannot reach this wallet until its limit is raised.");
    read.account = holding("100.0000000", "100.0000000");
    expect(settings()).toContain("USDC trustline open, but it is at its limit, so payouts cannot reach this wallet.");
    read.account = holding("100.0000000", "922337203685.4775807");
    expect(settings()).toContain("USDC trustline open. Payouts can reach this wallet.");
  });
});

describe("a new wallet on mainnet", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("is shown its address, to copy, in the step that asks for XLM", async () => {
    vi.resetModules();
    vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", "mainnet");
    read.account = { kind: "no-account" };
    const { WalletOnboarding: OnMainnet } = await import("@/components/wallet-onboarding");
    const page = html(createElement(OnMainnet, { campaignSlug: "c", address: ADDRESS, x: X, amount: "10" }));
    const step = /Send XLM to this wallet.*?Sent it\? Check again/.exec(page)?.[0] ?? "";
    expect(step).toContain(`title="${ADDRESS}"`);
    expect(step).toContain(`Copy ${ADDRESS}`);
  });
});
