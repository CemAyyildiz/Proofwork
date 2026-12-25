import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import {
  accessLog,
  accounts,
  campaigns,
  decisions,
  funderRequests,
  payouts,
  profiles,
  roleGrants,
  sealedReviewAssignments,
  sealedReviews,
  sessionRevocations,
  submissions,
  xAccountLinks,
  xAccounts,
  reviewTimes,
} from "@/db/schema";
import { makeTestDb } from "./db";

/**
 * Story 5: the cross-campaign submissions list, the JSON export of the
 * session wallet's own rows, the profile erase, and the settings page. The
 * routes run for real with a signed session cookie against the in-process
 * database.
 */
const world = vi.hoisted(() => ({ jar: new Map<string, string>(), conn: undefined as unknown }));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (world.jar.has(name) ? { name, value: world.jar.get(name) } : undefined),
  }),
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
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
});

const exportRoute = await import("@/app/api/me/export/route");
const eraseRoute = await import("@/app/api/profile/erase/route");
const { default: MySubmissionsPage } = await import("@/app/(workspace)/me/submissions/page");
const { default: ProfilePage } = await import("@/app/(workspace)/profile/page");
const { default: PublicProfilePage } = await import("@/app/(public)/u/[pubkey]/page");
const { encodeSession } = await import("@/lib/session");
const { mySubmissions } = await import("@/services/my-submissions");
const { ownData } = await import("@/services/own-data");
const { saveProfile } = await import("@/services/profile");

let conn: Db;
let close: () => Promise<void>;
let A: string;
let B: string;
let REVIEWER: string;
let OPS: string;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  world.conn = conn;
  world.jar = new Map();
  A = Keypair.random().publicKey();
  B = Keypair.random().publicKey();
  REVIEWER = Keypair.random().publicKey();
  OPS = Keypair.random().publicKey();
});

afterEach(async () => {
  await close();
});

function as(pubkey: string): void {
  world.jar.set("pw_session", encodeSession(pubkey));
}

async function addCampaign(n: number, fields: { prizes?: string[]; closedAt?: Date; deadlineAt?: Date; funderPubkey?: string } = {}): Promise<string> {
  const id = `cmp_${n}`;
  await conn.insert(campaigns).values({
    id,
    slug: `camp-${n}`,
    title: `Campaign ${n}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: fields.deadlineAt ?? new Date(Date.now() + 86_400_000),
    fundedAt: new Date(),
    closedAt: fields.closedAt ?? null,
    prizes: fields.prizes ?? null,
    funderPubkey: fields.funderPubkey ?? "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
  return id;
}

let seq = 0;
/** A transaction hash of its own for each recorded row: the database holds one decision and one release per hash. */
const hashOf = (key: string) => createHash("sha256").update(key).digest("hex");
async function addSubmission(pubkey: string, campaignId: string, fields: Partial<typeof submissions.$inferInsert> = {}): Promise<string> {
  const id = `sub_${++seq}`;
  await conn.insert(submissions).values({
    id,
    shortId: `short_${seq}`,
    campaignId,
    contributorPubkey: pubkey,
    workUrl: `https://x.com/a/status/${seq}00`,
    postId: `${seq}00`,
    xUserId: `x_${pubkey.slice(0, 6)}`,
    submittedAt: new Date(Date.now() - (100 - seq) * 60_000),
    ...fields,
  });
  return id;
}

async function decide(submissionId: string, outcome: "PASS" | "FAIL", appealOf: string | null = null): Promise<string> {
  const id = `dec_${++seq}`;
  await conn.insert(decisions).values({
    id,
    submissionId,
    reviewerPubkey: REVIEWER,
    outcome,
    appealOf,
    reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h".repeat(64),
    ledgerKey: `pw:${id}`,
    txHash: hashOf(`dec:${id}`),
  });
  await conn
    .update(submissions)
    .set({ status: outcome === "PASS" ? "decided" : "rejected" })
    .where(eq(submissions.id, submissionId));
  return id;
}

async function pay(submissionId: string, txHash = hashOf(`pay:${submissionId}`)): Promise<void> {
  await conn.insert(payouts).values({ id: `pay_${++seq}`, submissionId, amount: "5", status: "released", releaseTxHash: txHash, releasedAt: new Date() });
  await conn.update(submissions).set({ status: "paid" }).where(eq(submissions.id, submissionId));
}

