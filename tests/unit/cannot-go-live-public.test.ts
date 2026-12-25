import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { campaigns } from "@/db/schema";
import { makeTestDb } from "./db";
import { wallet } from "./funder-wallet";

/**
 * A campaign that was saved with twelve prizes, or with a resolver key the
 * site no longer uses, "can no longer be deployed or funded", as its own page
 * says. The same page and the public one must not promise beside it that the
 * budget and the prizes are still to come. A sealed draft and one past its
 * deadline say "never funded" already (`tooLateToFund`).
 */
const world = vi.hoisted(() => ({ conn: undefined as unknown, user: null as null | { pubkey: string; roles: Set<string> } }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => world.user, viewer: async () => world.user, requireUser: async () => world.user }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  usePathname: () => "/campaigns",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: () => { throw new Error("NEXT_REDIRECT"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => "0", cachedEscrowBalance: async () => "0", within: async (p: Promise<unknown>) => p, settledOutside: async () => null }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const [FUNDER, RESOLVER, OLD] = [Keypair.random().publicKey(), Keypair.random().publicKey(), Keypair.random().publicKey()];
for (const [k, v] of Object.entries({ DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), DEFAULT_DISPUTE_RESOLVER_PUBKEY: RESOLVER })) vi.stubEnv(k, v);
for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
const { default: FundersPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: PublicPage } = await import("@/app/(public)/c/[slug]/page");

let close: () => Promise<void>;
beforeAll(async () => {
  const { db: conn, close: end } = await makeTestDb();
  [world.conn, close] = [conn, end];
  const base = { brief: "Write about our wallet and link to it.", budget: "120", deadlineAt: new Date(Date.now() + 30 * 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER };
  await conn.insert(campaigns).values([
    { ...base, id: "cmp_many", slug: "many", title: "Twelve prizes", rewardAmount: "10", prizes: Array<string>(12).fill("10") },
    { ...base, id: "cmp_key", slug: "key", title: "Old key", rewardAmount: "60", prizes: ["60", "60"], disputeResolverPubkey: OLD },
  ]);
});
afterAll(() => close());

const words = (page: ReactElement) => renderToStaticMarkup(page).replace(/<style[\s\S]*?<\/style>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;|’/g, "'").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
const params = (slug: string) => Promise.resolve({ slug });

describe.each(["many", "key"])("a campaign that can no longer be deployed or funded (%s)", (slug) => {
  it("does not promise its funder on the same page that the budget and the prizes are still to come", async () => {
    world.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
    const page = words((await FundersPage({ params: params(slug) })) as ReactElement);
    expect(page).toContain("so it can no longer be deployed or funded");
    for (const untrue of ["not in escrow yet", "given after the deadline"]) expect.soft(page, untrue).not.toContain(untrue);
  });

  it("does not tell a visitor that it opens when it is funded", async () => {
    world.user = null;
    const page = words((await PublicPage({ params: params(slug), searchParams: Promise.resolve({}) })) as ReactElement);
    for (const untrue of ["Opens when funded", "Not funded yet", "once funded", "not in escrow yet"]) expect.soft(page, untrue).not.toContain(untrue);
  });
});
