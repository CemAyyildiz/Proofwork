import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns, escrowOps, roleGrants } from "@/db/schema";
import { CAMPAIGN, contestOnNet, FUNDER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * A fund whose send ended in an error is recorded as failed. When it landed
 * all the same, the campaign page finds the budget in the escrow and asks for
 * the press that records it. The funder's list and the operator's table have
 * to say the same: nobody looks further when they say that it is over.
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
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");

const read = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement).replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");
const funder = { pubkey: FUNDER, roles: new Set(["funder"]) };
const ops = { pubkey: "G_OPERATOR", roles: new Set(["ops"]) };

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, user: funder });
  await c.conn.insert(roleGrants).values([{ pubkey: FUNDER, role: "funder" }, { pubkey: ops.pubkey, role: "ops" }]);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

it("a fund that landed after its error waits on the funder on every page, also after the deadline", async () => {
  await c.press("deploy");
  // The provider gives an error, and the transaction lands 45 seconds after it was sent.
  c.net.plan("lands-late", 0, 45_000);
  await said(c.press("fund"));
  c.net.tick(60_000);
  expect((await c.conn.select().from(escrowOps).where(eq(escrowOps.kind, "fund")))[0]).toMatchObject({ status: "submitted" });
  expect((await c.net.readOnChain(await c.contractId())).balance).toBe("100");
  await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, CAMPAIGN));
  c.net.tick(10 * 60_000);

  const page = await read(CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) }));
  expect(page).toContain("USDC, sent and not recorded yet");
  expect(page).toContain("Press Fund budget again");
  const list = await read(CampaignsPage());
  h.user = ops;
  const table = await read(AdminPage({ searchParams: Promise.resolve({}) }));

  // The page is right: one press records the fund, and nothing else does it.
  h.user = funder;
  await expect(c.prepare("fund")).rejects.toMatchObject({ details: { reason: "confirmed" } });

  expect.soft(list).toContain("USDC budget, sent and not recorded yet");
  expect.soft(list).not.toContain("never funded");
  expect.soft(list).toContain("Fund 100 USDC");
  expect.soft(table).toContain("sent and not recorded yet");
  expect.soft(table).not.toContain("not funded");
});