/** Gives a wallet one row in every table the export reads. */
async function fillWallet(pubkey: string, campaignId: string): Promise<string> {
  await conn.insert(accounts).values({ pubkey, firstSeenAt: new Date(), lastSeenAt: new Date() });
  await saveProfile({ displayName: `Name ${pubkey.slice(0, 4)}`, telegram: "ada_writes", city: "Izmir", country: "TR" }, { pubkey }, conn);
  await conn.insert(xAccounts).values({ pubkey, xUserId: `x_${pubkey.slice(0, 6)}` });
  await conn.insert(xAccountLinks).values({ id: `link_${++seq}`, pubkey, xUserId: `x_${pubkey.slice(0, 6)}` });
  await conn.insert(funderRequests).values({ id: `req_${++seq}`, pubkey, team: `Team ${pubkey.slice(0, 4)}`, note: "We fund threads." });
  await conn.insert(roleGrants).values({ pubkey, role: "funder" });
  await conn.insert(accessLog).values({ id: `log_${++seq}`, pubkey, role: "funder", action: "grant", actorPubkey: OPS, via: "admin" });
  // An earlier sign-out on all devices: sessions issued since stay valid.
  await conn.insert(sessionRevocations).values({ pubkey, revokedBefore: new Date(Date.now() - 3_600_000) });
  const sub = await addSubmission(pubkey, campaignId);
  await decide(sub, "PASS");
  await pay(sub, `${pubkey.slice(1, 9).toLowerCase()}${"0".repeat(56)}`);

  // As a funder: a campaign of its own, with a third wallet's submission that this wallet reviewed, in the open and sealed.
  const funded = await addCampaign(++seq, { funderPubkey: pubkey });
  const theirs = await addSubmission(Keypair.random().publicKey(), funded);
  await conn.insert(decisions).values({
    id: `dec_${++seq}`,
    submissionId: theirs,
    reviewerPubkey: pubkey,
    outcome: "FAIL",
    reasonCode: "R03_TASK",
    signals: {},
    note: "",
    canonicalJson: "{}",
    decisionHash: "h".repeat(64),
    ledgerKey: `pw:rev_${seq}`,
    txHash: hashOf(`rev:${seq}`),
  });
  const round = `sr_${++seq}`;
  await conn.insert(sealedReviews).values({
    id: round,
    submissionId: theirs,
    campaignId: funded,
    itemRef: "item",
    schemaRef: "schema",
    revealRound: 1,
    commitDeadline: new Date(),
    revealDeadline: new Date(),
    auditorPubkey: OPS,
    operatorPubkey: OPS,
    createdBy: OPS,
  });
  await conn.insert(sealedReviewAssignments).values({ id: `sra_${++seq}`, sealedReviewId: round, reviewerPubkey: pubkey, commitment: `c_${seq}` });
  return sub;
}

function getExport(): Promise<Response> {
  return exportRoute.GET(new Request("https://proofwork.test/api/me/export"));
}

