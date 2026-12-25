import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns, roleGrants } from "@/db/schema";
import { CAMPAIGN, contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * A campaign that can no longer be funded promises no budget and no prize any
 * more. That holds for every reason of "Cannot go live", not for the
 * founder-sealed one alone.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, user: null as unknown, resolver: "" }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/config/env", async (original) => ({ ...(await original<object>()), pinnedDisputeResolver: () => h.resolver }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { prepareDeploy } = await import("@/services/campaign");
const { openGate } = await import("./funder-wallet");

const read = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement).replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " ");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, user: { pubkey: FUNDER, roles: new Set(["funder"]) }, resolver: RESOLVER });
  await c.conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

it.each<[string, Partial<typeof campaigns.$inferInsert>, string]>([
  ["it is founder-sealed", { founderSealedReview: true }, RESOLVER],
  ["it promises more prizes than one escrow can pay", { prizes: [...Array<string>(8).fill("10"), ...Array<string>(4).fill("5")] }, RESOLVER],
  ["it names a resolver key the site no longer uses", {}, "G_NEW_RESOLVER"],
])("a draft that cannot go live because %s promises its funder no budget and no prize", async (_, saved, resolver) => {
  h.resolver = resolver;
  if (Object.keys(saved).length > 0) await c.conn.update(campaigns).set(saved).where(eq(campaigns.id, CAMPAIGN));
  const actor = { pubkey: FUNDER, platformAdmin: "G_ADMIN", platformOps: "G_OPS", pinnedDisputeResolver: resolver };
  expect(await said(prepareDeploy(CAMPAIGN, actor, c.net, openGate(), c.conn))).toContain("can no longer be deployed or funded");

  const page = await read(CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) }));
  const list = await read(CampaignsPage());
  expect(page).toContain("Cannot go live");
  expect(list).toContain("Cannot go live");

  expect.soft(page).toContain("This campaign can no longer go live, so deploy and fund are not offered.");
  expect.soft(page).toContain("USDC, never funded");
  expect.soft(page).not.toMatch(/not in escrow yet|given after the deadline/);
  expect.soft(list).toContain("USDC budget, never funded");
  expect.soft(list).not.toMatch(/not in escrow yet|prizes once funded/);
});

it("a draft whose deadline is over says so, and that deploy and fund are not offered for it", async () => {
  await c.conn.update(campaigns).set({ deadlineAt: new Date("2026-03-01T12:00:00Z") });
  const page = await read(CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) }));
  expect(page).toContain("Deadline passed 1 Mar · 12:00 UTC. This campaign can take no submissions, so deploy and fund are not offered.");
});
