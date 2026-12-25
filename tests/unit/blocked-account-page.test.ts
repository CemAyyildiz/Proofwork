import { Keypair } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, payouts, profiles, submissions, xAccounts } from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * "A row never says something the campaign page contradicts" (domain/submission-state.ts).
 * The campaign page tells a blocked contributor, and the contributor of a
 * blocked funder, that no prize can be given; My submissions, the account
 * overview and the public page must not promise one.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown }));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }),
}));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => createElement("a", { href, ...rest }, children),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => undefined, refresh: () => undefined }),
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  redirect: () => {
    throw new Error("NEXT_REDIRECT");
  },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ login: async () => undefined, logout: async () => undefined, signTransaction: async () => "" }));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
  vi.stubEnv("X_CLIENT_ID", "id");
  vi.stubEnv("X_CLIENT_SECRET", "secret");
  vi.stubEnv("X_REDIRECT_URI", "https://proofwork.test/api/x/callback");
  vi.stubEnv("X_BEARER_TOKEN", "bearer");
});

const { default: CampaignPage } = await import("@/app/(public)/c/[slug]/page");
const { default: ProfilePage } = await import("@/app/(workspace)/profile/page");
const { default: PublicProfilePage } = await import("@/app/(public)/u/[pubkey]/page");
const { default: WelcomePage } = await import("@/app/welcome/page");
const { publicProfile } = await import("@/services/profile");
const { encodeSession } = await import("@/lib/session");

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
const FUNDER = Keypair.random().publicKey();
const ME = Keypair.random().publicKey();
const H = "a".repeat(64);

let conn: Db;
let close: () => Promise<void>;
beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map([["pw_session", encodeSession(ME)]]);
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "launch",
    title: "Launch week",
    brief: "Post about the launch, with the link.",
    rewardAmount: "50",
    prizes: ["50", "30", "20"],
    budget: "100",
    deadlineAt: at(2),
    fundedAt: at(-3),
    funderPubkey: FUNDER,
    disputeResolverPubkey: "G_DR",
  });
});
afterEach(async () => {
  await close();
});

const row = (outcome: "PASS" | "FAIL") =>
  conn.insert(submissions).values({ id: "sub_1", shortId: "s1", campaignId: "cmp_1", contributorPubkey: ME, workUrl: "https://x.com/a/status/2064240374379446271", postId: "2064240374379446271", status: outcome === "PASS" ? "decided" : "rejected" }).then(() =>
    conn.insert(decisions).values({ id: "dec_1", submissionId: "sub_1", reviewerPubkey: "G_REV", outcome, reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK", signals: {}, note: "note", canonicalJson: "{}", decisionHash: "h1", ledgerKey: "pw:1", txHash: H }),
  );
const block = (pubkey: string) => conn.insert(accounts).values({ pubkey, blockedAt: new Date(), blockedReason: "spam ring", blockedBy: "G_OPS" });

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;|&rsquo;/g, "'").replace(/\s+/g, " ");
const campaignPage = async () => text(renderToStaticMarkup((await CampaignPage({ params: Promise.resolve({ slug: "launch" }), searchParams: Promise.resolve({}) })) as ReactElement));
const mySubmissionsTab = async () => text(renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({ tab: "submissions" }) })) as ReactElement));
const overviewTab = async () => text(renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({}) })) as ReactElement));
const publicPage = async () => text(renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: ME }) })) as ReactElement));

const PROMISE = "Eligible for a prize. The funder picks the winners after the deadline.";

describe("the account and the campaign page say the same about a block", () => {
  it("control: without a block both speak of the funder picking after the deadline", async () => {
    await row("PASS");
    expect(await campaignPage()).toContain("The funder picks the winners after the deadline.");
    expect(await mySubmissionsTab()).toContain(PROMISE);
  });

  it("a blocked contributor's passed post is not called eligible for a prize", async () => {
    await row("PASS");
    await block(ME);
    expect(await campaignPage()).toContain("This wallet is blocked, so its post cannot be given a prize.");
    expect(await mySubmissionsTab()).not.toContain(PROMISE);
  });

  it("a blocked contributor is not sent to ask for a re-review the campaign page refuses", async () => {
    await row("FAIL");
    await block(ME);
    expect(await campaignPage()).toContain("This wallet is blocked, so it cannot request a re-review.");
    expect(await mySubmissionsTab()).not.toContain("You can ask for one re-review on the campaign page.");
  });

  it("a passed post is not called eligible for a prize while the funder's wallet is blocked", async () => {
    await row("PASS");
    await block(FUNDER);
    expect(await campaignPage()).toContain("Proofwork blocked the funder's wallet, so nothing new can be paid from this campaign while that lasts.");
    expect(await mySubmissionsTab()).not.toContain(PROMISE);
  });

  it("the overview and the public page call a passed post on hold while a block keeps it from a prize", async () => {
    await conn.insert(profiles).values({ pubkey: ME, displayName: "Deniz" });
    await row("PASS");
    for (const page of [await overviewTab(), await publicPage()]) expect(page).toContain("Eligible for a prize");
    await block(FUNDER);
    for (const page of [await overviewTab(), await publicPage()]) {
      expect(page).toContain("On hold: nothing new can be paid now");
      expect(page).not.toContain("Eligible for a prize");
      // Whose wallet is blocked, and why, is not told on a page about somebody else.
      expect(page).not.toMatch(/blocked|spam ring/);
    }
    await conn.update(accounts).set({ pubkey: ME });
    expect(await overviewTab()).toContain("On hold: nothing new can be paid now");
  });

  it("where every approved post is paid, all of them say that it cannot be paid", async () => {
    await conn.update(campaigns).set({ prizes: null });
    await row("PASS");
    expect(await overviewTab()).toContain("Payout not released yet");
    await block(ME);
    for (const page of [await campaignPage(), await mySubmissionsTab()]) expect(page).toContain("This wallet is blocked, so its post cannot be paid.");
    expect(await overviewTab()).toContain("On hold: nothing new can be paid now");
    expect(await overviewTab()).not.toContain("Payout not released yet");
  });

  it("a block does not hold what was already given", async () => {
    await row("PASS");
    await conn.insert(payouts).values({ id: "pay_1", submissionId: "sub_1", place: 1, amount: "50", status: "approved" });
    for (const pubkey of [ME, FUNDER]) await block(pubkey);
    for (const page of [await mySubmissionsTab(), await overviewTab()]) {
      expect(page).toContain("Payout not released yet");
      expect(page).not.toMatch(/on hold|cannot be given a prize/i);
    }
  });

  it("a campaign that a blocked wallet funds is not open on its overview either", async () => {
    await conn.update(campaigns).set({ funderPubkey: ME });
    expect(await overviewTab()).toMatch(/Funded · \S+ \S+ Open Launch week/);
    await block(ME);
    expect(await campaignPage()).toContain("Not taking posts");
    expect(await overviewTab()).toMatch(/Funded · \S+ \S+ Not taking posts Launch week/);
    await conn.update(campaigns).set({ deadlineAt: new Date(Date.now() - DAY) });
    expect(await overviewTab()).toMatch(/Funded · \S+ \S+ Deadline passed Launch week/);
  });

  it("a blocked wallet is not offered the link of a public page that nobody else can open", async () => {
    await conn.insert(profiles).values({ pubkey: ME, displayName: "Deniz" });
    expect(await overviewTab()).toContain("Copy link");
    await block(ME);
    expect(await publicProfile(ME, conn)).toBeNull();
    expect(await overviewTab()).not.toContain("Copy link");
  });
});

