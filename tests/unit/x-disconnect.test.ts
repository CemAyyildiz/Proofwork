import { Keypair } from "@stellar/stellar-sdk";
import { asc } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, submissions, xAccountLinks, xAccounts, type Submission } from "@/db/schema";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";

beforeAll(() => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  // Throwaway seeds generated per run: the env schema needs three distinct valid ones.
  vi.stubEnv("PLATFORM_ADMIN_SECRET", Keypair.random().secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", Keypair.random().secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", Keypair.random().secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
});

const { bindXAccount, otherWalletsOfX, unbindXAccount, xAccountFor } = await import("@/services/x-account");
const { createSubmission } = await import("@/services/submission");
const { reviewQueue } = await import("@/services/review");

const WALLET_A = Keypair.random().publicKey();
const WALLET_B = Keypair.random().publicKey();
const WALLET_C = Keypair.random().publicKey();
const X1 = "111";

let conn: Db;
let close: () => Promise<void>;

beforeEach(async () => {
  ({ db: conn, close } = await makeTestDb());
  await addCampaign(1);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await close();
});

async function addCampaign(n: number, closed = false): Promise<void> {
  await conn.insert(campaigns).values({
    id: `cmp_${n}`,
    slug: `camp-${n}`,
    title: `Campaign ${n}`,
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    fundedAt: new Date(),
    closedAt: closed ? new Date() : null,
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
}

let seq = 0;
async function addSubmission(
  pubkey: string,
  fields: Partial<Pick<Submission, "status" | "withdrawnAt" | "postRemovedAt" | "xUserId" | "campaignId">> = {},
): Promise<string> {
  const id = `sub_${++seq}`;
  await conn.insert(submissions).values({
    id,
    shortId: `short_${seq}`,
    campaignId: "cmp_1",
    contributorPubkey: pubkey,
    workUrl: `https://x.com/a/status/${seq}00`,
    postId: `${seq}00`,
    xUserId: X1,
    ...fields,
  });
  return id;
}

/** Records a FAIL on the submission: the first decision, or the appeal's when `appealOf` names the first. */
async function fail(submissionId: string, id: string, appealOf: string | null = null): Promise<void> {
  await conn.insert(decisions).values({
    id,
    submissionId,
    reviewerPubkey: "G_REVIEWER",
    outcome: "FAIL",
    reasonCode: "R03_TASK",
    signals: {},
    note: "no",
    appealOf,
    canonicalJson: "{}",
    decisionHash: id,
    ledgerKey: id,
  });
}

const history = () => conn.select().from(xAccountLinks).orderBy(asc(xAccountLinks.linkedAt), asc(xAccountLinks.id));

describe("bind history", () => {
  it("opens one history row with the binding, at its connected time", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    const [bound] = await conn.select().from(xAccounts);
    const rows = await history();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ pubkey: WALLET_A, xUserId: X1, unlinkedAt: null, linkedAt: bound?.connectedAt });
  });

  it("writes no history for a refused bind or a repeat of the same pair", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await bindXAccount(WALLET_A, X1, conn);
    await expect(bindXAccount(WALLET_B, X1, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(bindXAccount(WALLET_A, "222", conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await history()).toHaveLength(1);
  });
});

describe("unbindXAccount", () => {
  it("nothing in flight: removes the binding and closes its history row", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    expect(await xAccountFor(WALLET_A, conn)).toBeNull();
    const rows = await history();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.unlinkedAt).toBeInstanceOf(Date);
  });

  it("not bound: refuses with CONFLICT and writes nothing", async () => {
    await expect(unbindXAccount({ pubkey: WALLET_A }, conn)).rejects.toMatchObject({ code: "CONFLICT", message: "no X account connected" });
    expect(await history()).toHaveLength(0);
  });

  it.each([
    ["pending", {}, "is in review"],
    ["appealed", { status: "appealed" as const }, "is in review"],
    ["decided on an open campaign", { status: "decided" as const }, "has passed"],
    ["removed from X but not withdrawn", { postRemovedAt: new Date() }, "is in review"],
    ["failed on an open campaign with its appeal unused", { status: "rejected" as const }, "can still get its re-review"],
  ])("in flight (%s): refuses, names the campaign and the reason, and keeps the binding and history open", async (_label, fields, why) => {
    await bindXAccount(WALLET_A, X1, conn);
    await addSubmission(WALLET_A, fields);
    await expect(unbindXAccount({ pubkey: WALLET_A }, conn)).rejects.toMatchObject({
      code: "CONFLICT",
      message: `Your post in Campaign 1 ${why}. You can disconnect X once that campaign is closed`,
    });
    expect(await xAccountFor(WALLET_A, conn)).toMatchObject({ xUserId: X1 });
    expect((await history())[0]?.unlinkedAt).toBeNull();
  });

  it("in flight: a FAIL with its appeal unused, even when a decision is recorded", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await fail(await addSubmission(WALLET_A, { status: "rejected" }), "dec_1");
    await expect(unbindXAccount({ pubkey: WALLET_A }, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await xAccountFor(WALLET_A, conn)).toMatchObject({ xUserId: X1 });
  });

  it.each([
    ["paid", { status: "paid" as const }, 0],
    ["failed after its appeal", { status: "rejected" as const }, 2],
    ["failed and removed from X", { status: "rejected" as const, postRemovedAt: new Date() }, 1],
    ["failed on a closed campaign", { status: "rejected" as const, campaignId: "cmp_2" }, 1],
    ["withdrawn", { withdrawnAt: new Date(), postRemovedAt: new Date() }, 0],
    ["decided on a closed campaign", { status: "decided" as const, campaignId: "cmp_2" }, 0],
  ])("not in flight (%s): disconnects", async (_label, fields, decided) => {
    await addCampaign(2, true);
    await bindXAccount(WALLET_A, X1, conn);
    const sub = await addSubmission(WALLET_A, fields);
    if (decided >= 1) await fail(sub, "dec_1");
    if (decided >= 2) await fail(sub, "dec_2", "dec_1");
    await expect(unbindXAccount({ pubkey: WALLET_A }, conn)).resolves.toBeUndefined();
    expect(await xAccountFor(WALLET_A, conn)).toBeNull();
  });

  it("only looks at the caller's own submissions and only unbinds the caller", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await bindXAccount(WALLET_B, "222", conn);
    await addSubmission(WALLET_B, { xUserId: "222" });
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    expect(await xAccountFor(WALLET_A, conn)).toBeNull();
    expect(await xAccountFor(WALLET_B, conn)).toMatchObject({ xUserId: "222" });
  });

  it("re-bind elsewhere: B connects X 1 after A let it go, and the history holds both bindings", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    await bindXAccount(WALLET_B, X1, conn);
    expect(await xAccountFor(WALLET_B, conn)).toMatchObject({ xUserId: X1 });
    const rows = await history();
    expect(rows.map((r) => [r.pubkey, r.xUserId, r.unlinkedAt === null])).toEqual([
      [WALLET_A, X1, false],
      [WALLET_B, X1, true],
    ]);
  });

  it("A can connect another X account after disconnecting", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    await bindXAccount(WALLET_A, "222", conn);
    expect(await xAccountFor(WALLET_A, conn)).toMatchObject({ xUserId: "222" });
  });
});

