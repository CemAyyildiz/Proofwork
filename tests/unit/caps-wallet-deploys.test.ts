import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, roleGrants } from "@/db/schema";
import { hashOf } from "./contest-on-net";
import { makeTestDb } from "./db";
import { horizonAccount, horizonAccountsOnly } from "./funder-wallet";
import { Net } from "./walk-net";

/**
 * One funder can have 2 campaigns open and 100 USDC of open budget in total
 * (README, /custody). Several drafts can be prepared while the funder is under
 * the caps, so they are looked at again when Proofwork sends a deploy
 * (`confirmDeploy`). A deploy the wallet sent by itself never comes by there:
 * the next press of Deploy records it, and no later step looks at the caps.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, net: null as unknown, platform: { admin: "", ops: "", ledger: "" } }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("@/escrow", () => ({ getEscrow: () => world.net, getPlatformKeys: () => world.platform }));

const ORIGIN = "https://proofwork.test";
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const DRAFTS = ["cmp_one", "cmp_two", "cmp_three"];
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
    PLATFORM_ADMIN_SECRET: admin.secret(), PLATFORM_OPS_SECRET: ops.secret(), DECISION_LEDGER_SECRET: ledger.secret(),
    DEFAULT_DISPUTE_RESOLVER_PUBKEY: RESOLVER, FUNDER_MAX_OPEN_CAMPAIGNS: "2", FUNDER_MAX_OPEN_BUDGET: "100",
  })) vi.stubEnv(k, v);
  vi.stubGlobal("fetch", horizonAccountsOnly(() => ({ status: 200, body: horizonAccount("1000.0000000") })));
  await conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
  await conn.insert(campaigns).values(
    DRAFTS.map((id) => ({
      id, slug: `contest-${id.slice(4)}`, title: "Contest", brief: "A brief long enough to pass validation.", rewardAmount: "40", prizes: ["40"], budget: "40",
      deadlineAt: new Date(Date.now() + 30 * 86_400_000), funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER,
    })),
  );
  world.jar.set("pw_session", (await import("@/lib/session")).encodeSession(FUNDER));
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await close();
});

type Answer = { status: number; opId: string; unsignedXdr: string; message?: string; details?: { reason?: string } | null };
async function ask(id: string, body: unknown): Promise<Answer> {
  const { POST } = await import("@/app/api/campaigns/[id]/escrow/route");
  const req = new Request(`${ORIGIN}/api/campaigns/${id}/escrow`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
  const res = await POST(req, { params: Promise.resolve({ id }) });
  return { ...((await res.json()) as Omit<Answer, "status">), status: res.status };
}
const prepare = (id: string, kind: "deploy" | "fund") => ask(id, { action: "prepare", kind });
/** Fund budget, pressed and signed: "done", or what the funder reads. */
async function fund(id: string): Promise<string> {
  const op = await prepare(id, "fund");
  const end = op.status === 200 ? await ask(id, { action: "submit", kind: "fund", opId: op.opId, signedXdr: op.unsignedXdr }) : op;
  net.tick(60_000);
  return end.status === 200 ? "done" : (end.message ?? "");
}

describe("the caps of one funder", () => {
  it("hold for campaigns whose deploy the wallet sent by itself", async () => {
    // Deploy is pressed once on each draft. The wallet sends what it signs and the app hears nothing of it.
    for (const id of DRAFTS) {
      const op = await prepare(id, "deploy");
      expect(op.status).toBe(200);
      expect(net.walletSends(hashOf(op))).toBe(true);
      net.tick(60_000);
    }
    // The next press of Deploy finds each of them on chain and records it.
    for (const id of DRAFTS) expect(await prepare(id, "deploy")).toMatchObject({ status: 409, details: { reason: "confirmed" } });

    const answers: string[] = [];
    for (const id of DRAFTS) answers.push(await fund(id));
    const rows = await conn.select().from(campaigns);
    const inEscrow = [...net.escrows.values()].reduce((sum, e) => sum + Number(e.balance), 0);
    expect({ funded: rows.filter((c) => c.fundedAt).length <= 2, usdc: inEscrow <= 100 }, `${rows.filter((c) => c.fundedAt).length} campaigns are funded and hold ${inEscrow} USDC; the answers were: ${answers.join(" | ")}`).toEqual({ funded: true, usdc: true });
    // Nobody is locked in: the refusal names the cap.
    expect(answers.filter((a) => a !== "done").join()).toMatch(/limit/);
  });
});