function postErase(body: unknown = {}): Promise<Response> {
  return eraseRoute.POST(new Request("https://proofwork.test/api/profile/erase", { method: "POST", headers: { "content-type": "application/json", origin: "https://proofwork.test" }, body: JSON.stringify(body) }));
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("mySubmissions", () => {
  it("lists the wallet's rows across campaigns, newest first, each with its state", async () => {
    const c1 = await addCampaign(1);
    const c2 = await addCampaign(2);
    const c3 = await addCampaign(3);
    const paid = await addSubmission(A, c1);
    await decide(paid, "PASS");
    await pay(paid);
    const failed = await addSubmission(A, c2);
    await decide(failed, "FAIL");
    await addSubmission(A, c3);
    await addSubmission(B, c1);

    const rows = await mySubmissions(A, conn);
    expect(rows.map((r) => r.campaign.slug)).toEqual(["camp-3", "camp-2", "camp-1"]);
    expect(rows.map((r) => r.state.kind)).toEqual(["in-review", "not-passed", "paid"]);
    expect(rows[2]?.state).toMatchObject({ kind: "paid", releaseTxHash: hashOf(`pay:${paid}`) });
  });

  it("gives a winner pass without a place 'not selected' once every place is given after the deadline", async () => {
    const c = await addCampaign(1, { prizes: ["10"], deadlineAt: new Date(Date.now() - 60_000) });
    const mine = await addSubmission(A, c);
    await decide(mine, "PASS");
    expect((await mySubmissions(A, conn))[0]?.state.kind).toBe("eligible");
    const theirs = await addSubmission(B, c);
    await decide(theirs, "PASS");
    await conn.insert(payouts).values({ id: "pay_w", submissionId: theirs, amount: "10", place: 1, status: "approved" });
    expect((await mySubmissions(A, conn))[0]?.state.kind).toBe("not-selected");
    expect((await mySubmissions(B, conn))[0]?.state).toMatchObject({ kind: "won", place: 1 });
  });

  it("lists a removed post and the one submitted after it", async () => {
    const c = await addCampaign(1);
    await addSubmission(A, c, { postRemovedAt: new Date(), withdrawnAt: new Date(), status: "rejected" });
    await addSubmission(A, c);
    expect((await mySubmissions(A, conn)).map((r) => r.state.kind)).toEqual(["in-review", "removed"]);
  });
});

describe("/profile?tab=submissions", () => {
  const render = async () => renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({ tab: "submissions" }) })) as ReactElement);

  it("is where the old /me/submissions address now leads", () => {
    expect(() => MySubmissionsPage()).toThrow("NEXT_REDIRECT /profile?tab=submissions");
  });

  it("asks a visitor without a session to connect", async () => {
    expect(text(await render())).toContain("Connect your Stellar wallet to continue.");
  });

  it("shows an empty state that links to /explore", async () => {
    as(A);
    const html = await render();
    expect(text(html)).toContain("No submissions yet.");
    expect(html).toContain('href="/explore"');
  });

  it("shows each row with its campaign link, label and the paid transaction", async () => {
    const c1 = await addCampaign(1);
    const c2 = await addCampaign(2);
    const paid = await addSubmission(A, c1);
    await decide(paid, "PASS");
    await pay(paid);
    await addSubmission(A, c2);
    as(A);
    const html = await render();
    expect(html).toContain('href="/c/camp-1"');
    expect(html).toContain('href="/c/camp-2"');
    expect(text(html)).toContain("In review");
    expect(text(html)).toContain("Paid");
    expect(html).toContain(hashOf(`pay:${paid}`));
  });
});

describe("/profile?tab=submissions after a FAIL", () => {
  const LINE = "You can ask for one re-review on the campaign page.";
  const page = async () => text(renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({ tab: "submissions" }) })) as ReactElement));

  it("says where a re-review can be asked, also after the deadline", async () => {
    const c = await addCampaign(1, { deadlineAt: new Date(Date.now() - 60_000) });
    await decide(await addSubmission(A, c), "FAIL");
    as(A);
    expect(await page()).toContain(LINE);
  });

  it("says nothing of it once the server would refuse one: closed, already used, sealed, or the post is gone", async () => {
    await decide(await addSubmission(A, await addCampaign(1, { closedAt: new Date() })), "FAIL");
    const twice = await addSubmission(A, await addCampaign(2));
    await decide(twice, "FAIL", await decide(twice, "FAIL"));
    const sealed = await addCampaign(3);
    await conn.update(campaigns).set({ founderSealedReview: true }).where(eq(campaigns.id, sealed));
    await decide(await addSubmission(A, sealed), "FAIL");
    const gone = await addSubmission(A, await addCampaign(4));
    await decide(gone, "FAIL");
    await conn.update(submissions).set({ postRemovedAt: new Date() }).where(eq(submissions.id, gone));
    as(A);
    expect(await mySubmissions(A, conn)).toHaveLength(4);
    expect(await page()).not.toContain(LINE);
  });
});