describe("otherWalletsOfX", () => {
  const others = async (xUserId: string | null, contributorPubkey: string) => (await otherWalletsOfX([{ id: "s", xUserId, contributorPubkey }], conn)).get("s");

  it("counts each other wallet once, never the one asked about", async () => {
    expect(await others(X1, WALLET_C)).toBe(0);
    await bindXAccount(WALLET_A, X1, conn);
    expect(await others(X1, WALLET_A)).toBe(0);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    await bindXAccount(WALLET_B, X1, conn);
    await unbindXAccount({ pubkey: WALLET_B }, conn);
    await bindXAccount(WALLET_A, X1, conn);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    await bindXAccount(WALLET_C, X1, conn);
    expect(await others(X1, WALLET_C)).toBe(2);
    expect(await others(X1, WALLET_A)).toBe(2);
    expect(await others("222", WALLET_C)).toBe(0);
    // A submission from before X accounts were connected has none on record.
    expect(await others(null, WALLET_A)).toBe(0);
    expect(await otherWalletsOfX([], conn)).toEqual(new Map());
  });
});

describe("review queue", () => {
  it("counts the other wallets the submission's X account was bound to, 0 for a first-time account", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    await bindXAccount(WALLET_B, X1, conn);
    await bindXAccount(WALLET_C, "222", conn);
    const rebound = await addSubmission(WALLET_B);
    const fresh = await addSubmission(WALLET_C, { xUserId: "222" });
    const legacy = await addSubmission(Keypair.random().publicKey(), { xUserId: null });
    const counts = new Map((await reviewQueue({ pubkey: "G_ANY_REVIEWER" }, conn, new Set())).map((q) => [q.submissionId, q.xOtherWallets]));
    expect(counts).toEqual(
      new Map([
        [rebound, 1],
        [fresh, 0],
        [legacy, 0],
      ]),
    );
  });
});

