import { Keypair } from "@stellar/stellar-sdk";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { campaigns, roleGrants } from "@/db/schema";
import { settleLostSteps } from "@/services/escrow-ops";
import { createSubmission } from "@/services/submission";
import { contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * A step that went out and never landed keeps a note: what became of it, and "Press again to build a new one". The
 * campaign can have moved on meanwhile, to where that step is not offered any more or its button is off. The page then
 * says what became of it and asks for nothing.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, resolver: "", usdc: "1000", user: null as null | { pubkey: string; roles: Set<string> } }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/config/env", async (original) => ({ ...(await original<object>()), pinnedDisputeResolver: () => h.resolver }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet(h.usdc) }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, resolver: RESOLVER, usdc: "1000", user: { pubkey: FUNDER, roles: new Set(["funder"]) } });
  await c.conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

const words = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
/** The notes of the activity log, and the names of the buttons that are on. */
const read = async () => {
  const page = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement);
  return {
    log: words(page.slice(page.indexOf("On-chain activity"), page.indexOf("<aside"))),
    on: [...page.matchAll(/<button([^>]*)>((?:(?!<\/button>).)*)<\/button>/g)].filter((m) => !/\sdisabled=""/.test(m[1]!)).map((m) => words(m[2]!)),
  };
};
/** The step is sent, its reply is lost and it never lands. The scheduled job says so a quarter of an hour later. */
const lost = async (step: "deploy" | "fund" | "close") => {
  c.net.plan("throw");
  await said(c.confirm(step, await c.prepare(step)));
  c.net.tick(15 * 60_000);
  expect(await settleLostSteps(c.net, c.conn)).toEqual({ landed: 0, over: 1 });
};
const before = { deploy: async () => undefined, fund: async () => { await c.press("deploy"); }, close: async () => { await c.press("deploy"); await c.press("fund"); } };
const BUTTON = { deploy: "1 · Deploy escrow", fund: "2 · Fund budget", close: "Close campaign" };
const FACT = "this transaction did not get onto Stellar, and it no longer can";

it.each(["deploy", "fund", "close"] as const)("says what became of a lost %s and asks for another press, for which the button is there", async (step) => {
  await before[step]();
  await lost(step);
  const { log, on } = await read();
  expect(log).toContain(`${FACT}. Press again to build a new one`);
  expect(on).toContain(BUTTON[step]);
});

const deadlineOver = async () => { await c.conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }); };
const newResolverKey = async () => { h.resolver = "G_NEW"; };
const roleRevoked = async () => { h.user = { pubkey: FUNDER, roles: new Set() }; await c.conn.delete(roleGrants); };
const emptyWallet = async () => { h.usdc = "1"; };
const postCameIn = async () => {
  const entered = createSubmission({ campaignSlug: "contest-1", workUrl: "https://x.com/a/status/1" }, { pubkey: Keypair.random().publicKey() }, c.conn, async () => true, async () => null, async () => ({ found: true, authorId: "x1", latestId: null }), async () => ({ xUserId: "x1" }));
  expect(await said(entered)).toBe("done");
};

it.each([
  ["deploy", "the deadline is over", deadlineOver],
  ["fund", "the deadline is over", deadlineOver],
  ["deploy", "the resolver key was changed", newResolverKey],
  ["fund", "the resolver key was changed", newResolverKey],
  ["fund", "the funder role was revoked", roleRevoked],
  ["fund", "the wallet no longer holds the budget", emptyWallet],
  ["close", "a post came in", postCameIn],
] as const)("says what became of a lost %s and asks for nothing when %s", async (step, _what, change) => {
  await before[step]();
  await lost(step);
  await change();
  const { log, on } = await read();
  expect(on).not.toContain(BUTTON[step]);
  expect(log).toContain(FACT);
  expect(log).not.toMatch(/press again/i);
});

it("asks for another press of a release only while its prize can be released", async () => {
  await before.close();
  await c.passed(1);
  await c.approve(1);
  c.net.plan("throw");
  await said(c.confirm("release", await c.prepare("release")));
  expect((await read()).log).toContain("the release transaction was sent, but Stellar does not show it yet. Reload the page in a minute and press again");

  // The funder released it with another client in the end.
  c.net.tick(10 * 60_000);
  const id = await c.contractId();
  await c.net.elsewhere(async () => c.net.submit((await c.net.buildRelease(id, FUNDER, [1]))[0]!.unsignedXdr));
  c.net.tick(10 * 60_000);
  const { log } = await read();
  expect(log).toContain("the release transaction was sent, but Stellar does not show it yet");
  expect(log).not.toMatch(/press again/i);
});