describe("/profile?tab=submissions edited flag", () => {
  const render = async () => renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve({ tab: "submissions" }) })) as ReactElement);

  it("notes a post edited after submission with a link to its newest version; an unedited or removed one has none", async () => {
    const c1 = await addCampaign(1);
    const c2 = await addCampaign(2);
    const edited = await addSubmission(A, c1);
    await conn.update(submissions).set({ postLatestId: "1841300000000000000" }).where(eq(submissions.id, edited));
    await addSubmission(A, c2);
    as(A);
    const rows = await mySubmissions(A, conn);
    expect(rows.map((r) => r.postLatestId).sort()).toEqual(["1841300000000000000", null]);
    let html = await render();
    expect(text(html).match(/Edited after submission/g)).toHaveLength(1);
    expect(html).toContain('href="https://x.com/i/status/1841300000000000000"');

    await conn.update(submissions).set({ status: "rejected", postRemovedAt: new Date(), withdrawnAt: new Date() }).where(eq(submissions.id, edited));
    expect((await mySubmissions(A, conn)).every((r) => r.postLatestId === null)).toBe(true);
    html = await render();
    expect(text(html)).not.toContain("Edited after submission");
    expect(html).not.toContain("/i/status/");
  });

  it("the data export carries the stored newest version", async () => {
    const c = await addCampaign(1);
    const s = await addSubmission(A, c);
    await conn.update(submissions).set({ postLatestId: "1841300000000000000" }).where(eq(submissions.id, s));
    const data = await ownData({ pubkey: A }, "testnet", conn);
    expect(data.submissions.map((r) => r.postLatestId)).toEqual(["1841300000000000000"]);
  });
});

