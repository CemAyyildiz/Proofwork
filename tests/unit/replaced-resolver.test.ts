import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, roleGrants } from "@/db/schema";
import { FakeEscrow } from "@/escrow/fake";
import { makeTestDb } from "./db";
import { horizonAccount, horizonAccountsOnly } from "./funder-wallet";

/**
 * The runbook for a lost or leaked resolver key: make a new one, set
 * DEFAULT_DISPUTE_RESOLVER_PUBKEY and redeploy. From then on the routes let no
 * budget into an escrow that names the old one, whether its campaign was
 * created after the change, only saved before it, or deployed and still empty.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, escrow: null as unknown, platform: { admin: "", ops: "", ledger: "" } }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/escrow", () => ({ getEscrow: () => world.escrow, getPlatformKeys: () => world.platform }));

const ORIGIN = "https://proofwork.test";
const FUNDER = Keypair.random().publicKey();
const OLD = Keypair.random().publicKey();
const NEW = Keypair.random().publicKey();

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

/** The site with `resolver` as DEFAULT_DISPUTE_RESOLVER_PUBKEY: fresh modules, as after a redeploy. */
async function redeployedWith(resolver: string): Promise<void> {
  vi.resetModules();
  vi.stubEnv("DEFAULT_DISPUTE_RESOLVER_PUBKEY", resolver);
  const { encodeSession } = await import("@/lib/session");
  world.jar.set("pw_session", encodeSession(FUNDER));
}

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.escrow = escrow = new FakeEscrow();
  const [admin, ops, ledger] = [Keypair.random(), Keypair.random(), Keypair.random()];
  world.platform = { admin: admin.publicKey(), ops: ops.publicKey(), ledger: ledger.publicKey() };
  for (const [k, v] of Object.entries({
    DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), APP_HOSTS: ORIGIN,
    PLATFORM_ADMIN_SECRET: admin.secret(), PLATFORM_OPS_SECRET: ops.secret(), DECISION_LEDGER_SECRET: ledger.secret(),
  })) vi.stubEnv(k, v);
  vi.stubGlobal("fetch", horizonAccountsOnly(() => ({ status: 200, body: horizonAccount("1000.0000000") })));
  await conn.insert(roleGrants).values({ pubkey: FUNDER, role: "funder" });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetModules();
  await close();
});

const post = (path: string, body: unknown) => new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
async function save(resolver: string): Promise<Response> {
  const { POST } = await import("@/app/api/campaigns/route");
  return POST(post("/api/campaigns", { title: "Launch week", brief: "A brief long enough to pass validation.", prizes: ["30", "10"], budget: "40", deadlineAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), disputeResolverPubkey: resolver }));
}
const saved = async (resolver: string) => ((await (await save(resolver)).json()) as { id: string }).id;
async function step(id: string, kind: "deploy" | "fund"): Promise<Response> {
  const { POST } = await import("@/app/api/campaigns/[id]/escrow/route");
  const call = (body: unknown) => POST(post(`/api/campaigns/${id}/escrow`, body), { params: Promise.resolve({ id }) });
  const prepared = await call({ action: "prepare", kind });
  if (prepared.status !== 200) return prepared;
  const { opId, unsignedXdr } = (await prepared.json()) as { opId: string; unsignedXdr: string };
  return call({ action: "submit", kind, opId, signedXdr: unsignedXdr });
}
const REFUSED = expect.stringContaining("names a dispute resolver key that Proofwork no longer uses");

it("a new campaign cannot name the old key", async () => {
  await redeployedWith(NEW);
  const res = await save(OLD);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ message: "dispute resolver must be Proofwork's resolver key on this deployment" });
});

it("no escrow is deployed for one that was only saved before", async () => {
  await redeployedWith(OLD);
  const id = await saved(OLD);
  await redeployedWith(NEW);
  const res = await step(id, "deploy");
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ message: REFUSED });
  expect(escrow.escrows.size).toBe(0);
});

it("no budget goes into an escrow that was deployed before and is still empty", async () => {
  await redeployedWith(OLD);
  const id = await saved(OLD);
  expect((await step(id, "deploy")).status).toBe(200);
  await redeployedWith(NEW);
  const res = await step(id, "fund");
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ message: REFUSED });
  const contractId = (await conn.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.escrowContractId!;
  expect((await escrow.getEscrow(contractId)).balance).toBe("0");
});
