import { StrKey } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, escrowOps, payouts, submissions } from "@/db/schema";
import { makeTestDb } from "./db";

const world = vi.hoisted(() => ({ conn: undefined as unknown, jar: new Map<string, string>() }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  usePathname: () => "/",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));

vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
vi.stubEnv("STELLAR_NETWORK", "testnet");
vi.stubEnv("TW_API_KEY", "k".repeat(16));
for (const [i, name] of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"].entries()) vi.stubEnv(name, StrKey.encodeEd25519SecretSeed(Buffer.alloc(32, i + 1)));
vi.stubEnv("SESSION_SECRET", "s".repeat(43));
vi.stubEnv("X_CLIENT_ID", "id");
vi.stubEnv("X_CLIENT_SECRET", "secret");
vi.stubEnv("X_REDIRECT_URI", "https://proofwork.test/api/x/callback");
vi.stubEnv("X_BEARER_TOKEN", "bearer");

const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");
const { default: ProfilePage } = await import("@/app/(workspace)/profile/page");
const { encodeSession } = await import("@/lib/session");
const { requestAppeal } = await import("@/services/review");

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
let count = 0;
const next = () => ++count;
const wallet = () => {
  const raw = Buffer.alloc(32, 9);
  raw.writeUInt32BE(next());
  return StrKey.encodeEd25519PublicKey(raw);
};
const hash = (n: number) => n.toString(16).padStart(64, "0");
const signIn = (pubkey: string | null) => {
  world.jar = pubkey ? new Map([["pw_session", encodeSession(pubkey)]]) : new Map();
};
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&rsquo;|’/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
const between = (html: string, from: string, to: string) => {
  const start = html.indexOf(from);
  if (start < 0) return "";
  const end = html.indexOf(to, start);
  return words(html.slice(start, end < 0 ? undefined : end));
};
const html = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement);
let conn: Db;
beforeAll(async () => {
  ({ db: conn } = await makeTestDb());
  world.conn = conn;
});

type C = typeof campaigns.$inferInsert;
type S = typeof submissions.$inferInsert;
const RESOLVER = wallet();
async function campaign(over: Partial<C> = {}) {
  const n = next();
  const row = {
    id: `cmp_${n}`,
    slug: `bounty-${n}`,
    title: `Bounty ${n}`,
    brief: "Try the product and post about it.",
    rewardAmount: "50",
    prizes: ["50", "30"],
    budget: "80",
    deadlineAt: at(-1),
    fundedAt: at(-3),
    escrowContractId: `C${String(n).padStart(55, "A")}`,
    funderPubkey: wallet(),
    disputeResolverPubkey: RESOLVER,
    ...over,
  } satisfies C;
  await conn.insert(campaigns).values(row);
  return row;
}
async function post(c: { id: string }, who: string, over: Partial<S> = {}, decided: Array<{ outcome: "PASS" | "FAIL"; txHash?: string | null }> = [], payout?: Partial<typeof payouts.$inferInsert>) {
  const n = next();
  const id = `sub_${n}`;
  const postId = `2064240374379${String(n).padStart(6, "0")}`;
  await conn.insert(submissions).values({ id, shortId: `s${n}`, campaignId: c.id, contributorPubkey: who, workUrl: `https://x.com/i/status/${postId}`, postId, xUserId: `9${n}`, status: "pending", submittedAt: at(-2), ...over });
  for (const [i, d] of decided.entries())
    await conn.insert(decisions).values({
      id: `dec_${n}_${i}`,
      submissionId: id,
      reviewerPubkey: "G_REVIEWER",
      outcome: d.outcome,
      reasonCode: d.outcome === "PASS" ? "R00_PASS" : "R03_TASK",
      signals: {},
      note: "a note",
      appealOf: i > 0 ? `dec_${n}_${i - 1}` : null,
      canonicalJson: "{}",
      decisionHash: `h${n}_${i}`,
      ledgerKey: `pw:${n}_${i}`,
      txHash: d.txHash === undefined ? hash(n * 10 + i) : d.txHash,
      decidedAt: at(-1.5 + i / 10),
    });
  if (payout) await conn.insert(payouts).values({ id: `pay_${n}`, submissionId: id, place: 1, milestoneIndex: 1, amount: "50", status: "approved", ...payout });
  return id;
}
const closeSent = (c: { id: string }, over: Partial<typeof escrowOps.$inferInsert> = {}) =>
  conn.insert(escrowOps).values({ id: `op_${next()}`, campaignId: c.id, kind: "dispute", idempotencyKey: `close-${c.id}`, status: "submitted", payload: {}, updatedAt: at(-0.1), ...over });
