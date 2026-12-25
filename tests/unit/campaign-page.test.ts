import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, funderRequests, payouts, profiles, submissions, xAccounts } from "@/db/schema";
import { DISCLOSURE } from "@/domain/disclosure";
import { makeTestDb } from "./db";

/** The whole campaign page, as a visitor or a signed-in contributor gets it from the database. */
const world = vi.hoisted(() => ({ conn: undefined as unknown, jar: new Map<string, string>() }));

vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined) }),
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

const { default: CampaignPage, generateMetadata } = await import("@/app/(public)/c/[slug]/page");
const { encodeSession } = await import("@/lib/session");

const DAY = 86_400_000;
const FUNDER = Keypair.random().publicKey();
const CONTRIBUTOR = Keypair.random().publicKey();
const H = (n: number) => n.toString(16).padStart(64, "0");

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
});
afterEach(async () => {
  await close();
});

const at = (days: number) => new Date(Date.now() + days * DAY);

/** A funded winner campaign with three prizes, open for two more days unless `over` says otherwise. */
async function campaign(over: Partial<typeof campaigns.$inferInsert> = {}): Promise<void> {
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
    ...over,
  });
}

let n = 0;
async function submission(contributor: string, status: typeof submissions.$inferInsert.status, over: Partial<typeof submissions.$inferInsert> = {}): Promise<string> {
  n += 1;
  await conn.insert(submissions).values({ id: `sub_${n}`, shortId: `s${n}`, campaignId: "cmp_1", contributorPubkey: contributor, workUrl: `https://x.com/a/status/${n}`, postId: `${n}`, status, ...over });
  return `sub_${n}`;
}

async function decided(submissionId: string, outcome: "PASS" | "FAIL"): Promise<void> {
  n += 1;
  await conn.insert(decisions).values({
    id: `dec_${n}`,
    submissionId,
    reviewerPubkey: "G_REV",
    outcome,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
    signals: {},
    note: "note",
    canonicalJson: "{}",
    decisionHash: `h${n}`,
    ledgerKey: `pw:${n}`,
    txHash: H(n),
  });
}

async function payout(submissionId: string, place: number, amount: string, status: "approved" | "released" | "failed"): Promise<void> {
  n += 1;
  await conn.insert(payouts).values({ id: `pay_${n}`, submissionId, place, amount, status, ...(status === "released" ? { releaseTxHash: H(n), releasedAt: at(-1) } : {}) });
}

const block = (pubkey: string, reason = "spam ring") => conn.insert(accounts).values({ pubkey, blockedAt: new Date(), blockedReason: reason, blockedBy: "G_OPS" });
const signIn = (pubkey = CONTRIBUTOR) => world.jar.set("pw_session", encodeSession(pubkey));

const params = Promise.resolve({ slug: "launch" });
const html = async (x?: string) => renderToStaticMarkup((await CampaignPage({ params, searchParams: Promise.resolve(x ? { x } : {}) })) as ReactElement);
/** What a reader sees: tags out, entities back, spaces collapsed. */
const plain = (s: string) =>
  s
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&rsquo;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
const text = async (x?: string) => plain(await html(x));

describe("after a removed post freed the place", () => {
  beforeEach(async () => {
    await campaign();
    await submission(CONTRIBUTOR, "rejected", { postRemovedAt: at(-1), withdrawnAt: at(-1) });
    signIn();
  });

  it("offers the whole submit flow again, with the X account the wallet has connected", async () => {
    await conn.insert(xAccounts).values({ xUserId: "42", pubkey: CONTRIBUTOR });
    const page = await html();
    expect(plain(page)).toContain("Submit a new post");
    expect(plain(page)).toContain("X account connected");
    expect(page).not.toContain("/api/x/connect");
    // The hero's button and the phone's bar lead to the form, as for a first post.
    expect(plain(page)).toContain("Submit your post · 100 USDC pool");
    expect(plain(page)).not.toContain("Your submission");
  });

  it("says how a connect attempt ended", async () => {
    expect(await text("cancelled")).toContain("The X connection was cancelled. Nothing was saved.");
  });
});

it("a submission in review keeps its place: no form, no second invitation", async () => {
  await campaign();
  await submission(CONTRIBUTOR, "pending");
  signIn();
  const page = await text();
  expect(page).toContain("Your submission");
  expect(page).not.toContain("Submit your post");
  expect(page).not.toContain("Submit a new post");
});

