import { Keypair } from "@stellar/stellar-sdk";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps, roleGrants } from "@/db/schema";
import { hashOf } from "./contest-on-net";
import { makeTestDb } from "./db";
import { horizonAccount, horizonAccountsOnly } from "./funder-wallet";
import { Net } from "./walk-net";

/**
 * Some wallets send what they sign and tell the app nothing. The campaign page
 * sees the budget in the escrow and keeps Fund budget on for any fund the wallet
 * was given, so that one press records it. The route has to take that press from
 * an owner whose funder access was taken away meanwhile, too: nothing new is
 * signed by it.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, net: null as unknown, platform: { admin: "", ops: "", ledger: "" }, offered: [] as string[] }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ unstable_cache: (f: unknown) => f }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT ${to}`); },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("@/escrow", () => ({ getEscrow: () => world.net, getPlatformKeys: () => world.platform }));
// Only which button the page puts there.
vi.mock("@/components/escrow-actions", () => ({
  EscrowActions: (p: { stage: string; offerStep?: boolean; blocked?: boolean }) => {
    if (p.stage === "deployed" && p.offerStep !== false && p.blocked !== true) world.offered.push("Fund budget");
    return null;
  },
}));

const ORIGIN = "https://proofwork.test";
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const ID = "cmp_one";
let conn: Db;
let close: () => Promise<void>;
let net: Net;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.net = net = new Net();
  const [admin, ops, ledger] = [Keypair.random(), Keypair.random(), Keypair.random()];
  world.platform = { admin: admin.publicKey(), ops: ops.publicKey(), ledger: ledger.publicKey() };
  for (const [k, v] of Object.entries({
    DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), APP_HOSTS: ORIGIN,
    PLATFORM_ADMIN_SECRET: admin.secret(), PLATFORM_OPS_SECRET: ops.secret(), DECISION_LEDGER_SECRET: ledger.secret(), DEFAULT_DISPUTE_RESOLVER_PUBKEY: RESOLVER,
  })) vi.stubEnv(k, v);
  vi.stubGlobal("fetch", horizonAccountsOnly(() => ({ status: 200, body: horizonAccount("1000.0000000") })));
  await conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
  await conn.insert(campaigns).values({
    id: ID, slug: "contest-one", title: "Contest", brief: "A brief long enough to pass validation.", rewardAmount: "100", prizes: ["100"], budget: "100",
    deadlineAt: new Date(Date.now() + 30 * 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
  });
  world.jar.set("pw_session", (await import("@/lib/session")).encodeSession(FUNDER));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await close();
});

type Answer = { status: number; opId: string; unsignedXdr: string; message?: string; details?: { reason?: string } | null };
async function ask(body: unknown): Promise<Answer> {
  const { POST } = await import("@/app/api/campaigns/[id]/escrow/route");
  const req = new Request(`${ORIGIN}/api/campaigns/${ID}/escrow`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
  const res = await POST(req, { params: Promise.resolve({ id: ID }) });
  return { ...((await res.json()) as Omit<Answer, "status">), status: res.status };
}
async function page(): Promise<{ text: string; offered: string[] }> {
  world.offered = [];
  const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
  const html = renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-one" }) })) as ReactElement);
  return { text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "), offered: world.offered };
}

it("an owner without funder access can press the Fund budget that the page asks for", async () => {
  const d = await ask({ action: "prepare", kind: "deploy" });
  expect((await ask({ action: "submit", kind: "deploy", opId: d.opId, signedXdr: d.unsignedXdr })).status).toBe(200);
  net.tick(60_000);

  // Fund budget is pressed; the wallet sends what it signed by itself. Then funder access is taken away.
  const f = await ask({ action: "prepare", kind: "fund" });
  expect(net.walletSends(hashOf(f))).toBe(true);
  await conn.delete(roleGrants).where(eq(roleGrants.pubkey, FUNDER));
  net.tick(5 * 60_000);

  const { text, offered } = await page();
  expect(text).toMatch(/The fund transaction was sent and is not recorded yet\. Press Fund budget again/);
  expect(offered).toEqual(["Fund budget"]);

  // The press only looks the transaction up: nothing new is signed without the role.
  const sent = net.escrows.size;
  const answer = await ask({ action: "prepare", kind: "fund" });
  expect(answer, `the page says "Press Fund budget again" and the answer is ${answer.status} "${answer.message}"`).toMatchObject({ status: 409, details: { reason: "confirmed" } });
  const [c] = await conn.select().from(campaigns).where(eq(campaigns.id, ID));
  expect(c?.fundedAt).not.toBeNull();
  expect(net.escrows.size).toBe(sent);
  expect((await conn.select().from(escrowOps)).map((op) => `${op.kind} ${op.status}`).sort()).toEqual(["deploy confirmed", "fund confirmed"]);
});
