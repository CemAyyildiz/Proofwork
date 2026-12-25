import { Account, Horizon, Keypair, Networks, NotFoundError, type Transaction } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisionIntents, decisions, roleGrants, submissions } from "@/db/schema";
import { DecisionPendingError, HorizonDecisionLedger } from "@/ledger/decision-ledger";
import { decide, decideSchema, reviewTiming } from "@/services/review";
import type { PostAuthorReader } from "@/services/submission";
import { makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

/**
 * A decision that Horizon does not know and whose time is over may only sit in
 * a ledger Horizon has not taken in yet. Thrown away then, it would be on
 * chain and never in the app, and a second, different one would go on chain
 * under the same ledger key.
 *
 * Runs the real `decide` and the real `HorizonDecisionLedger`. Only the
 * network is a model: `core` is the ledger, `seen` what Horizon has ingested.
 */
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const SPAM = { ...ALL_PASS, not_spam: false, content_original: false, follows_brief: false };
const ALICE = { pubkey: "G_ALICE" };
const BOB = { pubkey: "G_BOB" };
const livePost: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

const httpError = (status: number, data: unknown) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
const refused = (code: string) => httpError(400, { status: 400, title: "Transaction Failed", extras: { result_codes: { transaction: code } } });

interface Landed {
  hash: string;
  key: string;
  value: string;
}

class Network {
  /** The network itself. */
  readonly core = { seq: 100n, landed: [] as Landed[] };
  /** What Horizon has ingested of it, and until when. */
  private seen = { seq: 100n, count: 0, closedAt: Date.now() };
  /** Horizon stops ingesting; the network goes on. */
  behind = false;
  /** Horizon catches up while the request waits for X or for the ledger's lock, before the account is read to sign. */
  catchesUpBeforeSigning = false;

  catchUp(): void {
    this.behind = false;
    this.ingest();
  }
  private ingest(): void {
    this.seen = { seq: this.core.seq, count: this.core.landed.length, closedAt: Date.now() };
  }
  private newestLedger(): string {
    if (!this.behind) this.ingest();
    return new Date(this.seen.closedAt).toISOString();
  }

  /** The parts of Horizon.Server the ledger calls. */
  get server(): Horizon.Server {
    const server = {
      loadAccount: async (id: string) => {
        if (this.catchesUpBeforeSigning) this.catchUp();
        if (!this.behind) this.ingest();
        return Object.assign(new Account(id, String(this.seen.seq)), { subentry_count: 0, balances: [{ asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" }] });
      },
      submitTransaction: async (tx: Transaction) => {
        // stellar-core checks the envelope against the network, not against what Horizon has ingested.
        if (BigInt(tx.sequence) !== this.core.seq + 1n) throw refused("tx_bad_seq");
        if (Number(tx.timeBounds?.maxTime) * 1000 < Date.now()) throw refused("tx_too_late");
        const op = tx.operations[0];
        if (op?.type !== "manageData") throw refused("tx_failed");
        this.core.seq += 1n;
        this.core.landed.push({ hash: tx.hash().toString("hex"), key: op.name, value: String(op.value) });
        // Horizon answers a submit only once it has ingested the ledger, and gives up after a while.
        if (this.behind) throw httpError(504, { status: 504, title: "Timeout" });
        this.ingest();
        return { hash: tx.hash().toString("hex") };
      },
      transactions: () => ({
        transaction: (hash: string) => ({
          call: async () => {
            if (!this.behind) this.ingest();
            const known = this.core.landed.slice(0, this.seen.count).some((t) => t.hash === hash);
            if (!known) throw new NotFoundError("Not Found", { status: 404 });
            return { successful: true };
          },
        }),
      }),
      root: async () => ({ history_latest_ledger_closed_at: this.newestLedger() }),
    };
    return server as unknown as Horizon.Server;
  }
}

let conn: Db;
let close: () => Promise<void>;
let network: Network;
let ledger: HorizonDecisionLedger;

const pass = () => decideSchema.parse({ submissionId: "sub_1", signals: ALL_PASS, reasonCode: "R00_PASS", note: "Real use of the product.", secondsTotal: 30 });
const fail = () => decideSchema.parse({ submissionId: "sub_1", signals: SPAM, reasonCode: "R06_SPAM", note: "Copied text.", secondsTotal: 30 });
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T10:00:00Z") });
  reviewTiming.badSeqRecheckMs = 0;
  ({ db: conn, close } = await makeTestDb());
  network = new Network();
  ledger = new HorizonDecisionLedger({ horizonUrl: "https://horizon.invalid", ledgerSecret: Keypair.random().secret(), networkPassphrase: Networks.TESTNET, server: network.server });
  await conn.insert(campaigns).values({
    id: "cmp_1",
    slug: "camp-1",
    title: "Campaign 1",
    brief: "A brief long enough to pass validation.",
    rewardAmount: "5",
    budget: "100",
    deadlineAt: new Date(Date.now() + 86_400_000),
    fundedAt: new Date(),
    funderPubkey: "G_FUNDER",
    disputeResolverPubkey: "G_DR",
  });
  await conn.insert(submissions).values({ id: "sub_1", shortId: "abc123", campaignId: "cmp_1", contributorPubkey: "G_CONTRIB", workUrl: "https://x.com/u/status/1", status: "pending" });
  await conn.insert(roleGrants).values([
    { pubkey: ALICE.pubkey, role: "reviewer" },
    { pubkey: BOB.pubkey, role: "reviewer" },
  ]);
});

afterEach(async () => {
  reviewTiming.badSeqRecheckMs = 6_000;
  vi.useRealTimers();
  await close();
});

/** Alice's PASS lands while Horizon is behind, so its answer is lost: the card says to try again in two minutes. */
async function aliceLandsUnseen(): Promise<void> {
  network.behind = true;
  await expect(decide(pass(), ALICE, ledger, conn, {}, livePost)).rejects.toBeInstanceOf(DecisionPendingError);
  expect(network.core.landed.map((t) => t.value.slice(0, 16))).toEqual(["v2|PASS|R00_PASS"]);
  expect(await conn.select().from(decisionIntents)).toHaveLength(1);
}

/** Every verdict the network holds for this post's first review. */
const onChain = () => network.core.landed.filter((t) => t.key === "pw:abc123").map((t) => t.value.split("|").slice(1, 3).join(" "));

describe("a decision that landed while Horizon was behind", () => {
  it("is the one the app records, when Horizon catches up during the next try", async () => {
    await aliceLandsUnseen();
    later(3 * 60_000);
    network.catchesUpBeforeSigning = true;
    await decide(fail(), BOB, ledger, conn, {}, livePost).catch(() => undefined);
    // Whatever that try answered, the next one finds a Horizon that knows everything.
    later(3 * 60_000);
    network.catchUp();
    await decide(fail(), BOB, ledger, conn, {}, livePost).catch(() => undefined);

    expect([...new Set(onChain())]).toEqual(["PASS R00_PASS"]);
    expect((await conn.select().from(decisions)).map((d) => `${d.reviewerPubkey} ${d.outcome}`)).toEqual(["G_ALICE PASS"]);
    expect((await conn.select().from(submissions).where(eq(submissions.id, "sub_1")))[0]?.status).toBe("decided");
  });

  it("is the one the app records, when Horizon is still behind at the next try and caught up at the one after", async () => {
    await aliceLandsUnseen();
    later(3 * 60_000);
    await decide(fail(), BOB, ledger, conn, {}, livePost).catch(() => undefined);
    later(3 * 60_000);
    network.catchUp();
    await decide(fail(), BOB, ledger, conn, {}, livePost).catch(() => undefined);

    expect([...new Set(onChain())]).toEqual(["PASS R00_PASS"]);
    expect((await conn.select().from(decisions)).map((d) => `${d.reviewerPubkey} ${d.outcome}`)).toEqual(["G_ALICE PASS"]);
  });
});