describe("the ticket's figures", () => {
  const PICKING = { deadlineAt: at(-1) };

  it("between the deadline and the close: winners are being picked, what was given and paid, and what is in the escrow", async () => {
    await campaign(PICKING);
    const first = await submission(Keypair.random().publicKey(), "paid");
    const second = await submission(Keypair.random().publicKey(), "decided");
    await decided(first, "PASS");
    await decided(second, "PASS");
    await payout(first, 1, "50", "released");
    await payout(second, 2, "30", "approved");
    await decided(await submission(Keypair.random().publicKey(), "decided"), "PASS");
    const page = await text();
    expect(page).toContain("Picking winners 2 / 3 prizes given so far, 1 paid");
    expect(page).toContain("In escrow 50 USDC. Prizes not given go back to the funder when they close.");
    expect(page).not.toContain("Final tally");
    expect(page).not.toContain("returned to the funder after they close");
  });

  it("the final tally is for a closed campaign", async () => {
    await campaign({ ...PICKING, closedAt: at(0), remainderTxHash: H(999) });
    const first = await submission(Keypair.random().publicKey(), "paid");
    await decided(first, "PASS");
    await payout(first, 1, "50", "released");
    const page = await text();
    expect(page).toContain("Final tally 1 / 3 prizes paid from this escrow");
    expect(page).toContain("The rest 50 USDC returned to the funder");
    expect(page).not.toContain("Picking winners");
  });

  it("a leftover under one cent is nothing left over: it stays in the escrow and no return is pending", async () => {
    await campaign({ ...PICKING, prizes: ["33.3333333", "33.3333333", "33.3333333"], closedAt: at(0) });
    for (const place of [1, 2, 3]) {
      const id = await submission(Keypair.random().publicKey(), "paid");
      await decided(id, "PASS");
      await payout(id, place, "33.3333333", "released");
    }
    const page = await text();
    expect(page).toContain("Final tally 3 / 3 prizes paid from this escrow");
    expect(page).toContain("The rest Nothing left over");
    expect(page).toContain("nothing left over");
    expect(page).not.toContain("remainder return pending");
  });

  it("the escrow card of a closed campaign waits for no return when nothing is left, before the balance is read", async () => {
    await campaign({ ...PICKING, prizes: ["60", "40"], closedAt: at(0), escrowContractId: "C".padEnd(56, "A") });
    const first = await submission(Keypair.random().publicKey(), "paid");
    await decided(first, "PASS");
    await payout(first, 1, "60", "released");
    expect(await text()).toContain("Remainder return pending");
    const second = await submission(Keypair.random().publicKey(), "paid");
    await decided(second, "PASS");
    await payout(second, 2, "40", "released");
    const page = await text();
    expect(page).toContain("The rest Nothing left over");
    expect(page).toContain("Nothing left to return");
    expect(page).not.toMatch(/remainder return pending/i);
  });

  it("nor of one given up before any money went in", async () => {
    await campaign({ ...PICKING, fundedAt: null, closedAt: at(0), escrowContractId: "C".padEnd(56, "A") });
    const page = await text();
    expect(page).toContain("never put in escrow");
    expect(page).not.toMatch(/remainder return pending/i);
  });

  it("an open campaign shows neither", async () => {
    await campaign();
    const page = await text();
    expect(page).not.toContain("Final tally");
    expect(page).not.toContain("Picking winners");
    expect(page).toContain("Left 100 USDC");
  });
});

describe("after the deadline, while posts are still in review", () => {
  it("a passed contributor is told that posts are still in review, and that the funder is picking only once they are decided", async () => {
    await campaign({ deadlineAt: at(-1) });
    await decided(await submission(CONTRIBUTOR, "decided"), "PASS");
    const other = await submission(Keypair.random().publicKey(), "pending");
    signIn();
    const page = await text();
    expect(page).toContain("Finishing the reviews 0 / 3 prizes given so far, 0 paid");
    expect(page).toContain("Your post is eligible. The funder picks the winners once every post is reviewed.");
    expect(page).not.toContain("picking the winners");
    expect(page).not.toContain("Picking winners");

    // A re-review holds the places back the same way.
    await conn.update(submissions).set({ status: "appealed" }).where(eq(submissions.id, other));
    expect(await text()).toContain("Finishing the reviews");

    await conn.update(submissions).set({ status: "rejected" }).where(eq(submissions.id, other));
    const picking = await text();
    expect(picking).toContain("Picking winners");
    expect(picking).toContain("The deadline has passed. The funder is picking the winners among the passes.");
  });
});