describe("a disconnect racing a submission", () => {
  const trusted = async () => true;
  const noSource = async () => null;
  const INPUT = { campaignSlug: "camp-1", workUrl: "https://x.com/a/status/999" };

  it("disconnect first: the submission that read the binding before is refused for having no X account", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      asked = resolve;
    });
    // The submission has read the binding and passed every check; it waits on X while the disconnect runs.
    const lookup: PostAuthorReader = async () => {
      asked();
      await gate;
      return { found: true, authorId: X1, latestId: null };
    };
    const submitting = createSubmission(INPUT, { pubkey: WALLET_A }, conn, trusted, noSource, lookup);
    await reached;
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    release();
    await expect(submitting).rejects.toMatchObject({ code: "CONFLICT", message: "connect your X account first" });
    expect(await conn.select().from(submissions)).toHaveLength(0);
  });

  it("submission first: the disconnect is refused and the submission keeps its X account", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    const s = await createSubmission(INPUT, { pubkey: WALLET_A }, conn, trusted, noSource, async () => ({ found: true, authorId: X1, latestId: null }));
    expect(s.xUserId).toBe(X1);
    await expect(unbindXAccount({ pubkey: WALLET_A }, conn)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await xAccountFor(WALLET_A, conn)).toMatchObject({ xUserId: X1 });
  });

  it("started together: never both succeed", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    const results = await Promise.allSettled([
      createSubmission(INPUT, { pubkey: WALLET_A }, conn, trusted, noSource, async () => ({ found: true, authorId: X1, latestId: null })),
      unbindXAccount({ pubkey: WALLET_A }, conn),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rows = await conn.select().from(submissions);
    for (const row of rows) expect(row.xUserId).toBe(X1);
  });
});

describe("a block follows the X account", () => {
  const block = (pubkey: string) => conn.insert(accounts).values({ pubkey, blockedAt: new Date(), blockedReason: "fraud", blockedBy: "G_OPS" });

  it("a blocked wallet cannot disconnect, so its X account stays taken", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await block(WALLET_A);
    await expect(unbindXAccount({ pubkey: WALLET_A }, conn)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await xAccountFor(WALLET_A, conn)).toMatchObject({ xUserId: X1 });
    await expect(bindXAccount(WALLET_B, X1, conn)).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "x_taken" } });
  });

  it("an X account a wallet held before it was blocked cannot be bound to another wallet", async () => {
    await bindXAccount(WALLET_A, X1, conn);
    await unbindXAccount({ pubkey: WALLET_A }, conn);
    await block(WALLET_A);
    await expect(bindXAccount(WALLET_B, X1, conn)).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "x_taken" } });
    expect(await conn.select().from(xAccounts)).toEqual([]);

    // Another X account is unaffected.
    await bindXAccount(WALLET_B, "222", conn);
    expect(await xAccountFor(WALLET_B, conn)).toMatchObject({ xUserId: "222" });
  });
});
