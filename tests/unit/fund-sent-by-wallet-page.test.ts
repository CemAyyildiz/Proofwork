import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { contestOnNet, hashOf, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * Some wallets send what they sign. The budget is then in the escrow with no
 * fund recorded, and the page says "press Fund budget first: that records it
 * and nothing more leaves your wallet". That press has to be possible, also
 * for a wallet that held just the budget and reads as short of it now.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, balance: async (): Promise<string> => "0", usdc: "100" }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
const funder = { pubkey: "G_FUNDER", roles: new Set(["funder"]) };
vi.mock("@/lib/current-user", () => ({ currentUser: async () => funder, viewer: async () => funder }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/services/escrow-balance", async (original) => ({ ...(await original<object>()), ledgerBalance: async () => h.balance(), within: async (p: Promise<unknown>) => p }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet(h.usdc) }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  h.db = c.conn;
  h.usdc = "100";
  h.balance = async () => "0";
  await c.press("deploy");
  const contractId = await c.contractId();
  h.balance = async () => c.net.escrows.get(contractId)!.balance;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

async function page(): Promise<{ fund: "on" | "off" | "gone"; text: string }> {
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement);
  const tag = /<button[^>]*>(?:(?!<\/button>).)*2 · Fund budget/.exec(html)?.[0];
  return {
    fund: tag === undefined ? "gone" : /<button[^>]*\sdisabled=""/.test(tag) ? "off" : "on",
    text: html.replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " "),
  };
}

it("the button is on before the fund, and off for a wallet that is short of the budget while the escrow is empty", async () => {
  expect((await page()).fund).toBe("on");
  h.usdc = "40";
  expect((await page()).fund).toBe("off");
});

it.each([["gives it back signed too", true], ["gives nothing back", false]])("the wallet sends the fund by itself and %s: the page's own way out can be pressed", async (_, givesBack) => {
  const op = await c.prepare("fund");
  expect(c.net.walletSends(hashOf(op))).toBe(true);
  // The wallet held just the budget.
  h.usdc = "0";
  if (givesBack) expect(await said(c.confirm("fund", op))).toContain("Reload the page and press Fund budget to record it; nothing more leaves your wallet");
  c.net.tick(60_000);

  const after = await page();
  expect(after.text).toContain("If you sent it from here, press Fund budget first: that records it and nothing more leaves your wallet.");
  // The press would do just that: the server finds the fund, records it and asks the wallet for nothing.
  await expect(c.prepare("fund")).rejects.toMatchObject({ details: { reason: "confirmed", txHash: hashOf(op) } });
  expect((await c.campaign()).fundedAt).not.toBeNull();

  expect.soft(after.fund).toBe("on");
  expect.soft(after.text).not.toContain("Next step · blocked");
});
