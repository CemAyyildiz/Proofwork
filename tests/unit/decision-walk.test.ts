import { Account, Horizon, Keypair, Networks, NotFoundError, type Transaction } from "@stellar/stellar-sdk";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, decisionIntents, decisions, roleGrants, submissions } from "@/db/schema";
import { HorizonDecisionLedger } from "@/ledger/decision-ledger";
import { decide, decideSchema, requestAppeal, reviewTiming } from "@/services/review";
import type { PostAuthorReader } from "@/services/submission";
import { chance } from "./chance";
import { makeTestDb } from "./db";

vi.mock("server-only", () => ({}));

/**
 * Random walks of reviewers through the real `decide` and the real
 * `HorizonDecisionLedger`, on a network that loses answers, lands
 * transactions late, has a Horizon that falls behind, and with requests that
 * die in the middle. One post never gets two different records under one
 * ledger key, no record is on chain and not in the app, and once the network
 * is well every open post can be decided by pressing alone.
 */
const ALL_PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const SPAM = { ...ALL_PASS, not_spam: false, content_original: false, follows_brief: false };

const httpError = (status: number, data: unknown) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });
const refused = (code: string) => httpError(400, { status: 400, title: "Transaction Failed", extras: { result_codes: { transaction: code } } });
const live: PostAuthorReader = async () => ({ found: true, authorId: "x", latestId: null });

interface Landed {
  hash: string;
  key: string;
  memo: string;
  at: number;
}

class Dead extends Error {}

class Network {
  healthy = false;
  readonly landed: Landed[] = [];
  private seq = 100n;
  private readonly queue: Array<{ tx: Transaction; at: number }> = [];
  private horizonAt = Date.now();
  readonly notes: string[] = [];
  /** Rejects the request that dies next. */
  private die: ((e: Error) => void) | null = null;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(readonly rnd: () => number) {}

  note(s: string): void {
    this.notes.push(`${new Date(Date.now()).toISOString().slice(11, 19)} ${s}`);
  }

  private apply(tx: Transaction): void {
    const op = tx.operations[0];
    if (BigInt(tx.sequence) !== this.seq + 1n) throw refused("tx_bad_seq");
    if (Number(tx.timeBounds?.maxTime) * 1000 < Date.now()) throw refused("tx_too_late");
    if (op?.type !== "manageData") throw refused("tx_failed");
    this.seq += 1n;
    this.landed.push({ hash: tx.hash().toString("hex"), key: op.name, memo: Buffer.from(tx.memo.value as Buffer).toString("hex"), at: Date.now() });
    this.note(`landed ${tx.hash().toString("hex").slice(0, 6)} ${op.name} ${String(op.value)}`);
  }

