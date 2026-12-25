import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns } from "@/db/schema";
import { contestOnNet, FUNDER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/** Which button the funder's page offers where a step that was sent, somebody's money and the caps meet. */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, usdc: "100" }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
const funder = { pubkey: "G_FUNDER", roles: new Set(["funder"]) };
vi.mock("@/lib/current-user", () => ({ currentUser: async () => funder, viewer: async () => funder }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet(h.usdc) }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), FUNDER_MAX_OPEN_CAMPAIGNS: "2", FUNDER_MAX_OPEN_BUDGET: "10000" })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, usdc: "100" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

type Button = "on" | "off" | "gone";
async function page(): Promise<{ deploy: Button; fund: Button; close: Button; text: string }> {
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement);
  const button = (label: string): Button => {
    const tag = new RegExp(`<button[^>]*>(?:(?!</button>).)*(?:${label})`).exec(html)?.[0];
    return tag === undefined ? "gone" : /<button[^>]*\sdisabled=""/.test(tag) ? "off" : "on";
  };
  return {
    deploy: button("1 · Deploy escrow"),
    fund: button("2 · Fund budget"),
    close: button("Close campaign|Finish the close"),
    text: html.replace(/<[^>]+>/g, " ").replace(/&#x27;|’/g, "'").replace(/\s+/g, " "),
  };
}
/** The step lands, its answer is lost and Stellar cannot be asked. */
async function lost(step: "deploy" | "close") {
  c.net.plan("landed-then-throw");
  c.net.horizon = "down";
  expect(await said(c.press(step))).toMatch(/Stellar could not be asked whether it landed/);
  c.net.horizon = 0;
  c.net.tick(60_000);
}

it("while the outcome of the close is open, only that is offered, although the escrow holds the budget and a fund was once built", async () => {
  await c.press("deploy");
  await c.prepare("fund");
  c.net.tick(10 * 60_000);
  c.net.gift(await c.contractId(), "100");
  c.net.tick(60_000);
  expect(await page()).toMatchObject({ fund: "on", close: "on" });
  await lost("close");
  expect(await page()).toMatchObject({ fund: "gone", close: "on" });
});

/** Two other campaigns of the funder are open: as many as one funder may have. */
const capsUsedUp = () =>
  c.conn.insert(campaigns).values(
    [1, 2].map((n) => ({
      id: `cmp_other${n}`, slug: `other-${n}`, title: "Another", brief: "A brief long enough to pass validation.", rewardAmount: "5", prizes: ["5"], budget: "5",
      deadlineAt: new Date(Date.now() + 86_400_000), escrowContractId: `C_OTHER${n}`, fundedAt: new Date(), funderPubkey: FUNDER, disputeResolverPubkey: "G_DR",
    })),
  );

it("a deploy whose outcome is open can be looked up although other campaigns have used the caps up since", async () => {
  await lost("deploy");
  await capsUsedUp();
  const { deploy, text } = await page();
  expect(text).not.toMatch(/open campaigns in use/);
  expect(deploy).toBe("on");
  expect(await said(c.prepare("deploy"))).toMatch(/^deploy already confirmed/);
});

it("a draft past its deadline is not told to close another campaign first: nothing would let it start", async () => {
  await capsUsedUp();
  const { text: before } = await page();
  expect(before).toMatch(/close one first|open campaigns/i);
  await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.slug, "contest-1"));
  const { text } = await page();
  expect(text).toMatch(/Deadline passed/);
  expect(text).not.toMatch(/close one first|open campaigns/i);
});

it("waits a few seconds for the escrow and then shows what the records have", async () => {
  await c.press("deploy");
  await c.press("fund");
  await c.prepare("close");
  const wait = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0) => wait(fn, ms >= 1_000 ? ms / 100 : ms)) as typeof setTimeout);
  vi.spyOn(c.net, "readOnChain").mockImplementation(() => new Promise(() => undefined));
  expect((await page()).close).toBe("on");
});