describe("what became of the posts, and who funds them", () => {
  it("shows how many passed and how many prizes were given, also when the campaign closed without one", async () => {
    await campaign({ deadlineAt: at(-1), closedAt: at(0) });
    for (let i = 0; i < 3; i += 1) await decided(await submission(Keypair.random().publicKey(), "decided"), "PASS");
    await submission(Keypair.random().publicKey(), "rejected");
    const page = await text();
    expect(page).toContain("4 submissions");
    expect(page).toContain("3 passed");
    expect(page).toContain("0 prizes given");
    expect(page).toContain("Nobody. This bounty closed without a payout. 3 posts had passed.");
  });

  it("says that nobody was paid yet only while somebody still can be", async () => {
    await campaign({ deadlineAt: at(-1) });
    const none = await text();
    expect(none).toContain("No posts came in 0 / 3 prizes given so far, 0 paid");
    expect(none).toContain("Nobody. No post came in before the deadline.");
    for (const untrue of ["Nobody yet", "Picking winners", "once the funder picks the winners"]) expect(none).not.toContain(untrue);

    // Only a post that failed: the funder's page offers the close and nobody to pick.
    await decided(await submission(Keypair.random().publicKey(), "rejected"), "FAIL");
    const failed = await text();
    expect(failed).toContain("No winner to pick 0 / 3 prizes given so far, 0 paid");
    expect(failed).toContain("Nobody. No passed post is left to pick a winner from.");

    const passed = await submission(Keypair.random().publicKey(), "decided");
    await decided(passed, "PASS");
    const picking = await text();
    expect(picking).toContain("Picking winners 0 / 3 prizes given so far, 0 paid");
    expect(picking).toContain("Nobody yet. Prizes go out once the funder picks the winners.");

    await payout(passed, 1, "50", "approved");
    const signing = await text();
    expect(signing).toContain("Winners picked 1 / 3 prizes given so far, 0 paid");
    expect(signing).toContain("Nobody yet. Each prize given goes out once the funder signs it.");

    await conn.update(payouts).set({ status: "failed" });
    expect(await text()).toContain("Nobody. Every prize given was settled in a dispute without paying its winner.");
  });

  it("does not say yet for a bounty whose deadline passed before it was funded", async () => {
    await campaign({ deadlineAt: at(-1), fundedAt: null });
    expect(await text()).toContain("Nobody. This bounty was never funded.");
  });

  it("shows the funder's wallet beside the name it gave itself, with its account on the explorer", async () => {
    await campaign();
    await conn.insert(funderRequests).values({ id: "r1", pubkey: FUNDER, team: "Known Project", note: "n", status: "approved", decidedAt: at(-5), decidedBy: "G_OPS" });
    const page = await html();
    expect(plain(page)).toContain(`by Known Project`);
    expect(plain(page)).toContain(`${FUNDER.slice(0, 4)}…${FUNDER.slice(-4)}`);
    expect(page).toContain(`https://stellar.expert/explorer/testnet/account/${FUNDER}`);
    expect(page).not.toContain(`href="/u/${FUNDER}"`);
    await conn.insert(profiles).values({ pubkey: FUNDER, displayName: "Known Project" });
    expect(await html()).toContain(`href="/u/${FUNDER}"`);
  });

  it("marks a paid post that was deleted on X", async () => {
    await campaign({ deadlineAt: at(-2) });
    const paid = await submission(Keypair.random().publicKey(), "paid");
    await decided(paid, "PASS");
    await payout(paid, 1, "50", "released");
    expect(await text()).not.toContain("Post removed from X");
    await conn.update(submissions).set({ postRemovedAt: at(0) }).where(eq(submissions.id, paid));
    expect(await text()).toContain("Post removed from X after payment");
    // Gone before the release: the payment did not come first.
    await conn.update(submissions).set({ postRemovedAt: at(-1.5) }).where(eq(submissions.id, paid));
    const before = await text();
    expect(before).toContain("Post removed from X");
    expect(before).not.toContain("after payment");
  });
});

