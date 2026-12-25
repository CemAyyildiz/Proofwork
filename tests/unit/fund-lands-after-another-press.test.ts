import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns, roleGrants } from "@/db/schema";
import { AppError } from "@/lib/errors";
import { CAMPAIGN, contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * As `fund-lands-late-pages`, with one press more: the funder does what the
 * page says ("press again"), no second transaction goes out, and the first
 * fund lands afterwards. The list, the operator's table and the public page
 * have to say what the campaign page says: the budget was sent.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, resolver: "", user: null as unknown }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/config/env", async (original) => ({ ...(await original<object>()), pinnedDisputeResolver: () => h.resolver }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => null }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("0") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");
const { default: PublicPage } = await import("@/app/(public)/c/[slug]/page");

const read = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement).replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");
const funder = { pubkey: FUNDER, roles: new Set(["funder"]) };
const ops = { pubkey: "G_OPERATOR", roles: new Set(["ops"]) };

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, resolver: RESOLVER, user: funder });
  await c.conn.insert(roleGrants).values([{ pubkey: FUNDER, role: "funder" }, { pubkey: ops.pubkey, role: "ops" }]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

it.each([
  ["left alone after the first press", async () => undefined],
  [
    "pressed again, and Trustless Work gives no answer",
    async () => {
      vi.spyOn(c.net, "buildFund").mockRejectedValue(new AppError("ESCROW", "Trustless Work did not answer. Try again in a minute"));
      expect(await said(c.press("fund"))).toBe("Trustless Work did not answer. Try again in a minute");
    },
  ],
  ["pressed again, and cancelled in the wallet, which is asked for a second signature", async () => void (await c.prepare("fund"))],
])("a fund that lands late waits on the funder on every page: %s", async (_, again) => {
  await c.press("deploy");
  c.net.plan("lands-late", 0, 70_000);
  await said(c.press("fund"));
  await again();
  c.net.tick(60_000);
  expect((await c.net.readOnChain(await c.contractId())).balance).toBe("100");
  await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));

  expect(await read(CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) }))).toContain("USDC, sent and not recorded yet");
  const list = await read(CampaignsPage());
  const visitor = await read(PublicPage({ params: Promise.resolve({ slug: "contest-1" }), searchParams: Promise.resolve({}) }));
  h.user = ops;
  const table = await read(AdminPage({ searchParams: Promise.resolve({}) }));
  expect.soft(list).toContain("USDC budget, sent and not recorded yet");
  expect.soft(list).not.toContain("never funded");
  expect.soft(table).toContain("sent and not recorded yet");
  expect.soft(table).not.toContain("not funded");
  expect.soft(visitor).not.toMatch(/never funded/i);
});
