import { Keypair } from "@stellar/stellar-sdk";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { roleGrants } from "@/db/schema";
import { contestOnNet, FUNDER, RESOLVER, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * How long the funder's page takes while the Stellar RPC accepts a request and
 * never answers it. Vercel stops a page after the `maxDuration` of its layout,
 * whatever is still being sent, so the page and the balance line that streams
 * in after it have to fit in together. Timers run on a fake clock here.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown, resolver: "", user: null as null | { pubkey: string; roles: Set<string> }, view: new Map<unknown, Map<string, unknown>>() }));
// As in a server render: what one page view asked for once is not asked for again.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  cache: (fn: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const asked = h.view.get(fn) ?? new Map<string, unknown>();
    h.view.set(fn, asked);
    const key = JSON.stringify(args);
    if (!asked.has(key)) asked.set(key, fn(...args));
    return asked.get(key);
  },
}));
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
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { EscrowBalance } = await import("@/components/escrow-balance");
const PAGE_LIMIT_MS = Number(/export const maxDuration = (\d+);/.exec(readFileSync("src/app/(workspace)/layout.tsx", "utf8"))?.[1]) * 1000;

let c: Contest;
beforeEach(async () => {
  for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43) })) vi.stubEnv(k, v);
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net, resolver: RESOLVER, user: { pubkey: FUNDER, roles: new Set(["funder"]) }, view: new Map() });
  await c.conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

/** One view of the page while the RPC is silent: when the page stood, when the balance line was there too, and how often the escrow was asked for. */
async function view(): Promise<{ page: number; all: number; reads: number }> {
  // As the reader does it: a request that got no answer is given up after ten seconds.
  const reads = vi.spyOn(c.net, "readOnChain").mockImplementation(() => new Promise((_, no) => setTimeout(() => no(new Error("no answer")), 10_000)));
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() });
  const from = Date.now();
  let [page, all] = [0, 0];
  const work = (async () => {
    await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) });
    page = Date.now() - from;
    await EscrowBalance({ slug: "contest-1", contractId: await c.contractId() });
    all = Date.now() - from;
  })();
  while (all === 0 && Date.now() - from < 60_000) {
    // The database answers in between, outside the clock.
    for (let i = 0; i < 50; i++) await new Promise(setImmediate);
    await vi.advanceTimersByTimeAsync(100);
  }
  await work;
  return { page, all, reads: reads.mock.calls.length };
}

describe("the funder's page while Stellar's RPC does not answer", () => {
  it("has a limit", () => {
    expect(PAGE_LIMIT_MS).toBe(15_000);
  });

  it("with a prize to release, after a Close that was pressed once and cancelled in the wallet", async () => {
    await c.press("deploy");
    await c.press("fund");
    await c.passed();
    await c.prepare("close");
    c.net.tick(10 * 60_000);
    expect(await said(c.approve())).toBe("done");
    const { page, all, reads } = await view();
    expect(page).toBeLessThanOrEqual(5_000);
    expect(all).toBeLessThanOrEqual(11_000);
    expect(reads).toBe(1);
  });

  it("with an escrow that waits for its budget", async () => {
    await c.press("deploy");
    await c.prepare("fund");
    await c.prepare("close").catch(() => undefined);
    c.net.tick(10 * 60_000);
    const { page, all, reads } = await view();
    expect(page).toBeLessThanOrEqual(9_000);
    expect(all).toBeLessThanOrEqual(11_000);
    expect(reads).toBe(1);
  });
});