describe("a campaign whose funder is blocked", () => {
  it("says it is not taking posts and offers no way in", async () => {
    await campaign();
    await block(FUNDER, "phishing brief");
    const page = await text();
    expect(page).toContain("Not taking posts");
    expect(page).toContain("This campaign is not taking posts. Proofwork blocked the wallet that funds it, so no new prize can be given while that lasts.");
    expect(page).not.toContain("Connect a wallet to submit");
    expect(page).not.toContain("Submit your post");
    expect(page).not.toContain("Closes in");
    // The operator's reason is about the funder, not for every visitor.
    expect(page).not.toContain("phishing brief");
  });

  it("does not tell a passed contributor that the funder is picking", async () => {
    await campaign({ deadlineAt: at(-1) });
    await decided(await submission(CONTRIBUTOR, "decided"), "PASS");
    await block(FUNDER);
    signIn();
    const page = await text();
    expect(page).toContain("Prizes on hold");
    expect(page).toContain("Nobody yet. Prizes are on hold: the funder can give none right now.");
    expect(page).not.toContain("picking the winners");
    expect(page).not.toContain("Picking winners");
    expect(page).not.toContain("once the funder picks the winners");
  });
});

describe("the rules a contributor needs before posting", () => {
  it("are on the page: eligible, picked after the deadline with no fixed date, one re-review, a person at Proofwork", async () => {
    await campaign();
    const page = await text();
    expect(page).toContain("A person at Proofwork reviews every post.");
    expect(page).toContain("A pass makes your post eligible for a prize. It is not a win yet.");
    expect(page).toContain("After the deadline the funder picks the winners among the passes. There is no fixed date for that.");
    expect(page).toContain("you can ask for one re-review, until the funder gives the places and closes the campaign.");
    expect(page).not.toContain("The funder gives final approval");
  });

  it("do not promise a re-review where a sealed decision is final", async () => {
    await campaign({ founderSealedReview: true });
    const page = await text();
    expect(page).toContain("That decision is final: there is no re-review here.");
    expect(page).not.toContain("you can ask for one re-review");
  });

  it("say in the task that the post must be labelled, while posts can still be written", async () => {
    await campaign();
    expect(await text()).toContain(DISCLOSURE);
    await conn.update(campaigns).set({ closedAt: at(0) });
    expect(await text()).not.toContain(DISCLOSURE);
  });
});

describe("what a shared link says", () => {
  const describe_ = async () => (await generateMetadata({ params })).description;

  it("promises payment from escrow only while the campaign is open", async () => {
    await campaign();
    expect(await describe_()).toBe("100 USDC (testnet) prize pool for 3 winners, reviewed by a person, paid from escrow on Stellar.");
    await conn.update(campaigns).set({ deadlineAt: at(-1) });
    expect(await describe_()).toBe("100 USDC (testnet) prize pool for 3 winners, reviewed by a person. The deadline has passed.");
    await conn.update(campaigns).set({ closedAt: at(0) });
    expect(await describe_()).toBe("100 USDC (testnet) prize pool for 3 winners, reviewed by a person. This campaign is closed.");
    await conn.update(campaigns).set({ closedAt: null, deadlineAt: at(1), fundedAt: null });
    expect(await describe_()).toBe("100 USDC (testnet) prize pool for 3 winners, reviewed by a person.");
    await conn.update(campaigns).set({ fundedAt: at(-1) });
    await block(FUNDER);
    expect(await describe_()).toBe("100 USDC (testnet) prize pool for 3 winners, reviewed by a person. Not taking posts right now.");
  });

  it("names the site and its X account, and leaves the image to the campaign's own", async () => {
    await campaign();
    const meta = await generateMetadata({ params });
    expect(meta.openGraph).toMatchObject({ siteName: "Proofwork", title: "Launch week" });
    expect(meta.twitter).toMatchObject({ site: "@proofworkapp", card: "summary_large_image" });
    expect(meta.openGraph).not.toHaveProperty("images");
    expect(meta.twitter).not.toHaveProperty("images");
  });

  it("for an address without a campaign, the tab and the page both say it is not there", async () => {
    const nowhere = { params: Promise.resolve({ slug: "no-such-campaign" }), searchParams: Promise.resolve({}) };
    expect(await generateMetadata(nowhere)).toEqual({ title: "Campaign not found" });
    await expect(CampaignPage(nowhere)).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