  pass(ms: number): void {
    const until = Date.now() + ms;
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at);
      const next = this.queue[0];
      if (!next || next.at > until) break;
      this.queue.shift();
      vi.setSystemTime(Math.max(next.at, Date.now()));
      try {
        this.apply(next.tx);
      } catch {
        // Its number was used, or it is too late.
      }
    }
    vi.setSystemTime(until);
    if (this.healthy || this.rnd() < 0.75) this.horizonAt = Math.max(this.horizonAt, Date.now() - (this.healthy || this.rnd() < 0.7 ? 0 : this.rnd() * 90_000));
  }

  /** The ledger's lock; a request that dies lets it go, as Postgres does with its connection. */
  lock = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = this.tail.then(
      () =>
        new Promise<T>((resolve, reject) => {
          this.die = reject;
          fn().then(resolve, reject);
        }),
    );
    this.tail = run.catch(() => undefined);
    return run;
  };
  private dead<T>(where: string): Promise<T> {
    this.note(`request dies ${where}`);
    this.die?.(new Dead(where));
    return new Promise<T>(() => undefined);
  }

  private ask(): void {
    this.pass(this.rnd() * 1500);
    if (!this.healthy && this.rnd() < 0.05) throw httpError(503, { status: 503, title: "Unavailable" });
  }

  get server(): Horizon.Server {
    const known = () => this.landed.filter((t) => t.at <= this.horizonAt);
    const server = {
      loadAccount: async (id: string) => {
        this.ask();
        return Object.assign(new Account(id, String(100n + BigInt(known().length))), { subentry_count: 0, balances: [{ asset_type: "native", balance: "100.0000000", selling_liabilities: "0.0000000" }] });
      },
      submitTransaction: async (tx: Transaction) => {
        const hash = tx.hash().toString("hex");
        this.pass(this.rnd() * 3000);
        const r = this.healthy ? 0 : this.rnd();
        const mode = r < 0.55 ? "ok" : r < 0.65 ? "lost" : r < 0.8 ? "late" : r < 0.86 ? "fee" : r < 0.93 ? "dies-sent" : "dies-unsent";
        this.note(`submit ${hash.slice(0, 6)} ${mode}`);
        if (known().some((t) => t.hash === hash)) return { hash };
        if (mode === "lost") throw new Error("socket hang up");
        if (mode === "fee") throw refused("tx_insufficient_fee");
        if (mode === "dies-unsent") return this.dead("before it sent");
        if (mode === "late") {
          // In the queue of the network; only the envelope with the next number gets there.
          if (BigInt(tx.sequence) !== this.seq + 1n) throw refused("tx_bad_seq");
          this.queue.push({ tx, at: Date.now() + this.rnd() * Math.max(0, Number(tx.timeBounds?.maxTime) * 1000 - Date.now()) });
          throw httpError(504, { status: 504, title: "Timeout" });
        }
        this.apply(tx);
        if (mode === "dies-sent") return this.dead("after it sent");
        // Horizon answers once it has the ledger, and gives up after a while.
        if (this.horizonAt < Date.now() - 6_000 && this.rnd() < 0.8) throw httpError(504, { status: 504, title: "Timeout" });
        this.horizonAt = Date.now();
        return { hash };
      },
      transactions: () => ({
        transaction: (hash: string) => ({
          call: async () => {
            this.ask();
            if (!known().some((t) => t.hash === hash)) throw new NotFoundError("Not Found", { status: 404 });
            return { successful: true };
          },
        }),
      }),
      root: async () => {
        this.ask();
        return { history_latest_ledger_closed_at: new Date(this.horizonAt).toISOString() };
      },
    };
    return server as unknown as Horizon.Server;
  }
}

let conn: Db;
let close: () => Promise<void>;
beforeAll(async () => {
  reviewTiming.badSeqRecheckMs = 0;
  ({ db: conn, close } = await makeTestDb());
});
afterAll(async () => {
  reviewTiming.badSeqRecheckMs = 6_000;
  await close();
});
afterEach(() => vi.useRealTimers());

