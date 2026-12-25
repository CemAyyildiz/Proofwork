import { Keypair } from "@stellar/stellar-sdk";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { txHashOf } from "@/lib/tx";
import { confirmDeploy, createCampaign, prepareDeploy, prepareFund } from "@/services/campaign";
import { settleLostSteps } from "@/services/escrow-ops";
import { makeTestDb } from "./db";
import { LIMITS, openGate, wallet } from "./funder-wallet";
import { Net } from "./walk-net";

/**
 * A funder limit stops a step, and the page says what to do about it. The
 * campaign that takes the room may be one with no Close on it: one deployed and
 * never funded has "Abandon", and one whose deploy was sent and is not recorded
 * reads as a draft and has neither, until its Deploy is pressed once more. So
 * "close" alone would leave its funder with nothing to press.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, escrow: undefined as unknown, user: null as { pubkey: string; roles: Set<string> } | null }));
vi.mock("@/db/client", () => ({ get db() { return h.db; } }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT ${to}`); },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/services/escrow-balance", () => ({
  ledgerBalance: async (id: string) => (await (h.escrow as Net).readOnChain(id)).balance,
  within: async (p: Promise<unknown>) => p,
  closeShown: async () => false,
  settledOutside: async () => null,
}));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: NewCampaignPage } = await import("@/app/(workspace)/campaigns/new/page");

const FUNDER = Keypair.random().publicKey();
const RESOLVER = Keypair.random().publicKey();
const actor = { pubkey: FUNDER, platformAdmin: Keypair.random().publicKey(), platformOps: Keypair.random().publicKey() };
let conn: Db;
let close: () => Promise<void>;
let net: Net;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  for (const [k, v] of Object.entries({
    DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), PLATFORM_ADMIN_SECRET: Keypair.random().secret(),
    PLATFORM_OPS_SECRET: Keypair.random().secret(), DECISION_LEDGER_SECRET: Keypair.random().secret(), SESSION_SECRET: "s".repeat(43),
  })) vi.stubEnv(k, v);
  ({ db: conn, close } = await makeTestDb());
  h.db = conn;
  h.user = { pubkey: FUNDER, roles: new Set(["funder"]) };
  h.escrow = net = new Net();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await close();
});

const plain = (html: string) => html.replace(/<(style|svg)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
const drawn = async (page: Promise<unknown>) => plain(renderToStaticMarkup((await page) as ReactElement));
const pageOf = (slug: string) => drawn(CampaignPage({ params: Promise.resolve({ slug }) }));
const create = (title: string) =>
  createCampaign({ title, brief: "Write about our wallet and link to it.", prizes: ["100"], budget: "100", deadlineAt: new Date(Date.now() + 30 * 86_400_000), disputeResolverPubkey: RESOLVER } as never, actor, LIMITS, conn);
const said = (p: Promise<unknown>) => p.then(() => "done", (e: Error) => e.message);
/** Deploy escrow, pressed and signed in the app. */
async function deploy(id: string): Promise<string> {
  const op = await prepareDeploy(id, actor, net, openGate(), conn);
  return said(confirmDeploy({ campaignId: id, opId: op.opId, signedXdr: op.unsignedXdr }, actor, net, LIMITS, conn));
}
/** The checklist above the buttons of a campaign page, where the limit is explained. */
const checklist = (text: string) => /Before you (?:deploy|fund) .*? Check again/.exec(text)?.[0] ?? "(no checklist)";

describe("what a funder reads when a limit is reached", () => {
  it("names a step that exists on a campaign that was deployed and never funded", async () => {
    const a = await create("Typo in the title");
    expect(await deploy(a.id)).toBe("done");

    // There is no Close on it: this is what its page offers.
    const page = await pageOf(a.slug);
    expect(page).toMatch(/Abandon this campaign/);
    expect(page).not.toMatch(/Close (?:campaign|escrow)/);

    expect(await said(create("The right title"))).toMatch(/limit/);
    const refused = await drawn(NewCampaignPage());
    expect(refused).toMatch(/You have reached the open-budget limit/);
    expect(refused, "the page says to close a campaign, and there is none that can be closed").toMatch(/abandon/i);
  });

  it("names a step that exists when the other campaign reads as a draft and its deploy was sent", async () => {
    // Deploy is pressed on A. The wallet sends what it signed by itself, and the app hears nothing of it.
    const a = await create("Typo in the title");
    const op = await prepareDeploy(a.id, actor, net, openGate(), conn);
    const b = await create("The right title");
    expect(net.walletSends(txHashOf(op.unsignedXdr))).toBe(true);
    net.tick(5 * 60_000);
    // A reads as a draft and takes no room: B gets its escrow.
    expect(await deploy(b.id)).toBe("done");
    // The job then finds A's deploy, and A takes the whole room that B's budget needs.
    net.tick(12 * 60_000);
    expect(await settleLostSteps(net, conn)).toEqual({ landed: 1, over: 0 });
    expect(await said(prepareFund(b.id, actor, net, openGate(), conn))).toMatch(/^open-budget limit exceeded/);

    // A has no Close and no Abandon on its page: only Deploy, once more, which records its escrow.
    const page = await pageOf(a.slug);
    expect(page).toMatch(/Deploy escrow/);
    expect(page).not.toMatch(/Close (?:campaign|escrow)|Abandon/);

    // So the checklist on B's page names giving one up as well.
    const list = checklist(await pageOf(b.slug));
    expect(list).toMatch(/Open budget: no room for 100 USDC/);
    expect(list, "the page says to close campaigns, and there is none that can be closed").toMatch(/abandon|deploy/i);
  });
});
