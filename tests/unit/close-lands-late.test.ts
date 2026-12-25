import { Keypair } from "@stellar/stellar-sdk";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeInFlight } from "@/services/escrow-ops";
import { createSubmission } from "@/services/submission";
import { CAMPAIGN, contestOnNet, said, type Contest } from "./contest-on-net";
import { wallet } from "./funder-wallet";

/**
 * A close that Stellar takes a little later than its request waits for (about
 * 15 seconds after the provider's answer) is written `failed`: "nothing was
 * changed". It lands, and after three minutes nothing remembers that it was
 * sent: posts come into a campaign that is closed on Stellar, and with the
 * first one the Close button, whose press would record the close, is off until
 * the deadline.
 */
const h = vi.hoisted(() => ({ db: undefined as unknown, net: undefined as unknown }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
const funder = { pubkey: "G_FUNDER", roles: new Set(["funder"]) };
vi.mock("@/lib/current-user", () => ({ currentUser: async () => funder, viewer: async () => funder }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
vi.mock("@/escrow", () => ({ getEscrow: () => h.net }));
vi.mock("@/services/escrow-balance", () => ({ closeShown: async () => false, ledgerBalance: async () => "100", within: async (p: Promise<unknown>) => p }));
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("100") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");

let c: Contest;
beforeEach(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  for (const key of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(key, Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  c = await contestOnNet();
  Object.assign(h, { db: c.conn, net: c.net });
  await c.press("deploy");
  await c.press("fund");
  c.net.tick(60 * 60_000);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await c.leave();
});

const pageOf = async () => renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "contest-1" }) })) as ReactElement);
/** The button that closes, or finishes a close that was sent, as the funder finds it: on, off or not there. */
function closeButton(html: string): string {
  const tag = /<button[^>]*>(?:(?!<\/button>).)*(?:Close campaign|Finish the close)/.exec(html)?.[0];
  return tag === undefined ? "gone" : /<button[^>]*\sdisabled=""/.test(tag) ? "off" : "on";
}
const submit = () =>
  createSubmission(
    { campaignSlug: "contest-1", workUrl: "https://x.com/a/status/1" },
    { pubkey: Keypair.random().publicKey() },
    c.conn,
    async () => true,
    async () => null,
    async () => ({ found: true, authorId: "x1", latestId: null }),
    async () => ({ xUserId: "x1" }),
  );

it.each([
  ["the provider answered and the ledger came 40 s later", "accepted-late", 40_000],
  ["the provider's answer was lost and the ledger came 60 s later", "lands-late", 60_000],
] as const)("a close that was sent keeps posts out until Close is pressed again, also when it lands late: %s", async (_, mode, lateBy) => {
  const op = await c.prepare("close");
  c.net.plan(mode, 0, lateBy);
  await said(c.confirm("close", op));
  c.net.tick(60_000);
  expect((await c.net.getEscrow(await c.contractId())).milestones[0]?.disputed).toBe(true);

  // The funder does not press again. Ten minutes later, 30 days before the deadline:
  c.net.tick(10 * 60_000);
  const post = await said(submit());
  const button = closeButton(await pageOf());
  // The press itself would record it, whatever came in.
  await expect(c.prepare("close")).rejects.toMatchObject({ details: { reason: "confirmed" } });
  expect({ post, button }).toEqual({ post: "the funder is closing this campaign. If it is still open in a few minutes, try again", button: "on" });
  expect(await closeInFlight(CAMPAIGN, c.conn)).toBe(true);
});