async function walk(seed: number): Promise<void> {
  const rnd = chance(seed);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const net = new Network(rnd);
  const ledger = new HorizonDecisionLedger({ horizonUrl: "https://horizon.invalid", ledgerSecret: Keypair.random().secret(), networkPassphrase: Networks.TESTNET, server: net.server, lock: net.lock });
  const id = `cmp_${seed}`;
  const reviewers = ["A", "B"].map((r) => `G_${r}${seed}`);
  const subs = [1, 2].map((i) => ({ id: `sub_${seed}_${i}`, shortId: `d${seed}x${i}`, contributor: `G_C${seed}_${i}` }));
  const problems: string[] = [];
  const must = (ok: boolean, what: string) => {
    if (!ok && !problems.includes(what)) problems.push(what);
  };
  await conn.insert(campaigns).values({ id, slug: `walk-${seed}`, title: "Walk", brief: "A brief long enough to pass validation.", rewardAmount: "5", budget: "100", deadlineAt: new Date(Date.now() + 86_400_000 * 30), fundedAt: new Date(), funderPubkey: `G_F${seed}`, disputeResolverPubkey: `G_DR${seed}` });
  for (const s of subs) await conn.insert(submissions).values({ id: s.id, shortId: s.shortId, campaignId: id, contributorPubkey: s.contributor, workUrl: `https://x.com/u/status/${seed}${s.id.slice(-1)}`, status: "pending" });
  const grant = (pubkey: string) => conn.insert(roleGrants).values({ pubkey, role: "reviewer", campaignId: id });
  for (const r of reviewers) await grant(r);

  const statusOf = async (sid: string) => (await conn.select().from(submissions).where(eq(submissions.id, sid)))[0]!.status;
  const rowsOf = (sid: string) => conn.select().from(decisions).where(eq(decisions.submissionId, sid));

  const audit = async () => {
    for (const s of subs) {
      const rows = await rowsOf(s.id);
      must(rows.filter((d) => d.appealOf === null).length <= 1 && rows.filter((d) => d.appealOf !== null).length <= 1, `${s.shortId} has ${rows.length} decisions`);
      for (const d of rows) {
        const tx = net.landed.find((t) => t.hash === d.txHash);
        must(tx !== undefined, `${s.shortId}: the decision's transaction is not on chain`);
        must(tx === undefined || (tx.memo === d.decisionHash && tx.key === d.ledgerKey), `${s.shortId}: the transaction carries another record`);
      }
      for (const key of [`pw:${s.shortId}`, `pw:${s.shortId}:a1`]) {
        const memos = new Set(net.landed.filter((t) => t.key === key).map((t) => t.memo));
        must(memos.size <= 1, `${key} has ${memos.size} different records on chain`);
      }
    }
  };

  const press = async (sid: string, reviewer: string, pass: boolean): Promise<string> => {
    const input = decideSchema.parse({ submissionId: sid, signals: pass ? ALL_PASS : SPAM, reasonCode: pass ? "R00_PASS" : "R06_SPAM", note: `by ${reviewer}`, secondsTotal: 30 });
    const who = `${reviewer.slice(0, 3)} ${pass ? "PASS" : "FAIL"} ${sid.slice(-1)}`;
    try {
      const d = await decide(input, { pubkey: reviewer }, ledger, conn, {}, live);
      net.note(`${who}: recorded ${d.outcome} of ${d.reviewerPubkey.slice(0, 3)}${d.resumed ? " (resumed)" : ""}`);
      return "recorded";
    } catch (e) {
      net.note(`${who}: ${(e as Error).message}`);
      return (e as Error).message;
    }
  };
  const anyOf = <T>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!;

  for (let i = 0; i < 26 && problems.length === 0; i++) {
    const one = () => press(anyOf(subs).id, anyOf(reviewers), rnd() < 0.5);
    const r = rnd();
    if (r < 0.12) {
      const s = anyOf(subs);
      await requestAppeal(s.id, { pubkey: s.contributor }, conn).then(
        () => net.note(`appeal of ${s.id.slice(-1)}`),
        () => undefined,
      );
    } else if (r < 0.16) {
      const out = anyOf(reviewers);
      await conn.delete(roleGrants).where(and(eq(roleGrants.pubkey, out), eq(roleGrants.campaignId, id)));
      net.note(`${out.slice(0, 3)} loses the role`);
    } else if (r < 0.22) {
      for (const p of reviewers) if ((await conn.select().from(roleGrants).where(and(eq(roleGrants.pubkey, p), eq(roleGrants.campaignId, id)))).length === 0) await grant(p);
    } else if (rnd() < 0.25) await Promise.all([one(), one()]);
    else await one();
    await audit();
    net.pass(rnd() * (rnd() < 0.3 ? 260_000 : 40_000));
  }

  net.healthy = true;
  net.note("--- the network is well");
  net.pass(400_000);
  for (const p of reviewers) if ((await conn.select().from(roleGrants).where(and(eq(roleGrants.pubkey, p), eq(roleGrants.campaignId, id)))).length === 0) await grant(p);
  for (const s of subs) {
    let last = "";
    for (let i = 0; i < 4 && ["pending", "appealed"].includes(await statusOf(s.id)); i++) {
      last = await press(s.id, reviewers[1]!, false);
      net.pass(130_000);
    }
    must(!["pending", "appealed"].includes(await statusOf(s.id)), `${s.shortId} cannot be decided; last answer: ${last}`);
  }
  await audit();
  for (const s of subs) {
    const hashes = (await rowsOf(s.id)).map((d) => d.decisionHash);
    for (const t of net.landed.filter((x) => x.key.startsWith(`pw:${s.shortId}`))) must(hashes.includes(t.memo), `${t.key} is on chain and not in the app`);
    must((await conn.select().from(decisionIntents).where(eq(decisionIntents.submissionId, s.id))).length === 0, `${s.shortId} keeps an intent`);
  }
  if (problems.length > 0) throw new Error(`${problems.join(" | ")}\nseed ${seed}\n${net.notes.join("\n")}`);
}

const FROM = Number(process.env["WALK_FROM"] ?? 1);
const SEEDS = Number(process.env["WALK_SEEDS"] ?? 40);

it("whatever happens on the way, one post never gets two records, and each one on Stellar is in the app", async () => {
  const broken: string[] = [];
  for (let seed = FROM; seed < FROM + SEEDS && broken.length < 3; seed++) await walk(seed).catch((e: Error) => broken.push(e.message));
  expect(broken).toEqual([]);
}, 600_000);
