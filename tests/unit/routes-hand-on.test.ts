import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisions, escrowOps, payouts, roleGrants, submissions } from "@/db/schema";
import { FakeX } from "@/x/fake";
import { hashOf } from "./contest-on-net";
import { makeTestDb } from "./db";
import { horizonAccount, horizonAccountsOnly } from "./funder-wallet";
import { Net } from "./walk-net";

/** What three routes hand on to the services beneath them: the caps, the wish for a check only, and when the run began. */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown, net: null as unknown, x: null as unknown, platform: { admin: "", ops: "", ledger: "" } }));
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("@/escrow", () => ({ getEscrow: () => world.net, getPlatformKeys: () => world.platform }));
vi.mock("@/x", () => ({ getX: () => world.x }));

const ORIGIN = "https://proofwork.test";
const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const SECRET = "c".repeat(40);
const DRAFTS = ["cmp_one", "cmp_two", "cmp_three"];
let conn: Db;
let close: () => Promise<void>;
let net: Net;
let x: FakeX;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  ({ db: conn, close } = await makeTestDb());
  Object.assign(world, { conn, net: (net = new Net()), x: (x = new FakeX()) });
  const [admin, ops, ledger] = [Keypair.random(), Keypair.random(), Keypair.random()];
  world.platform = { admin: admin.publicKey(), ops: ops.publicKey(), ledger: ledger.publicKey() };
  for (const [k, v] of Object.entries({
    DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), APP_HOSTS: ORIGIN, CRON_SECRET: SECRET,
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

type Answer = { status: number; opId: string; unsignedXdr: string; message?: string };
async function ask(path: "escrow" | "payouts", id: string, body: unknown): Promise<Answer> {
  const { POST } = path === "escrow" ? await import("@/app/api/campaigns/[id]/escrow/route") : await import("@/app/api/campaigns/[id]/payouts/route");
  const req = new Request(`${ORIGIN}/api/campaigns/${id}/${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify(body) });
  const res = await POST(req, { params: Promise.resolve({ id }) });
  return { ...((await res.json()) as Omit<Answer, "status">), status: res.status };
}
const prepare = (id: string, kind: "deploy" | "fund") => ask("escrow", id, { action: "prepare", kind });
const submit = (id: string, kind: "deploy" | "fund", op: Answer) => ask("escrow", id, { action: "submit", kind, opId: op.opId, signedXdr: op.unsignedXdr });

it("a signed deploy is held to the configured caps once more before it is sent", async () => {
  expect((await submit("cmp_one", "deploy", await prepare("cmp_one", "deploy"))).status).toBe(200);
  // The second one is sent by the wallet, so the third is still handed out: two campaigns are allowed.
  const second = await prepare("cmp_two", "deploy");
  expect(net.walletSends(hashOf(second))).toBe(true);
  const third = await prepare("cmp_three", "deploy");
  expect(third.status).toBe(200);
  net.tick(5_000);
  expect((await prepare("cmp_two", "deploy")).status).toBe(409);
  expect((await conn.select().from(campaigns)).filter((c) => c.escrowContractId !== null)).toHaveLength(2);

  expect(await submit("cmp_three", "deploy", third)).toMatchObject({ status: 409, message: expect.stringMatching(/limit/) });
  expect((await conn.select().from(campaigns)).filter((c) => c.escrowContractId !== null)).toHaveLength(2);
});

it.each([
  ["prizes", { winners: [{ submissionId: "sub_1", place: 1 }] }],
  ["payouts per post", { submissionIds: ["sub_1"] }],
])("a check of the selection promises nothing yet: %s", async (kind, selection) => {
  if (kind !== "prizes") await conn.update(campaigns).set({ prizes: null });
  for (const step of ["deploy", "fund"] as const) expect((await submit("cmp_one", step, await prepare("cmp_one", step))).status).toBe(200);
  x.addPost("101", "111");
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_one", contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/101", postId: "101", status: "decided" });
  await conn.insert(decisions).values({ id: "dec_1", submissionId: "sub_1", reviewerPubkey: "G_REV", outcome: "PASS", reasonCode: "R00_PASS", signals: {}, note: "", canonicalJson: "{}", decisionHash: "h", ledgerKey: "pw:s1" });
  await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - 60_000) }).where(eq(campaigns.id, "cmp_one"));

  const pick = { action: "approve", ...selection };
  expect((await ask("payouts", "cmp_one", { ...pick, dryRun: true })).status).toBe(200);
  expect(await conn.select().from(payouts)).toEqual([]);
  expect([...net.escrows.values()][0]!.milestones).toHaveLength(1);
  expect((await ask("payouts", "cmp_one", pick)).status).toBe(200);
  expect([...net.escrows.values()][0]!.milestones).toHaveLength(2);
});

it("a sweep that took half a minute leaves the lost steps to the next run, which has the time for them", async () => {
  const lost = await prepare("cmp_one", "deploy");
  expect(lost.status).toBe(200);
  net.tick(60 * 60_000);
  await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_two", contributorPubkey: "G_C1", workUrl: "https://x.com/a/status/101", postId: "101" });
  await conn.update(campaigns).set({ fundedAt: new Date() }).where(eq(campaigns.id, "cmp_two"));
  x.addPost("101", "111");
  const { POST } = await import("@/app/api/cron/posts/route");
  const run = async () => (await POST(new Request(`${ORIGIN}/api/cron/posts`, { method: "POST", headers: { authorization: `Bearer ${SECRET}` } }))).status;
  const asked = vi.spyOn(net, "txSucceeded");
  const answer = x.postsStatus.bind(x);
  vi.spyOn(x, "postsStatus").mockImplementationOnce(async (...args) => {
    net.tick(31_000);
    return answer(...args);
  });
  expect(await run()).toBe(200);
  expect(asked).not.toHaveBeenCalled();
  net.tick(15 * 60_000);
  expect(await run()).toBe(200);
  expect(asked).toHaveBeenCalledTimes(1);
  expect((await conn.select().from(escrowOps))[0]?.payload).toMatchObject({ lookedUp: true });
});