describe("own data export", () => {
  it("holds how long each of the wallet's reviews took, and never on the contributor's side", async () => {
    await fillWallet(A, await addCampaign(1));
    const [mine] = await conn.select({ id: decisions.id }).from(decisions).where(eq(decisions.reviewerPubkey, A));
    await conn.insert(reviewTimes).values({ decisionId: mine!.id, secondsTotal: 42, secondsPerSignal: { R01: 7 } });
    const data = await ownData({ pubkey: A }, "testnet", conn);
    expect(data.reviewerDecisions[0]?.timing).toEqual({ secondsTotal: 42, secondsPerSignal: { R01: 7 } });
    expect(JSON.stringify(data.submissions)).not.toContain("secondsTotal");
  });

  it("holds the linked-wallet count the reviewer saw on each decision about the wallet's own posts", async () => {
    await fillWallet(A, await addCampaign(1));
    const [about] = (await ownData({ pubkey: A }, "testnet", conn)).submissions[0]!.decisions;
    expect(about?.sharedFundingCount).toBeNull();
    await conn.insert(reviewTimes).values({ decisionId: about!.id, secondsTotal: 42, secondsPerSignal: { R01: 7 }, sharedFundingCount: 3 });
    const after = await ownData({ pubkey: A }, "testnet", conn);
    expect(after.submissions[0]!.decisions[0]?.sharedFundingCount).toBe(3);
  });

  it("holds wallet A's rows and none keyed to wallet B", async () => {
    const c = await addCampaign(1);
    const subA = await fillWallet(A, c);
    const subB = await fillWallet(B, c);
    const data = await ownData({ pubkey: A }, "testnet", conn);

    expect(data.pubkey).toBe(A);
    expect(data.account).not.toBeNull();
    expect(data.profile).toMatchObject({ telegram: "ada_writes", city: "Izmir" });
    expect(data.xAccount?.xUserId).toBe(`x_${A.slice(0, 6)}`);
    expect(data.xAccountLinks).toHaveLength(1);
    expect(data.funderRequests).toHaveLength(1);
    expect(data.roleGrants).toEqual([expect.objectContaining({ role: "funder" })]);
    expect(data.submissions.map((s) => s.id)).toEqual([subA]);
    expect(data.submissions[0]?.decisions).toHaveLength(1);
    expect(data.submissions[0]?.payout?.status).toBe("released");
    expect(data.submissions[0]?.post).toMatchObject({ state: "live", removedAt: null, withdrawnAt: null });
    expect(data.sessionsRevokedBefore).not.toBeNull();
    expect(data.roleLog).toEqual([expect.objectContaining({ role: "funder", action: "grant" })]);
    expect(data.fundedCampaigns).toHaveLength(1);
    expect(data.reviewerDecisions).toEqual([expect.objectContaining({ reviewerPubkey: A, outcome: "FAIL", timing: null })]);
    expect(data.sealedReviewAssignments).toHaveLength(1);

    const json = JSON.stringify(data);
    expect(json).not.toContain(B);
    // Nor the operator who granted the role or ran the sealed round.
    expect(json).not.toContain(OPS);
    for (const id of [data.fundedCampaigns[0]?.id, data.reviewerDecisions[0]?.id, data.sealedReviewAssignments[0]?.id, data.roleLog[0]?.id]) {
      expect(id).toBeDefined();
    }
    const other = await ownData({ pubkey: B }, "testnet", conn);
    for (const id of [other.fundedCampaigns[0]?.id, other.reviewerDecisions[0]?.id, other.sealedReviewAssignments[0]?.id, other.roleLog[0]?.id]) {
      expect(id).toBeDefined();
      expect(json).not.toContain(`"${id}"`);
    }
    expect(json).not.toContain(B.slice(0, 6));
    expect(json).not.toContain(subB);
    expect(json).not.toContain(`Team ${B.slice(0, 4)}`);
    // The only other wallet is the reviewer that /verify already shows.
    expect(json).toContain(REVIEWER);
  });

  it("reads each row by the wallet's key, whichever wallet was stored first", async () => {
    const day = (n: number) => new Date(Date.UTC(2026, 10, n));
    const wallets = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    for (const [i, pubkey] of wallets.entries()) {
      await conn.insert(accounts).values({ pubkey, firstSeenAt: day(i + 1), lastSeenAt: day(i + 1) });
      await conn.insert(profiles).values({ pubkey, displayName: `wallet ${i}`, telegram: `tg_${i}`, city: `city ${i}` });
      await conn.insert(xAccounts).values({ pubkey, xUserId: `x_${i}` });
      await conn.insert(sessionRevocations).values({ pubkey, revokedBefore: day(i + 1) });
    }
    for (const [i, pubkey] of wallets.entries()) {
      const data = await ownData({ pubkey }, "testnet", conn);
      expect(data.profile).toMatchObject({ displayName: `wallet ${i}`, telegram: `tg_${i}`, city: `city ${i}` });
      expect(data.account).toMatchObject({ firstSeenAt: day(i + 1) });
      expect(data.xAccount).toMatchObject({ xUserId: `x_${i}` });
      expect(data.sessionsRevokedBefore).toEqual(day(i + 1));
    }
  });

  it("keeps only this wallet's X link history, not other wallets that held the same X account", async () => {
    await conn.insert(xAccountLinks).values([
      { id: "l1", pubkey: B, xUserId: "x1", linkedAt: new Date(Date.now() - 120_000), unlinkedAt: new Date(Date.now() - 60_000) },
      { id: "l2", pubkey: A, xUserId: "x1" },
    ]);
    const data = await ownData({ pubkey: A }, "testnet", conn);
    expect(data.xAccountLinks).toEqual([expect.objectContaining({ xUserId: "x1", unlinkedAt: null })]);
    expect(JSON.stringify(data)).not.toContain(B);
  });

  it("states each submission's post state", async () => {
    const c = await addCampaign(1);
    const removedAt = new Date();
    await addSubmission(A, c, { postCheckedAt: removedAt, postMissingAt: removedAt, postRemovedAt: removedAt, withdrawnAt: removedAt, status: "rejected" });
    const [s] = (await ownData({ pubkey: A }, "testnet", conn)).submissions;
    expect(s?.post).toEqual({ state: "removed", checkedAt: removedAt, missingAt: removedAt, hiddenAt: null, removedAt, withdrawnAt: removedAt });
  });

  it("answers 401 without a session", async () => {
    expect((await getExport()).status).toBe(401);
  });

  it("downloads the session wallet's rows as a JSON attachment that is not cached", async () => {
    const c = await addCampaign(1);
    await fillWallet(A, c);
    await fillWallet(B, c);
    as(A);
    const res = await getExport();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="proofwork-testnet-${A.slice(0, 6)}.json"`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ pubkey: A, network: "testnet" });
    expect(body).not.toContain(B);
  });

  it("rate limits downloads per session wallet", async () => {
    as(A);
    for (let i = 0; i < 10; i++) expect((await getExport()).status).toBe(200);
    expect((await getExport()).status).toBe(429);
  });
});

describe("profile erase", () => {
  it("answers 401 without a session", async () => {
    expect((await postErase()).status).toBe(401);
  });

  it("nulls the session wallet's fields, keeps the row, and leaves other wallets, decisions and payouts alone", async () => {
    const c = await addCampaign(1);
    const sub = await fillWallet(A, c);
    await fillWallet(B, c);
    as(A);
    expect((await postErase({ pubkey: B })).status).toBe(400);
    expect((await postErase()).status).toBe(200);

    const [mine] = await conn.select().from(profiles).where(eq(profiles.pubkey, A));
    expect(mine).toMatchObject({ displayName: null, bio: null, telegram: null, city: null, country: null });
    const [theirs] = await conn.select().from(profiles).where(eq(profiles.pubkey, B));
    expect(theirs?.displayName).toBe(`Name ${B.slice(0, 4)}`);
    expect(await conn.select().from(decisions).where(eq(decisions.submissionId, sub))).toHaveLength(1);
    expect(await conn.select().from(payouts).where(eq(payouts.submissionId, sub))).toHaveLength(1);
    expect(await conn.select().from(submissions).where(eq(submissions.id, sub))).toHaveLength(1);
    expect(await conn.select().from(accounts).where(eq(accounts.pubkey, A))).toHaveLength(1);
  });

  it("takes the public page down like a never-named wallet's", async () => {
    await saveProfile({ displayName: "Ada" }, { pubkey: A }, conn);
    const render = async () => renderToStaticMarkup((await PublicProfilePage({ params: Promise.resolve({ pubkey: A }) })) as ReactElement);
    expect(await render()).toContain("Ada");
    as(A);
    expect((await postErase()).status).toBe(200);
    // Its owner still finds the page, as a prompt to choose a name again; nobody else does.
    expect(await render()).toContain("not live yet");
    world.jar = new Map();
    await expect(render()).rejects.toThrow("NEXT_NOT_FOUND");
    as(B);
    await expect(render()).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("keeps a row for a wallet that never had one, so the prompt does not return", async () => {
    as(A);
    expect((await postErase()).status).toBe(200);
    expect(await conn.select().from(profiles).where(eq(profiles.pubkey, A))).toHaveLength(1);
  });

  it("rate limits erases per session wallet", async () => {
    as(A);
    for (let i = 0; i < 10; i++) expect((await postErase()).status).toBe(200);
    expect((await postErase()).status).toBe(429);
  });
});

describe("/profile settings", () => {
  it("names each section with a heading, one section per URL, and the X and data actions are named buttons", async () => {
    await conn.insert(xAccounts).values({ pubkey: A, xUserId: "x1" });
    as(A);
    const render = async (section?: string) =>
      renderToStaticMarkup((await ProfilePage({ searchParams: Promise.resolve(section ? { tab: "settings", section } : { tab: "settings" }) })) as ReactElement);
    const shown: Record<string, string> = {};
    for (const [section, id, title, buttons] of [
      [undefined, "profile", "Profile", []],
      ["connections", "connections", "Connections", ["Disconnect"]],
      ["wallet", "wallet", "Wallet and sessions", ["Sign out on all devices"]],
      ["privacy", "privacy", "Privacy and data", ["Download your data", "Erase profile"]],
    ] as const) {
      const html = await render(section);
      shown[id] = html;
      expect(html).toContain(`<section id="${id}" aria-labelledby="${id}-heading"`);
      expect(html).toMatch(new RegExp(`<h2 id="${id}-heading"[^>]*>${title}</h2>`));
      expect(html).toContain('href="/profile?tab=settings&amp;section=wallet"');
      for (const name of buttons) expect(html).toMatch(new RegExp(`<button[^>]*>(<span[^>]*>)?${name}(</span>)?</button>`));
    }
    expect(shown.wallet).toContain(A);
    expect(shown.privacy).toContain('href="/data"');
    // The danger zone shows only where it belongs.
    expect(shown.profile).not.toContain("Erase profile");
  });
});
