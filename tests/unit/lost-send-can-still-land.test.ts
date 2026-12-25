import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { escrowOps, roleGrants } from "@/db/schema";
import { AppError } from "@/lib/errors";
import { prepareFund } from "@/services/campaign";
import { CAMPAIGN, contestOnNet, FUNDER, said, type Contest } from "./contest-on-net";
import { LIMITS, wallet } from "./funder-wallet";

/**
 * A fund whose send was lost can still land for minutes. The funder presses
 * again, as the page asks, and the press ends before a new transaction is
 * built: the provider is still down, or the wallet has paid the budget already
 * and reads as short of it. The step's note must not say then that the first
 * one did not get onto Stellar and no longer can: it still can, or it has.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, user: null as unknown }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("0") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

const read = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement).replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, user: { pubkey: FUNDER, roles: new Set(["funder"]) } });
  await c.conn.insert(roleGrants).values([{ pubkey: FUNDER, role: "funder" }]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

it("does not say that a lost fund can no longer land while it still can", async () => {
  await c.press("deploy");
  // The provider answers with an error, and the transaction gets into a ledger 100 seconds later: its envelope lives two minutes.
  c.net.plan("lands-late", 0, 100_000);
  expect(await said(c.press("fund"))).toMatch(/was sent, but Stellar does not show it yet/);

  // A minute later, as the page says. The provider still answers with errors.
  c.net.tick(30_000);
  vi.spyOn(c.net, "buildFund").mockRejectedValueOnce(new AppError("ESCROW", "Trustless Work did not answer", { path: "/escrow/multi-release/fund-escrow", status: 503 }));
  expect(await said(c.prepare("fund"))).toMatch(/Trustless Work did not answer/);
  expect(c.net.waiting, "the first one can still land").toBe(1);

  const row = (await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "fund")))[0]!;
  expect.soft(row.error).not.toMatch(/no longer can/);
  const page = await read(CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) }));
  expect.soft(page).not.toContain("did not get onto Stellar, and it no longer can");

  // And it does land.
  c.net.tick(120_000);
  expect((await c.net.readOnChain(await c.contractId())).balance).toBe("100");
});

it("does not say so of a fund that has landed, while Horizon and the RPC node are 50 seconds behind", async () => {
  await c.press("deploy");
  c.net.tick(60 * 60_000);
  c.net.horizon = 50_000;
  c.net.rpc = 50_000;
  c.net.plan("landed-then-throw");
  expect(await said(c.press("fund"))).toMatch(/was sent, but/);
  // The wallet held just the budget, so it reads as short of it now.
  const again = prepareFund(CAMPAIGN, { pubkey: FUNDER }, c.net, { limits: LIMITS, account: async () => wallet("0") }, c.conn);
  await expect(again).rejects.toThrow(/USDC/);
  expect((await c.net.getEscrow(await c.contractId())).balance).toBe("100");

  const row = (await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "fund")))[0]!;
  expect(row.error).not.toMatch(/did not get onto Stellar/);
});
