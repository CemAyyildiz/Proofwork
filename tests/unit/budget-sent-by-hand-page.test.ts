import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns, escrowOps } from "@/db/schema";
import { settleLostSteps } from "@/services/escrow-ops";
import { CAMPAIGN, contestOnNet, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * The funder sent the budget to the contract by hand, from another wallet. No
 * fund of this campaign brought it, so none is recorded and none is built any
 * more: the page says so, and offers the close that brings it back. Where Fund
 * budget was pressed before and nothing came of it, that is so once the job
 * has looked that press up.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, balance: async (): Promise<string> => "0" }));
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
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  h.db = c.conn;
  await c.press("deploy");
  h.balance = async () => c.net.escrows.get(await c.contractId())!.balance;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

const page = async () => renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement).replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");

const FILLED = "the escrow already holds 100 USDC from a transaction this app did not record. Close the campaign to get it back, or write to the operator";

/** Fund budget is pressed and the wallet's window closed: nothing is signed, and the transaction lapses. */
async function pressedInVain(): Promise<void> {
  await c.prepare("fund");
  c.net.tick(5 * 60_000);
}
/** The job looks that press up: it never landed. */
async function lookedUp(): Promise<void> {
  c.net.tick(15 * 60_000);
  expect(await settleLostSteps(c.net, c.conn)).toEqual({ landed: 0, over: 1 });
  expect((await c.conn.select().from(escrowOps)).find((op) => op.kind === "fund")).toMatchObject({ status: "intent", payload: { lookedUp: true } });
}

it.each([
  ["Fund budget was never pressed, before the deadline", false, false],
  ["Fund budget was never pressed, after the deadline", false, true],
  ["it was pressed in vain, before the deadline", true, false],
  ["it was pressed in vain, after the deadline", true, true],
])("a budget sent by hand is not taken for a fund, and gets no second one: %s", async (_, pressed, over) => {
  if (pressed) await pressedInVain();
  c.net.gift(await c.contractId(), "100");
  if (pressed) await lookedUp();
  if (over) await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
  // The press is refused, now and every other time.
  for (let i = 0; i < 2; i++) {
    expect(await said(c.prepare("fund"))).toBe(over ? "the deadline has passed, so this campaign can no longer be deployed or funded" : FILLED);
    c.net.tick(60_000);
  }
  const text = await page();
  expect(text).not.toMatch(/Fund budget|was sent and is not recorded/);
  expect(text).toContain("USDC, never funded");
  expect(text).toContain(over ? "Deadline passed" : `Cannot go live The${FILLED.slice(3)}.`);
  expect(text).toContain("This escrow holds 100 USDC although the campaign was never funded. To get the money back, close it: the dispute resolver then returns the money to your wallet");
  expect(text).toMatch(/Close campaign/);
});