describe("a blocked wallet is offered no step that the server refuses", () => {
  const html = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement);
  const settings = (section: string) => html(ProfilePage({ searchParams: Promise.resolve({ tab: "settings", section }) }));
  const welcome = (step: string) => html(WelcomePage({ searchParams: Promise.resolve({ step, next: "/c/launch#submit" }) }));
  const expectNotice = (page: string) => {
    expect(text(page)).toContain("Proofwork blocked this wallet.");
    expect(text(page)).toContain("it cannot submit posts, be given a prize, change its profile, connect or disconnect X, or request a re-review");
    expect(text(page)).toContain("Reason: spam ring");
    expect(text(page)).toContain("If you think this is a mistake, write to @proofworkapp on X.");
  };

  it("on a campaign: neither the big button nor the phone's bar, only what is blocked and why", async () => {
    const before = await campaignPage();
    expect(before).toContain("Submit your post");
    expect(before).toContain("100 USDC pool");
    await block(ME);
    const page = await campaignPage();
    expect(page).toContain("This wallet is blocked, so it cannot submit, connect X or request a re-review.");
    expect(page).toContain("Reason: spam ring");
    expect(page).toContain("If you think this is a mistake, write to @proofworkapp on X.");
    expect(page).not.toContain("Submit your post");
    expect(page).not.toContain("100 USDC pool");
  });

  it("in Settings: neither the profile form nor the X connection; the data can still be erased", async () => {
    expect(await settings("profile")).toContain('name="displayName"');
    expect(await settings("connections")).toContain("/api/x/connect");
    await block(ME);
    expect(await settings("profile")).not.toContain('name="displayName"');
    expect(await settings("connections")).not.toContain("/api/x/connect");
    for (const section of ["profile", "connections"]) expectNotice(await settings(section));
    await conn.insert(xAccounts).values({ pubkey: ME, xUserId: "42" });
    expect(await settings("connections")).not.toMatch(/<button[^>]*>Disconnect/);
    expect(text(await settings("privacy"))).toContain("Erase profile");
  });

  it("on the overview: the block instead of a setup that it cannot finish", async () => {
    expect(await overviewTab()).toContain("Finish setting up your account");
    await block(ME);
    const page = await html(ProfilePage({ searchParams: Promise.resolve({}) }));
    expectNotice(page);
    expect(page).not.toContain("Finish setting up your account");
  });

  it("in the welcome flow: no name to save, no X to connect, and the way back to where it came from", async () => {
    expect(await welcome("name")).toContain('name="displayName"');
    expect(await welcome("x")).toContain("/api/x/connect");
    await block(ME);
    for (const step of ["name", "x", "done"]) {
      const page = await welcome(step);
      expectNotice(page);
      expect(page).not.toContain('name="displayName"');
      expect(page).not.toContain("/api/x/connect");
      expect(page).toContain('href="/c/launch#submit"');
      expect(page.match(/<h1/g)).toHaveLength(1);
    }
  });

  it("but reads how a sign-in with X ended, wherever that led back to", async () => {
    await block(ME);
    const x = "blocked";
    const pages = [
      CampaignPage({ params: Promise.resolve({ slug: "launch" }), searchParams: Promise.resolve({ x }) }),
      ProfilePage({ searchParams: Promise.resolve({ x }) }),
      WelcomePage({ searchParams: Promise.resolve({ x }) }),
    ];
    for (const page of pages) expect(await html(page)).toContain("This wallet is blocked, so it cannot connect an X account. Nothing was saved.");
  });
});
