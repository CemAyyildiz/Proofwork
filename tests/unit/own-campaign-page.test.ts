import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, roleGrants, submissions, xAccounts } from "@/db/schema";
import { makeTestDb } from "./db";

/** Whom the server refuses whatever they submit: the campaign's page says so before it asks for an X account or a post. */
const world = vi.hoisted(() => ({ conn: undefined as unknown, jar: new Map<string, string>() }));
vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ get db() { return world.conn; } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }) }));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children) }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
  redirect: () => { throw new Error("NEXT_REDIRECT"); },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));
beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  for (const k of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(k, Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("X_CLIENT_ID", "id");
  vi.stubEnv("X_CLIENT_SECRET", "secret");
  vi.stubEnv("X_REDIRECT_URI", "https://proofwork.test/api/x/callback");
  vi.stubEnv("X_BEARER_TOKEN", "bearer");
});
const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");
const { createSubmission } = await import("@/services/submission");
const { bindXAccount, unbindXAccount } = await import("@/services/x-account");
const { encodeSession } = await import("@/lib/session");

const DAY = 86_400_000;
const FUNDER = Keypair.random().publicKey();
const REVIEWER = Keypair.random().publicKey();
let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  await conn.insert(campaigns).values({
    id: "cmp_1", slug: "launch", title: "Launch week", brief: "Post about the launch, with the link.", rewardAmount: "50", prizes: ["50", "30"], budget: "100",
    deadlineAt: new Date(Date.now() + 2 * DAY), fundedAt: new Date(Date.now() - DAY), funderPubkey: FUNDER, disputeResolverPubkey: "G_DR",
  });
  await conn.insert(roleGrants).values({ pubkey: REVIEWER, role: "reviewer", campaignId: null });
});
afterEach(async () => close());
async function page(pubkey: string): Promise<string> {
  world.jar.set("pw_session", encodeSession(pubkey));
  return renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "launch" }), searchParams: Promise.resolve({}) })) as ReactElement)
    .replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;|’/g, "'").replace(/\s+/g, " ").replace(/ ([.,])/g, "$1");
}

describe.each([
  ["the campaign's own funder", FUNDER, "campaign roles cannot submit to their own campaign"],
  ["a reviewer", REVIEWER, "reviewers cannot submit to campaigns they review"],
])("%s on the open campaign's page", (_who, pubkey, refusal) => {
  it("is refused by the server whatever it does", async () => {
    await expect(createSubmission({ campaignSlug: "launch", workUrl: "https://x.com/a/status/1234567890" }, { pubkey }, conn)).rejects.toThrow(refusal);
  });

  it("is told so, and is not asked to connect X in order to submit", async () => {
    const text = await page(pubkey);
    expect.soft(text).not.toContain("You can submit once it is connected");
    expect.soft(text).toMatch(/(cannot|can't) (enter|submit)|own campaign/i);
  });
});

describe("a wallet whose X account already entered the campaign from another one", () => {
  const ME = Keypair.random().publicKey();
  const submit = () => createSubmission({ campaignSlug: "launch", workUrl: "https://x.com/a/status/1002" }, { pubkey: ME }, conn);
  beforeEach(async () => {
    await conn.insert(xAccounts).values({ pubkey: ME, xUserId: "42" });
  });
  const earlier = (over: Partial<typeof submissions.$inferInsert> = {}) =>
    conn.insert(submissions).values({
      id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: Keypair.random().publicKey(), workUrl: "https://x.com/a/status/1001", postId: "1001",
      xUserId: "42", status: "rejected", ...over,
    });

  it("is told so, and where to see the account, instead of being led to a second post that is refused", async () => {
    expect(await page(ME)).toContain("Submit your post");
    await earlier();
    await expect(submit()).rejects.toThrow("this X account already entered this campaign");
    const text = await page(ME);
    expect(text).toContain("The X account connected to this wallet already entered this campaign from another wallet. One X account can enter a campaign once.");
    expect(text).toContain("See or change it in Settings.");
    for (const step of ["Submit your post", "Submit a post written by this account", "Link to your post on X"]) expect(text).not.toContain(step);
  });

  it("finds the form again when that post is gone from X and its place is free", async () => {
    await earlier({ status: "pending", postRemovedAt: new Date(), withdrawnAt: new Date() });
    expect(await page(ME)).toContain("Submit your post");
  });
});

describe("a wallet whose X account was with a wallet that is blocked now", () => {
  const ME = Keypair.random().publicKey();
  const OTHER = Keypair.random().publicKey();
  beforeEach(async () => {
    await bindXAccount(OTHER, "42", conn);
    await unbindXAccount({ pubkey: OTHER }, conn);
    await bindXAccount(ME, "42", conn);
  });
  const block = () => conn.insert(accounts).values({ pubkey: OTHER, blockedAt: new Date(), blockedReason: "stolen posts", blockedBy: "G_OPS" });
  const NOTE = "The X account connected to this wallet cannot enter campaigns here. If you think this is a mistake, write to @proofworkapp on X.";

  it("is told so before it writes a post, and whom to ask, and nothing about the other wallet", async () => {
    expect(await page(ME)).toContain("Submit your post");
    await block();
    await expect(createSubmission({ campaignSlug: "launch", workUrl: "https://x.com/a/status/1001" }, { pubkey: ME }, conn)).rejects.toThrow("This X account cannot enter campaigns here.");
    const text = await page(ME);
    expect(text).toContain(NOTE);
    expect(text).not.toContain("Submit your post");
    expect(text).not.toMatch(/blocked|another wallet|stolen posts/i);
    expect(text).not.toContain(OTHER.slice(0, 4));
  });

  it("follows a post that is already in as before", async () => {
    await conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: ME, workUrl: "https://x.com/a/status/1001", postId: "1001", xUserId: "42" });
    await block();
    const text = await page(ME);
    expect(text).toContain("Your submission");
    expect(text).toContain("In review");
    expect(text).not.toContain(NOTE);
  });
});