const refusal = async (step: Promise<unknown>): Promise<string | null> =>
  step.then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );

/** The campaign page as `who` reads it: its hero, its ticket and the yellow payouts part. */
async function campaignAs(who: string | null, c: { slug: string }) {
  signIn(who);
  const page = await html(CampaignPage({ params: Promise.resolve({ slug: c.slug }), searchParams: Promise.resolve({}) }));
  return { ticket: words(page.slice(page.indexOf("<aside"), page.indexOf("</aside>"))), paid: between(page, "Released from this escrow", "</section>") };
}

it.each([
  ["only prepared", { status: "intent", updatedAt: new Date() }],
  ["sent and not recorded", { status: "submitted" }],
] as const)("an ended contest with a pass says that it is being closed while the close is %s", async (_, op) => {
  const c = await campaign();
  const winner = wallet();
  await post(c, winner, { status: "decided" }, [{ outcome: "PASS" }]);
  await closeSent(c, op);
  for (const who of [null, winner]) {
    const page = await campaignAs(who, c);
    expect(page.ticket).toContain("Being closed 0 / 2 prizes given so far, 0 paid");
    expect(page.paid).toContain("Nobody. The funder is closing this bounty.");
    // One post did pass, and its own timeline on the same page says so.
    expect(page.ticket).not.toContain("No winner to pick");
    expect(page.paid).not.toContain("No passed post is left");
  }
});

/** The ticket of the campaign page and the row in My submissions, as the post's author reads them. */
async function told(who: string, c: { slug: string }) {
  signIn(who);
  const page = await html(CampaignPage({ params: Promise.resolve({ slug: c.slug }), searchParams: Promise.resolve({}) }));
  const mine = await html(ProfilePage({ searchParams: Promise.resolve({ tab: "submissions" }) }));
  return { ticket: words(page.slice(page.indexOf("<aside"), page.indexOf("</aside>"))), list: between(mine, 'aria-label="Submissions"', "</ul>") };
}

it.each([
  ["a contest after its deadline", {}],
  ["a per-post campaign before its deadline", { prizes: null, budget: "100", deadlineAt: at(3) }],
] as const)("the author of a failed post reads why no re-review can be asked while a close is on its way: %s", async (_, over) => {
  const c = await campaign(over);
  const me = wallet();
  const post1 = await post(c, me, { status: "rejected" }, [{ outcome: "FAIL" }]);
  const before = await told(me, c);
  expect(before.ticket).toContain("Request a re-review");
  expect(before.list).toContain("You can ask for one re-review on the campaign page.");

  await closeSent(c);
  expect(await refusal(requestAppeal(post1, { pubkey: me }, conn))).toContain("the funder is closing this campaign");
  const after = await told(me, c);
  const said = "The funder is closing this campaign, so no re-review can be asked now. If it is still open in a few minutes, reload this page.";
  expect(after.ticket).not.toContain("Request a re-review");
  expect(after.ticket).toContain(said);
  expect(after.list).toContain(said);
});

it.each([
  ["whose wallet is blocked", async (_: { id: string }, who: string) => void (await conn.insert(accounts).values({ pubkey: who, blockedAt: new Date(), blockedReason: "spam" })), "This wallet is blocked, so it cannot request a re-review."],
  ["who had the one re-review already", async () => undefined, null],
] as const)("an author %s is not told that the close is what keeps the re-review from them", async (name, before, instead) => {
  const c = await campaign();
  const me = wallet();
  await post(c, me, { status: "rejected" }, name === "whose wallet is blocked" ? [{ outcome: "FAIL" }] : [{ outcome: "FAIL" }, { outcome: "FAIL" }]);
  await before(c, me);
  await closeSent(c);
  const { ticket, list } = await told(me, c);
  expect(ticket + list).not.toContain("no re-review can be asked now");
  if (instead) expect(ticket).toContain(instead);
});
