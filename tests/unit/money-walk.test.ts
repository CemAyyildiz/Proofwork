import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { campaigns, escrowOps, payouts, roleGrants, submissions, type Campaign, type EscrowOp } from "@/db/schema";
import type { BoardRow } from "@/components/workspace/submissions-board";
import type { CampaignStage, CloseBlocker, NextStep, SubmissionCounts } from "@/domain/campaign-status";
import { DecisionPendingError, DecisionRejectedError, FakeDecisionLedger, type SignedDecision } from "@/ledger/decision-ledger";
import type { PostAuthor } from "@/x/port";
import { numbers } from "./chance";
import { asOwner, makeTestDb } from "./db";
import { horizonAccount } from "./funder-wallet";
import { amountOf, Net, plus, stroops, type Landing, type Send } from "./walk-net";

/**
 * Money, by chance. The app's services, money routes and the pages' own
 * client code go through long random walks on `walk-net.ts`: the fake escrow
 * with time in it, where replies are lost, transactions land late, Horizon and
 * the RPC node fall behind or stop, wallets send what they sign, people press
 * twice, in two tabs or on an old page, and others act on the escrow with
 * another client.
 *
 * After every step the chain's own books are held against the database
 * (`check`). At the end everything answers again: one press each brings the
 * records in line with the chain (`level`), and the buttons the pages offer
 * bring every campaign to its end with an empty escrow (`finish`, `ended`).
 *
 * A failure names its seed. The shortest run that still fails is written with
 *   WALK_FROM=<seed> WALK_SEEDS=1 WALK_LOG=/tmp/walk.log pnpm vitest run tests/unit/money-walk.test.ts
 * and `WALK_REPLAY` (a seed, or the steps such a run ends with) walks once and
 * writes everything down. For a long search set WALK_FROM, WALK_SEEDS,
 * WALK_STEPS and WALK_LIMIT (ms).
 */

const world = vi.hoisted(() => ({ conn: undefined as unknown, net: undefined as unknown, x: undefined as unknown, keys: { admin: "", ops: "", ledger: "" }, ids: 0 }));
/** Who sent the request that is being handled, and whether it breaks after so many steps: for good (the platform stops it), or `once` (one query or call fails). */
interface Request1 {
  pubkey: string;
  steps: number | null;
  once: boolean;
}
const request = new AsyncLocalStorage<Request1>();

class Stopped extends Error {
  constructor() {
    super("the function was stopped");
    this.name = "Stopped";
  }
}
/** One step of the request that is handled: a database query or a call to the network. */
function alive(): void {
  const r = request.getStore();
  if (!r || r.steps === null) return;
  if (r.steps <= 0) {
    if (r.once) r.steps = null;
    throw new Stopped();
  }
  r.steps -= 1;
}

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const r = request.getStore();
      return name === "pw_session" && r ? { name, value: encodeSession(r.pubkey) } : undefined;
    },
  }),
}));
vi.mock("@/x", () => ({ getX: () => world.x }));
vi.mock("@/db/client", () => ({
  get db() {
    return world.conn;
  },
}));
vi.mock("@/escrow", () => ({ getEscrow: () => world.net, getPlatformKeys: () => world.keys }));
vi.mock("@/lib/ratelimit", () => ({ enforce: async () => undefined, limiters: {} }));
vi.mock("@/lib/ids", async (load) => {
  const real = await load<typeof import("@/lib/ids")>();
  const letters = "abcdefghijkmnpqrstuvwxyz23456789";
  const next = () => (world.ids += 1);
  return {
    ...real,
    newId: (prefix: string) => `${prefix}_${String(next()).padStart(6, "0")}`,
    newShortId: () => {
      let n = next();
      let out = "";
      for (let i = 0; i < 8; i++, n = Math.floor(n / 32)) out = letters[n % 32] + out;
      return out;
    },
  };
});
vi.mock("@/lib/logger", async (load) => {
  const quiet = () => undefined;
  return { ...(await load<typeof import("@/lib/logger")>()), log: { debug: quiet, info: quiet, warn: quiet, error: quiet } };
});

const { encodeSession } = await import("@/lib/session");
const { isAppError } = await import("@/lib/errors");
const escrowRoute = await import("@/app/api/campaigns/[id]/escrow/route");
const payoutsRoute = await import("@/app/api/campaigns/[id]/payouts/route");
const remainderRoute = await import("@/app/api/campaigns/[id]/remainder/route");
const { MoneyCallError, escrowCall, finishedOf, payoutsCall, remainderCall } = await import("@/components/money-call");
const { walletStep } = await import("@/components/wallet-step");
const { releaseSelected } = await import("@/components/release-flow");
const { approveInChunks } = await import("@/components/approve-flow");
const { boardRows } = await import("@/components/workspace/board-rows");
const { approvable } = await import("@/components/workspace/winner-picks");
const { returnRemainder } = await import("@/components/workspace/remainder-return");
const { campaignStage, closeBlockers, deadlinePassed, leftOver, nextStep, NO_SUBMISSIONS, payoutState, withUnrecorded } = await import("@/domain/campaign-status");
const { createCampaign, deploySubmitted, fundMayLand, fundSubmitted, getCampaignById, submissionCountsFor } = await import("@/services/campaign");
const { settledOutside } = await import("@/services/escrow-balance");
const { listOps } = await import("@/services/escrow-ops");
const { submissionsForFunder } = await import("@/services/payout");
const { recordOutside } = await import("@/services/remainder");
const { awaitingReturn, openableCampaigns } = await import("@/services/access");
const { createSubmission } = await import("@/services/submission");
const { decide, requestAppeal, reviewTiming } = await import("@/services/review");
const { blockedAmong, blockState, blockWallet, unblockWallet } = await import("@/services/moderation");
const { sweepPosts } = await import("@/services/post-check");
const { txHashOf } = await import("@/lib/tx");

/* ------------------------------------------------------------------ chance */

const oneOf = <T>(list: readonly T[], n: number): T => list[n % list.length] as T;
/** `[weight, value]` pairs. */
function weighted<T>(pairs: ReadonlyArray<readonly [number, T]>, n: number): T {
  let left = n % pairs.reduce((sum, [w]) => sum + w, 0);
  for (const [w, v] of pairs) {
    if (left < w) return v;
    left -= w;
  }
  return (pairs[0] as readonly [number, T])[1];
}

/** One step: what is tried, and the numbers that say with whom, on what and with which luck. */
export interface Step {
  a: Action;
  n: number[];
}

/* ------------------------------------------------------------------ people */

const keyOf = (name: string) => Keypair.fromRawEd25519Seed(createHash("sha256").update(`walk ${name}`).digest());
const G = (name: string) => keyOf(name).publicKey();
const FUNDER = G("funder");
const RESOLVER = G("resolver");
const OPERATOR = G("operator");
const REVIEWERS = [G("reviewer 1"), G("reviewer 2"), G("reviewer 3")];
const PEOPLE = Array.from({ length: 6 }, (_, i) => G(`contributor ${i}`));
const STRANGER = G("stranger");
const NAMES = new Map<string, string>([
  [FUNDER, "funder"], [RESOLVER, "resolver"], [OPERATOR, "operator"], [STRANGER, "stranger"],
  ...REVIEWERS.map((k, i) => [k, `reviewer${i + 1}`] as const), ...PEOPLE.map((k, i) => [k, `contributor${i}`] as const),
]);

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2027, 0, 11, 9);

/* ------------------------------------------------------------------ the decision account, whose replies get lost too */

class Ledger extends FakeDecisionLedger {
  next: "ok" | "lost" | "landed-lost" | "late" | "rejected" = "ok";
  private late: Array<{ signed: SignedDecision; at: number }> = [];
  private settle(): void {
    for (const l of this.late.filter((x) => x.at <= Date.now())) if (l.at < l.signed.expiresAt.getTime()) void super.submit(l.signed);
    this.late = this.late.filter((x) => x.at > Date.now());
  }
  override async submit(signed: SignedDecision): Promise<void> {
    alive();
    this.settle();
    const mode = this.next;
    this.next = "ok";
    if (mode === "rejected") throw new DecisionRejectedError("refused");
    if (mode === "late") this.late.push({ signed, at: Date.now() + 40 * SECOND });
    if (mode === "ok" || mode === "landed-lost") await super.submit(signed);
    if (mode !== "ok") throw new DecisionPendingError();
  }
  override async status(signed: Pick<SignedDecision, "txHash" | "expiresAt">) {
    alive();
    this.settle();
    return super.status(signed);
  }
}

/* ------------------------------------------------------------------ the world */

type Kind = "deploy" | "fund" | "abandon" | "approve" | "release" | "close" | "return";
type Signing = "signs" | "declines" | "fails" | "slow" | "sends" | "sends-and-fails" | "leaves";

/** How one press goes. */
interface Luck {
  send: Send;
  /** Which of the transactions of the press meets it. */
  at: number;
  lateBy: number;
  wallet: Signing;
  /** The answer to the n-th request of the press is lost on its way to the browser. */
  lostAnswer: number | null;
  /** The n-th request of the press breaks after so many steps (`Request1`). */
  stop: { request: number; steps: number; once: boolean } | null;
}
const GOOD: Luck = { send: "ok", at: 0, lateBy: 0, wallet: "signs", lostAnswer: null, stop: null };

/** An envelope a wallet was given, as an old page still has it. */
interface Held {
  campaignId: string;
  kind: "deploy" | "fund" | "release" | "close" | "return";
  opId: string;
  xdr: string;
  hash: string;
  by: string;
  /** The page got it back signed, so it can still send it. */
  signed: boolean;
}

interface Post {
  id: string;
  author: string;
  state: "live" | "gone" | "hidden" | "repost";
}

/** What was wrong, for the one who reads it. */
class Broken extends Error {}
const broken = (what: string): never => {
  throw new Broken(what);
};

interface World {
  conn: Db;
  net: Net;
  ledger: Ledger;
  posts: Map<string, Post>;
  postCount: number;
  held: Held[];
  /** Hashes a page said "Nothing was sent" of, with its words. */
  saidUnsent: Map<string, string>;
  ids: string[];
  /** Campaign → its escrow, as last read. */
  escrowOf: Map<string, string>;
  /** While several people act at once: how many transactions had landed before. */
  together: number | null;
  /** The last press of a money button. */
  last: { by: string; id: string; what: Kind; arg: PressArg } | null;
  log: string[];
}
let w: World;

const names = (text: string) => {
  let out = text;
  for (const [k, name] of NAMES) out = out.replaceAll(k, name);
  return out;
};
const note = (line: string) => void w.log.push(`${new Date().toISOString().slice(5, 19)} ${names(line)}`);
const say = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Handles one request of `pubkey`'s browser with the app's own route. */
async function route(url: string, init: RequestInit | undefined): Promise<Response> {
  const [, id, name] = /^\/api\/campaigns\/([^/]+)\/(escrow|payouts|remainder)$/.exec(url) ?? [];
  if (!id || !name) throw new Error(`unexpected request ${url}`);
  const handler = { escrow: escrowRoute, payouts: payoutsRoute, remainder: remainderRoute }[name as "escrow" | "payouts" | "remainder"];
  const req = new Request(`https://proofwork.test${url}`, { method: "POST", headers: { ...(init?.headers as Record<string, string>), origin: "https://proofwork.test" }, body: init?.body as string });
  return handler.POST(req, { params: Promise.resolve({ id }) });
}

/** The page a press is made on: whose it is, how its luck runs, and which request it is at. */
interface Page {
  pubkey: string;
  luck: Luck;
  asked: number;
}
const page = new AsyncLocalStorage<Page>();

async function browserFetch(url: unknown, init?: RequestInit): Promise<Response> {
  const u = String(url);
  if (/^https:\/\/[^/]+\/accounts\/G[A-Z2-7]{55}$/.test(u)) return Response.json(horizonAccount("1000.0000000"));
  const p = page.getStore();
  if (!p) throw new Error(`unexpected fetch: ${u}`);
  const nth = p.asked;
  p.asked += 1;
  const stop = p.luck.stop?.request === nth ? p.luck.stop : null;
  const answer = await request.run({ pubkey: p.pubkey, steps: stop?.steps ?? null, once: stop?.once ?? false }, () => route(u, init));
  const body = await answer.clone().text();
  if (stop && /"INTERNAL"/.test(body)) return stop.once ? answer : new Response("<html>FUNCTION_INVOCATION_TIMEOUT</html>", { status: 504 });
  if (answer.status === 500) broken(`the app answered 500 to ${u} ${String(init?.body)}`);
  if (p.luck.lostAnswer === nth) throw new TypeError("Load failed");
  return answer;
}

/** The wallet, asked to sign. */
function wallet(by: string, h: Pick<Held, "campaignId" | "kind" | "opId">, luck: Luck): (xdr: string) => Promise<string> {
  return async (xdr) => {
    const hash = txHashOf(xdr);
    w.held.push({ ...h, xdr, hash, by, signed: ["signs", "slow", "sends"].includes(luck.wallet) });
    if (w.held.length > 14) w.held.shift();
    w.net.tick(4 * SECOND);
    switch (luck.wallet) {
      case "declines":
        throw Object.assign(new Error("The user rejected this request."), { code: -4 });
      case "fails":
        throw new Error("The wallet is locked.");
      case "slow":
        w.net.tick(130 * SECOND);
        return xdr;
      case "sends":
        w.net.walletSends(hash);
        return xdr;
      case "sends-and-fails":
        w.net.walletSends(hash);
        throw new Error("The wallet gave no signature back.");
      case "leaves":
        throw new Left();
      default:
        return xdr;
    }
  };
}
/** The page was closed while the wallet asked: nobody reads what the press ended with. */
class Left extends Error {}

/** What a press came to, in the page's own words. */
interface End {
  kind: string;
  message: string;
}

/** Words that call something on an escrow somebody else's are said only where somebody else did something. */
function foreign(id: string, message: string): void {
  if (!/outside Proofwork|this app did not record|no record of the transaction/.test(message)) return;
  const here = w.net.landings.filter((l) => l.contractId === w.escrowOf.get(id));
  // An old page may still ask for the return of a campaign that paid out everything: nobody's transaction is meant then.
  if (/no record of the transaction/.test(message) && !here.some((l) => l.kind === "withdraw")) return;
  // Of two tabs one may sign and land while the other one asks: on Stellar that takes longer than a request.
  if (w.together !== null && w.net.landings.slice(w.together).some((l) => l.contractId === w.escrowOf.get(id))) return;
  if (!here.some((l) => !l.app)) broken(`of ${id}, where nobody but the app did anything: "${message}"`);
}

interface PressArg {
  picks?: Array<{ submissionId: string; place: number | null }>;
  ids?: string[];
}

async function press(by: string, id: string, what: Kind, luck: Luck, arg: PressArg = {}): Promise<End> {
  w.last = { by, id, what, arg };
  const prizes = () => JSON.stringify(w.net.escrows.get(w.escrowOf.get(id) ?? "")?.milestones);
  const before = prizes();
  /** Nothing of another press, or late, changes the escrow meanwhile. */
  const alone = w.together === null && w.net.waiting === 0 && !["lands-late", "accepted-late"].includes(luck.send);
  return page.run({ pubkey: by, luck, asked: 0 }, async () => {
    w.net.plan(luck.send, luck.at, luck.lateBy);
    let last = "";
    const sign = (kind: Held["kind"]) => (op: { opId: string }) => async (xdr: string) => {
      last = txHashOf(xdr);
      return wallet(by, { campaignId: id, kind, opId: op.opId }, luck)(xdr);
    };
    /** `walletStep` hands the wallet the envelope only; the walk's wallet remembers the step too. */
    const signing = (kind: Held["kind"]) => {
      let op = { opId: "" };
      return {
        seen: <T extends { opId: string }>(prepared: T | null): T | null => {
          if (prepared) op = prepared;
          return prepared;
        },
        sign: (xdr: string) => sign(kind)(op)(xdr),
      };
    };
    const ended = (end: { kind: string; message?: string }): End => {
      const message = "message" in end && end.message ? end.message : "";
      foreign(id, message);
      // The page shows these two with "Nothing was sent."; of an `unknown` one it says that it may have reached the chain.
      if (last && (end.kind === "cancelled" || end.kind === "not-sent")) w.saidUnsent.set(last, `${message}. Nothing was sent.`);
      else if (last && end.kind === "refused" && /nothing was changed/i.test(message)) w.saidUnsent.set(last, message);
      return { kind: end.kind, message };
    };
    try {
      switch (what) {
        case "deploy":
        case "fund": {
          const s = signing(what);
          return ended(
            await walletStep({
              prepare: async () => s.seen(await escrowCall<{ opId: string; unsignedXdr: string }>(id, { action: "prepare", kind: what })),
              sign: s.sign,
              submit: (op) => escrowCall(id, { action: "submit", kind: what, ...op }),
            }),
          );
        }
        case "close": {
          const s = signing("close");
          return ended(
            await walletStep({
              prepare: async () => s.seen((await payoutsCall<{ ops: Array<{ opId: string; unsignedXdr: string }> }>(id, { action: "prepare", kind: "close" })).ops[0] ?? null),
              sign: s.sign,
              submit: (op) => payoutsCall(id, { action: "submit", kind: "close", ...op }),
            }),
          );
        }
        case "release": {
          const s = signing("release");
          const res = await releaseSelected({
            submissionIds: arg.ids ?? [],
            prepare: async (submissionIds) => s.seen((await payoutsCall<{ ops: Array<{ opId: string; unsignedXdr: string }> }>(id, { action: "prepare", kind: "release", submissionIds })).ops[0] ?? null),
            sign: s.sign,
            submit: (op) => payoutsCall<{ milestoneIndex: number; txHash: string }>(id, { action: "submit", kind: "release", ...op }),
          });
          return res.stop ? ended(res.stop) : { kind: res.released.length > 0 ? "done" : "nothing", message: `${res.released.length} released` };
        }
        case "return": {
          const shown = await remainderCall<{ opId: string; unsignedXdr: string; amount: string; funder: string }>(id, { action: "prepare" });
          const s = signing("return");
          return ended(
            await returnRemainder(shown, {
              prepare: async () => s.seen(await remainderCall<typeof shown>(id, { action: "prepare" })) as typeof shown,
              sign: s.sign,
              submit: (op) => remainderCall<{ txHash: string }>(id, { action: "submit", ...op }),
            }),
          );
        }
        case "abandon":
          await escrowCall(id, { action: "abandon" });
          return { kind: "done", message: "" };
        case "approve": {
          const picks = arg.picks ?? [];
          const body = (chunk: typeof picks) => (chunk.some((p) => p.place !== null) ? { winners: chunk } : { submissionIds: chunk.map((p) => p.submissionId) });
          await approveInChunks({
            picks,
            idOf: (p) => p.submissionId,
            preflight: () => payoutsCall(id, { action: "approve", ...body(picks), dryRun: true }),
            send: (chunk) => payoutsCall<{ remaining: string[] }>(id, { action: "approve", ...body(chunk) }),
            finishedOf,
          });
          return { kind: "done", message: "" };
        }
      }
    } catch (e) {
      if (e instanceof Broken) throw e;
      if (e instanceof Left) return { kind: "left", message: "" };
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause : e;
      if (cause instanceof Broken) throw cause;
      if (!(cause instanceof MoneyCallError) && !/did not answer|finished none|expired|Load failed/.test(say(cause))) broken(`${what} ended with ${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`);
      foreign(id, say(cause));
      // An approval is three transactions, and what it says at the end is about the whole press.
      if (what === "approve" && alone && /nothing was changed/.test(say(cause)) && prizes() !== before) broken(`approving on ${id} changed its escrow, and the page said "${say(cause)}"`);
      return { kind: "refused", message: say(cause) };
    } finally {
      w.net.plan("ok");
    }
  });
}

/** Calls a service as its route does; whatever it refuses has to be a refusal of the app's own. */
async function ask(by: string, what: string, luck: Luck, fn: () => Promise<unknown>): Promise<End> {
  try {
    await request.run({ pubkey: by, steps: luck.stop?.steps ?? null, once: luck.stop?.once ?? false }, fn);
    return { kind: "done", message: "" };
  } catch (e) {
    const cause = e instanceof Error && e.cause instanceof Stopped ? e.cause : e;
    if (cause instanceof Stopped || luck.stop) return { kind: "stopped", message: "" };
    if (!isAppError(e)) return broken(`${what} threw ${e instanceof Error ? `${e.name}: ${e.message} ${String(e.cause ?? "")}` : String(e)}`);
    if (e.code === "INTERNAL") broken(`${what} threw INTERNAL: ${e.message}`);
    return { kind: "refused", message: e.message };
  }
}

/* ------------------------------------------------------------------ what the funder's page shows */

interface View {
  c: Campaign;
  counts: SubmissionCounts;
  stage: CampaignStage;
  step: NextStep;
  blockers: CloseBlocker[];
  rows: BoardRow[];
  escrowStage: "draft" | "deployed" | "funded" | "closed";
  sent: boolean;
  offerStep: boolean;
  canAbandon: boolean;
  closeShown: boolean;
  /** The page can be opened at all. */
  open: boolean;
  /** The resolver's list names it. */
  toReturn: boolean;
}

/** `src/app/(workspace)/campaigns/[slug]/page.tsx` and the resolver's list, as far as they decide what can be pressed. */
async function view(id: string): Promise<View> {
  const { conn, net } = w;
  const c = (await getCampaignById(id, conn)) ?? broken(`campaign ${id} is gone`);
  const now = new Date();
  const subs = await submissionsForFunder(id, conn);
  const blocked = await blockedAmong(subs.map((r) => r.submission.contributorPubkey), conn);
  const funderBlocked = (await blockState(c.funderPubkey, conn)) !== null;
  const recorded = (await submissionCountsFor([id], conn)).get(id) ?? NO_SUBMISSIONS;
  const closing = recorded.escrow.sent === "close";
  const over = c.closedAt !== null || closing;
  const unsettled = subs.flatMap((r) => r.payout ?? []).filter((p) => payoutState(p.status, true) === "unrecorded");
  const settled = over || !c.escrowContractId || unsettled.length === 0 ? null : await settledOutside(c.escrowContractId, unsettled, await listOps(id, conn)).catch(() => null);
  const rows = boardRows(subs, { createdAt: c.createdAt, now, shared: new Map(), xWallets: new Map(), blocked, funderBlocked, lapsed: new Set(), over: (p) => over || settled?.payouts.includes(p) === true });
  const counts = settled ? withUnrecorded(recorded, settled.payouts.map((p) => p.status), settled.balance) : recorded;
  const stage = campaignStage(c, counts, now);
  const step = nextStep(stage, c, counts, now);
  const escrowStage = c.closedAt ? "closed" : c.fundedAt ? "funded" : c.escrowContractId ? "deployed" : "draft";
  const sent = escrowStage === "draft" ? await deploySubmitted(id, conn) : escrowStage === "deployed" && (await fundSubmitted(id, conn));
  let stray = false;
  if (escrowStage === "deployed" && c.escrowContractId) {
    try {
      stray = stroops((await net.readOnChain(c.escrowContractId)).balance) >= 100_000n;
    } catch {
      stray = false;
    }
  }
  const canGiveUp = escrowStage === "deployed" && !(sent && (await fundMayLand(id, conn)));
  const roles = new Set((await conn.select().from(roleGrants)).filter((r) => r.pubkey === c.funderPubkey).map((r) => r.role));
  const toReturn = (await awaitingReturn({ pubkey: c.disputeResolverPubkey }, conn)).some((r) => r.id === id);
  // Another request wrote to the campaign while this was read: the page and the list would be of two moments.
  if (!isDeepStrictEqual(await getCampaignById(id, conn), c)) return view(id);
  return {
    c, counts, stage, step, rows, escrowStage, sent,
    blockers: closeBlockers(stage, c, counts, now),
    offerStep: ((step.kind !== "expired" && !counts.paused) || sent) && !closing,
    canAbandon: canGiveUp && !stray && !closing,
    closeShown: ["open", "reviewing_and_paying", "ready_to_close"].includes(stage) || (canGiveUp && stray) || closing,
    open: (await openableCampaigns([c], { pubkey: c.funderPubkey, roles }, conn)).length > 0,
    toReturn,
  };
}

/** The approval the page would send: started payouts at their own place, passes at the places still free. `skip` has the posts and the places (`#1`) the app refused before. */
function picksOf(v: View, skip: ReadonlySet<string> = new Set()): Array<{ submissionId: string; place: number | null }> {
  const can = v.rows.filter((r) => approvable(r) && !skip.has(r.shortId));
  if (v.c.prizes === null) {
    // Paid per post: as many as the budget has rewards for, the ones already started first.
    const all = [...can].sort((a, b) => Number(b.payoutStatus !== null) - Number(a.payoutStatus !== null));
    const gone = v.rows.filter((r) => r.payoutStatus !== null).length;
    const left = Number(stroops(v.c.budget) / stroops(v.c.rewardAmount)) - gone;
    return [...all.filter((r) => r.payoutStatus !== null), ...all.filter((r) => r.payoutStatus === null).slice(0, Math.max(0, left))].map((r) => ({ submissionId: r.submissionId, place: null }));
  }
  const held = new Set(v.rows.flatMap((r) => (r.payoutStatus !== null && r.place !== null ? [r.place] : [])));
  const free = v.c.prizes.map((_, i) => i + 1).filter((p) => !held.has(p) && !skip.has(`#${p}`));
  return can.flatMap((r) => {
    const place = r.place ?? free.shift();
    return place === undefined ? [] : [{ submissionId: r.submissionId, place }];
  });
}
const releasable = (v: View) => (v.escrowStage === "closed" ? [] : v.rows.filter((r) => r.payoutStatus === "approved").map((r) => r.submissionId));

/** One thing that can be done next, by whoever's turn it is. */
type Move =
  | { do: Exclude<Kind, "approve" | "release"> }
  | { do: "approve"; picks: Array<{ submissionId: string; place: number | null }> }
  | { do: "release"; ids: string[] }
  | { do: "review"; submissionId: string }
  | { do: "wait"; ms: number };

/** What the pages offer, the next step first. Empty: the campaign has ended. */
function offered(v: View, skip: ReadonlySet<string> = new Set()): Move[] {
  const out: Move[] = [];
  const untilDeadline = v.c.deadlineAt.getTime() - Date.now();
  if (v.stage === "settled" || v.stage === "abandoned") return [];
  if (v.stage === "closed_awaiting_return") return v.toReturn ? [{ do: "return" }] : broken(`${v.c.id} waits for its return and is not on the resolver's list`);
  if (!v.open) return broken(`${v.c.id} is ${v.stage} and its funder cannot open it`);
  if (v.escrowStage === "draft" || v.escrowStage === "deployed") {
    if (v.offerStep) out.push({ do: v.escrowStage === "draft" ? "deploy" : "fund" });
    if (v.canAbandon) out.push({ do: "abandon" });
    if (v.closeShown && v.blockers.length === 0) out.push({ do: "close" });
    if (v.escrowStage === "deployed" && !v.canAbandon && !v.closeShown) out.push({ do: "wait", ms: 4 * MINUTE });
    return out;
  }
  if (v.step.kind === "release") out.push({ do: "release", ids: releasable(v) });
  if (v.step.kind === "approve") {
    const picks = picksOf(v, skip);
    const started = picks.filter((p) => v.rows.some((r) => r.submissionId === p.submissionId && r.payoutStatus !== null));
    out.push({ do: "approve", picks });
    // Where a new prize is refused, the ones that were started can be finished on their own.
    if (started.length > 0 && started.length < picks.length) out.push({ do: "approve", picks: started });
  }
  // The reviewers have a queue of their own, whatever the funder's next step is.
  const waiting = v.rows.find((r) => r.status === "pending" || r.status === "appealed");
  if (waiting) out.push({ do: "review", submissionId: waiting.submissionId });
  if (v.closeShown && v.blockers.length === 0) out.push({ do: "close" });
  if (untilDeadline > 0) out.push({ do: "wait", ms: untilDeadline + SECOND });
  if (v.blockers.some((b) => b.kind === "lease")) out.push({ do: "wait", ms: 10 * MINUTE });
  return out;
}

async function make(m: Move, id: string, luck: Luck, n = 0): Promise<End> {
  switch (m.do) {
    case "wait":
      w.net.tick(m.ms);
      return { kind: "done", message: "" };
    case "review": {
      // At the end of a walk the one who is never blocked does it.
      const by = luck === GOOD ? REVIEWERS[2]! : oneOf(REVIEWERS, n);
      const end = await review(by, m.submissionId, n % 7 !== 0, luck);
      // A post nobody can see can still be turned down.
      return end.kind === "refused" && /^(Post |This is a repost)/.test(end.message) ? review(by, m.submissionId, false, luck) : end;
    }
    case "return":
      return press(RESOLVER, id, "return", luck);
    case "approve":
      return m.picks.length === 0 ? { kind: "nothing", message: "" } : press(FUNDER, id, "approve", luck, { picks: m.picks });
    case "release":
      return press(FUNDER, id, "release", luck, { ids: m.ids });
    default:
      return press(FUNDER, id, m.do, luck);
  }
}

const PASS = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const authorOf = async (postId: string): Promise<PostAuthor> => {
  const p = w.posts.get(postId);
  if (!p || p.state === "gone") return { found: false, hidden: false };
  if (p.state === "hidden") return { found: false, hidden: true };
  return { found: true, authorId: `x${p.author}`, latestId: null, ...(p.state === "repost" ? { repost: true as const } : {}) };
};

function review(by: string, submissionId: string, pass: boolean, luck: Luck): Promise<End> {
  return ask(by, "decide", luck, () =>
    decide(
      {
        submissionId,
        signals: pass ? PASS : { ...PASS, follows_brief: false, content_original: false, not_spam: false },
        reasonCode: pass ? "R00_PASS" : "R06_SPAM",
        note: "looked at it",
        secondsTotal: 30,
        secondsPerSignal: {},
        sharedFundingCount: null,
      },
      { pubkey: by },
      w.ledger,
      w.conn,
      {},
      authorOf,
    ),
  );
}

function submit(by: string, slug: string, luck: Luck): Promise<End> {
  w.postCount += 1;
  const id = String(1_000 + w.postCount);
  w.posts.set(id, { id, author: by, state: "live" });
  return ask(by, "submit", luck, () =>
    createSubmission({ campaignSlug: slug, workUrl: `https://x.com/someone/status/${id}` }, { pubkey: by }, w.conn, (k, a) => w.net.canReceive(k, a), async () => null, authorOf, async (k) => ({ xUserId: `x${k}` })),
  );
}

/* ------------------------------------------------------------------ what must always hold */

interface Rows {
  campaigns: Campaign[];
  submissions: Array<typeof submissions.$inferSelect>;
  payouts: Array<typeof payouts.$inferSelect>;
  ops: EscrowOp[];
  /** Latest decision per submission. */
  passed: Map<string, boolean>;
}
async function rowsNow(): Promise<Rows> {
  const { conn } = w;
  const decided = await conn.query.decisions.findMany({ orderBy: (d, { asc }) => [asc(d.decidedAt)] });
  return {
    campaigns: await conn.select().from(campaigns),
    submissions: await conn.select().from(submissions),
    payouts: await conn.select().from(payouts),
    ops: await conn.select().from(escrowOps),
    passed: new Map(decided.map((d) => [d.submissionId, d.outcome === "PASS"])),
  };
}

const DUST = 100_000n;
/** Longer than any node of the walk is behind (`nodes`). */
const BEHIND = 15 * MINUTE;
const short = (h: string) => h.slice(0, 8);
const landing = (hash: string | null | undefined): Landing | undefined => w.net.landings.find((l) => l.hash === hash);

/** Looks at the chain's own books and at what the database says of them. */
async function check(): Promise<void> {
  const { net } = w;
  const r = await rowsNow();
  for (const l of net.landings) {
    const words = w.saidUnsent.get(l.hash);
    if (words && !l.bySelf) broken(`${l.kind} ${short(l.hash)} landed although the page said "${words}"`);
  }
  for (const c of r.campaigns) {
    const id = c.escrowContractId;
    const subs = r.submissions.filter((s) => s.campaignId === c.id);
    const ops = r.ops.filter((o) => o.campaignId === c.id);
    if (!id) continue;
    w.escrowOf.set(c.id, id);
    const chain = net.escrows.get(id) ?? broken(`${c.id} names the escrow ${id}, which is not on chain`);
    const here = net.landings.filter((l) => l.contractId === id);
    const funds = here.filter((l) => l.kind === "fund" && l.app);
    if (funds.length > 1) broken(`the budget of ${c.id} went in ${funds.length} times: ${funds.map((l) => short(l.hash)).join(", ")}`);
    // Prizes: one line per post, one per place, for whoever passed, at the place's prize.
    const lines = chain.milestones.slice(1).map((m) => {
      const [shortId, second] = m.description.split(" ");
      const place = /^#(\d+)$/.exec(second ?? "")?.[1];
      return { m, s: subs.find((s) => s.shortId === shortId) ?? broken(`milestone ${m.index} of ${c.id} pays nobody's post: ${m.description}`), place: place ? Number(place) : null };
    });
    for (const [i, { m, s, place }] of lines.entries()) {
      const twin = lines.slice(i + 1).find((o) => o.s.id === s.id || (place !== null && o.place === place));
      if (twin) broken(`${c.id}: milestones ${m.index} and ${twin.m.index} are for the same ${twin.s.id === s.id ? "post" : "place"}`);
      const prize = c.prizes ? c.prizes[(place ?? 0) - 1] : c.rewardAmount;
      if (prize === undefined || stroops(m.amount) !== stroops(prize)) broken(`${c.id}: milestone ${m.index} pays ${m.amount}, its place is worth ${String(prize)}`);
      if (m.receiver !== s.contributorPubkey) broken(`${c.id}: milestone ${m.index} pays another wallet than the post's`);
      if ((m.approved || m.released) && r.passed.get(s.id) !== true) broken(`${c.id}: ${s.shortId} got a prize without a pass`);
    }
    // What the records claim.
    for (const p of r.payouts.filter((x) => subs.some((s) => s.id === x.submissionId))) {
      const s = subs.find((x) => x.id === p.submissionId);
      const line = lines.find((l) => l.s.id === p.submissionId);
      if (!line || !s) {
        broken(`${c.id}: payout ${p.id} (${p.status}) has no milestone on the escrow`);
        continue;
      }
      if (line.m.index !== p.milestoneIndex) broken(`${c.id}: payout of ${s.shortId} names milestone ${String(p.milestoneIndex)}, it is ${line.m.index}`);
      if (p.place !== line.place) broken(`${c.id}: payout of ${s.shortId} says place ${String(p.place)}, the escrow says ${String(line.place)}`);
      if (p.status === "approved" && !line.m.approved && !line.m.resolved) broken(`${c.id}: ${s.shortId} is recorded as approved and is not`);
      if (p.status === "released") {
        const l = landing(p.releaseTxHash);
        if (!l || l.index !== line.m.index || !["release", "resolve"].includes(l.kind)) broken(`${c.id}: ${s.shortId} is recorded as paid with ${String(p.releaseTxHash)}, which did not pay it`);
        const got = (l?.to ?? []).filter((t) => t.address === s.contributorPubkey).reduce((sum, t) => plus(sum, t.amount), "0");
        if (stroops(got) !== stroops(p.amount)) broken(`${c.id}: ${s.shortId} is recorded as paid ${p.amount} and got ${got}`);
        if (s.status !== "paid") broken(`${c.id}: ${s.shortId} is paid and its post reads ${s.status}`);
      }
      if (p.status === "failed" && !line.m.resolved) broken(`${c.id}: ${s.shortId} is recorded as settled without the winner and is not settled`);
    }
    if (c.fundedAt && funds.length === 0) broken(`${c.id} is recorded as funded and no fund landed`);
    const closed = chain.milestones[0]?.disputed || chain.milestones[0]?.resolved;
    if (c.closedAt && c.fundedAt && !closed) broken(`${c.id} is recorded as closed and is open on the escrow`);
    // Somebody else's money may arrive after the end, or so shortly before it that the node which was read did not have it yet.
    const strays = here.some((l) => l.kind === "gift" && l.at >= (c.closedAt?.getTime() ?? Infinity) - BEHIND);
    if (c.closedAt && !c.fundedAt && !closed && stroops(chain.balance) >= DUST && !strays) broken(`${c.id} was given up with ${chain.balance} in its escrow`);
    if (c.remainderTxHash) {
      const l = landing(c.remainderTxHash);
      if (!l || l.kind !== "withdraw") broken(`${c.id} is recorded as returned with ${c.remainderTxHash}, which returned nothing`);
    }
    for (const o of ops) if (o.status === "confirmed" && o.txHash && !landing(o.txHash)) broken(`${c.id}: ${o.kind} is recorded as done with ${o.txHash}, which did not land`);
  }
}

/** What the records do not know yet of the app's own transactions on the escrow, each with the button that finds it. */
async function behind(id: string): Promise<Array<{ what: string; move: Move }>> {
  const { net } = w;
  const r = await rowsNow();
  const c = r.campaigns.find((x) => x.id === id);
  const out: Array<{ what: string; move: Move }> = [];
  if (!c) return out;
  if (!c.escrowContractId) return out;
  const here = net.landings.filter((l) => l.contractId === c.escrowContractId && l.app);
  const fund = here.find((l) => l.kind === "fund");
  // Once it is closed the close has the money, and the return gives it back.
  if (!c.fundedAt && !c.closedAt && fund && !net.landings.some((l) => l.contractId === c.escrowContractId && l.kind === "withdraw")) out.push({ what: "the fund", move: { do: "fund" } });
  for (const l of here.filter((x) => x.kind === "release")) {
    const p = r.payouts.find((x) => x.milestoneIndex === l.index && r.submissions.some((s) => s.id === x.submissionId && s.campaignId === id));
    if (p && p.status !== "released") out.push({ what: `the release of milestone ${String(l.index)}`, move: { do: "release", ids: [p.submissionId] } });
  }
  // A prize that is still to be released comes first.
  const owed = r.payouts.some((p) => ["milestone_added", "delivered", "approved"].includes(p.status) && r.submissions.some((s) => s.id === p.submissionId && s.campaignId === id));
  const close = here.find((l) => l.kind === "dispute" && l.index === 0);
  if (!c.closedAt && !owed && close) out.push({ what: "the close", move: { do: "close" } });
  const back = here.find((l) => l.kind === "withdraw");
  if (!c.remainderTxHash && back) out.push({ what: "the return", move: { do: "return" } });
  return out;
}

/** The records and the chain of one campaign, in a line: whether a press moved anything. */
async function print(id: string): Promise<string> {
  const r = await rowsNow();
  const c = r.campaigns.find((x) => x.id === id);
  const subs = r.submissions.filter((s) => s.campaignId === id);
  return JSON.stringify({
    c: [c?.escrowContractId, c?.fundedAt, c?.closedAt, c?.remainderTxHash],
    s: subs.map((s) => [s.shortId, s.status, r.passed.get(s.id), s.withdrawnAt !== null]),
    p: r.payouts.filter((p) => subs.some((s) => s.id === p.submissionId)).map((p) => [p.submissionId, p.status, p.releaseTxHash]),
    e: c?.escrowContractId ? w.net.escrows.get(c.escrowContractId) : null,
  });
}

/** Everything answers again, an hour later: no reply is out any more and no envelope lives. */
function calm(): void {
  w.net.horizon = 0;
  w.net.rpc = 0;
  w.net.rpcEvery = 1;
  w.net.receiverRead = "normal";
  w.net.cannotReceive.clear();
  w.ledger.next = "ok";
  w.net.tick(HOUR);
}

/** One press of the right button per thing the records miss, and they no longer miss it. */
async function level(id: string): Promise<void> {
  for (const { what, move } of await behind(id)) {
    const said = await make(move, id, GOOD);
    note(`level ${id}: pressed ${move.do} for ${what} → ${said.kind} ${said.message}`);
    if ((await behind(id)).some((b) => b.what === what)) broken(`${id}: ${what} is on the escrow, and pressing ${move.do} does not record it: ${said.kind} ${said.message}`);
  }
}

/** The dispute resolver settles what is in dispute, and the operator records what was done outside the app. */
async function settleOutside(id: string): Promise<void> {
  const { net, conn } = w;
  const c = await getCampaignById(id, conn);
  if (!c?.escrowContractId) return;
  const contractId = c.escrowContractId;
  for (const m of net.escrows.get(contractId)?.milestones.slice(1) ?? []) {
    if (!m.disputed) continue;
    const u = await net.elsewhere(() => net.buildResolve(contractId, RESOLVER, m.index, [{ address: m.receiver, amount: m.amount }]));
    net.walletSends(txHashOf(u.unsignedXdr));
  }
  net.tick(MINUTE);
  await record(id);
}

/** The operator runs the script for every settlement and return that somebody made with another client. */
async function record(id: string): Promise<void> {
  const { net, conn } = w;
  const c = await getCampaignById(id, conn);
  if (!c?.escrowContractId) return;
  const contractId = c.escrowContractId;
  for (const l of net.landings.filter((x) => x.contractId === contractId && !x.app && ["release", "resolve", "withdraw"].includes(x.kind))) {
    try {
      await recordOutside({ contractId, txHash: l.hash, say: () => undefined }, net, conn);
    } catch (e) {
      note(`record ${l.kind} ${short(l.hash)} → ${say(e)}`);
    }
  }
}

/** Presses what the pages offer until the campaign has ended. */
async function finish(id: string): Promise<void> {
  const skip = new Set<string>();
  let still = 0;
  for (let i = 0; i < 80; i++) {
    const v = await view(id);
    const moves = offered(v, skip);
    if (moves.length === 0) {
      // A draft past its deadline of which nothing is on chain has nothing left to end.
      if (v.stage === "draft") return;
      // What was done outside the app is written down by then, and that opens nothing again.
      await record(id);
      const last = await view(id);
      if (offered(last, skip).length > 0) broken(`${id} had ended, and waits for something again once the operator recorded what was done outside`);
      return ended(last);
    }
    let moved = false;
    const said: string[] = [];
    for (const m of moves) {
      const before = await print(id);
      const end = await make(m, id, GOOD, i + 1);
      said.push(`${m.do}: ${end.kind} ${end.message}`);
      note(`finish ${id} [${v.stage}]: ${m.do} → ${end.kind} ${end.message}`);
      // A pass that cannot be given a prize now is left out, and so is a place that is taken on the escrow, as a funder would.
      const given = /^place (\d+) is already given/.exec(end.message)?.[1];
      const named = m.do !== "approve" ? undefined : given ? `#${given}` : /^(\S+?): /.exec(end.message)?.[1];
      if (named) skip.add(named);
      if (m.do === "wait" || named || (await print(id)) !== before) {
        moved = true;
        break;
      }
    }
    await check();
    if (moved) {
      still = 0;
      continue;
    }
    still += 1;
    if (still === 2) await settleOutside(id);
    w.net.tick(5 * MINUTE);
    if (still >= 4) broken(`${id} is stuck at ${v.stage}: ${said.join(" | ")}`);
  }
  broken(`${id} did not end in 80 presses`);
}

/** A campaign that has ended: nothing is left behind, and its figures are the chain's. */
async function ended(v: View): Promise<void> {
  const { c, counts } = v;
  const { net } = w;
  if (!c.escrowContractId) return;
  const chain = net.escrows.get(c.escrowContractId) ?? broken(`${c.id} has ended and its escrow is not on chain`);
  const here = net.landings.filter((l) => l.contractId === c.escrowContractId);
  const gifts = here.filter((l) => l.kind === "gift");
  const byTheClose = gifts.some((l) => c.closedAt !== null && l.at >= c.closedAt.getTime() - BEHIND);
  // Where the escrow could not be read right after the close, the budget is what counts (money-left.test.ts): a gift stays unseen.
  const unread = counts.escrow.held === null && gifts.length > 0;
  if (stroops(chain.balance) >= DUST && !byTheClose && !unread) broken(`${c.id} is ${v.stage} with ${chain.balance} left in its escrow`);
  const sum = (ls: string[]) => ls.reduce((a, b) => plus(a, b), "0");
  const settlements = here.filter((l) => l.kind === "release" || l.kind === "resolve");
  const contributors = new Map(chain.milestones.slice(1).map((m) => [m.index, m.receiver]));
  const paid = sum(settlements.flatMap((l) => (l.to ?? []).filter((t) => t.address === contributors.get(l.index ?? -1)).map((t) => t.amount)));
  const elsewhere = sum(settlements.flatMap((l) => (l.to ?? []).filter((t) => t.address !== contributors.get(l.index ?? -1)).map((t) => t.amount)));
  const back = sum(here.filter((l) => l.kind === "withdraw").flatMap((l) => (l.to ?? []).map((t) => t.amount)));
  const into = sum(here.filter((l) => l.kind === "fund" || l.kind === "gift").map((l) => l.amount ?? "0"));
  if (stroops(into) !== stroops(paid) + stroops(elsewhere) + stroops(back) + stroops(chain.balance)) broken(`${c.id}: in ${into}, paid ${paid}, elsewhere ${elsewhere}, back ${back}, left ${chain.balance}`);
  if (v.stage === "abandoned") return;
  if (stroops(counts.paidAmount) !== stroops(paid)) broken(`${c.id}: the page says ${counts.paidAmount} was paid, it was ${paid}`);
  if (stroops(counts.escrow.elsewhere) !== stroops(elsewhere)) broken(`${c.id}: the page says ${counts.escrow.elsewhere} went elsewhere, it was ${elsewhere}`);
  const known = counts.escrow.held !== null || (c.fundedAt !== null && !unread);
  if (!byTheClose && known && c.remainderTxHash && stroops(leftOver(c, counts)) !== stroops(back)) broken(`${c.id}: the page says ${leftOver(c, counts)} came back, it was ${back}`);
}

/* ------------------------------------------------------------------ the steps */

const PRIZES: string[][] = [["10"], ["6", "4"], ["5", "3", "2"], ["3.3333333", "3.3333333", "3.3333333"], ["0.41", "0.2"], ["20", "10", "5", "5"]];

/** The luck of a press, from two numbers. */
function luckOf(a: number, b: number): Luck {
  return {
    send: weighted<Send>([[62, "ok"], [6, "landed-then-throw"], [5, "throw"], [5, "refused"], [5, "accept-without-effect"], [9, "lands-late"], [8, "accepted-late"]], a),
    at: weighted([[70, 0], [15, 1], [10, 2], [5, 4]], a >>> 8),
    lateBy: oneOf([4, 15, 40, 90, 110], a >>> 16) * SECOND,
    wallet: weighted<Signing>([[70, "signs"], [6, "declines"], [4, "fails"], [4, "slow"], [5, "sends"], [6, "sends-and-fails"], [5, "leaves"]], b),
    lostAnswer: weighted([[88, null], [6, 0], [6, 1]], b >>> 8),
    stop: weighted([[88, null], [4, 0], [6, 1], [2, 2]], b >>> 14) === null ? null : { request: (b >>> 14) % 3, steps: (b >>> 20) % 48, once: b >>> 31 === 1 },
  };
}

const BUTTONS = ["deploy", "fund", "close", "close", "abandon", "return"] as const;
type PairStep = (typeof BUTTONS)[number] | "submit" | "appeal" | "decide" | "approve" | "release" | "sweep" | "block";
const PAIRS: Record<"draft" | "deployed" | "funded" | "closed", ReadonlyArray<readonly [PairStep, PairStep]>> = {
  draft: [["deploy", "deploy"]],
  deployed: [["fund", "fund"], ["fund", "abandon"], ["abandon", "fund"], ["fund", "close"], ["abandon", "abandon"]],
  funded: [
    ["submit", "close"], ["appeal", "close"], ["decide", "close"], ["close", "close"], ["approve", "approve"], ["approve", "approve"], ["approve", "close"],
    ["approve", "release"], ["release", "release"], ["release", "close"], ["decide", "approve"], ["decide", "decide"], ["sweep", "approve"], ["block", "approve"],
  ],
  closed: [["return", "return"]],
};

const pick = (n: number): string | undefined => (w.ids.length === 0 ? undefined : oneOf(w.ids, n));

const ACTIONS = {
  /** What the page offers next, by the right person. */
  async next(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    if (!id) return ACTIONS.create(n);
    const v = await view(id);
    const moves = offered(v);
    // While a campaign takes posts, most of what happens is posts and their reviews; it is closed or runs out now and then.
    const quiet = v.stage === "open" && n[3]! % 8 > 1;
    const m = quiet ? moves.find((x) => x.do === "review") : n[3]! % 8 === 1 ? (moves.find((x) => x.do === "wait") ?? moves[0]) : moves[0];
    if (!m) return moves.length === 0 ? `${id} has ended` : ACTIONS.submit(n);
    if (m.do === "wait") {
      w.net.tick(m.ms);
      return `${id} waits ${Math.round(m.ms / 60_000)} minutes`;
    }
    const end = await make(m, id, luckOf(n[1]!, n[2]!), n[3]!);
    return `${id} ${m.do} → ${end.kind} ${end.message}`;
  },
  async create(n: number[]): Promise<string> {
    if (w.ids.length >= 3) return "enough campaigns";
    const prizes = oneOf(PRIZES, n[1]!);
    const sum = prizes.reduce((a, b) => plus(a, b), "0");
    const budget = oneOf([sum, sum, plus(sum, "1.5"), plus(sum, prizes.at(-1)!)], n[2]!);
    const deadlineAt = new Date(Date.now() + oneOf([2 * HOUR, 5 * HOUR, DAY, 3 * DAY], n[3]!));
    const legacy = n[0]! % 5 === 0;
    let id = "";
    const end = await ask(FUNDER, "create", GOOD, async () => {
      if (legacy) {
        const nth = (world.ids += 1);
        id = `cmp_old${nth}`;
        const reward = prizes[0]!;
        await w.conn.insert(campaigns).values({ id, slug: `old-${nth}`, title: "Paid per post", brief: "A brief long enough to pass validation.", rewardAmount: reward, budget: amountOf(stroops(reward) * BigInt(1 + (n[2]! % 3))), deadlineAt, funderPubkey: FUNDER, disputeResolverPubkey: RESOLVER });
        return;
      }
      const row = await createCampaign(
        { title: "A contest", brief: "A brief long enough to pass validation.", prizes, budget, deadlineAt, disputeResolverPubkey: RESOLVER, founderSealedReview: false },
        { pubkey: FUNDER, platformAdmin: world.keys.admin, platformOps: world.keys.ops },
        { maxOpenCampaigns: 10, maxOpenBudget: "1000" },
        w.conn,
      );
      id = row.id;
    });
    if (end.kind === "done") w.ids.push(id);
    return `create ${id} ${legacy ? "per post" : prizes.join("+")} of ${budget} → ${end.kind} ${end.message}`;
  },
  /** A campaign that is on its way already: how far it is, with how many posts, is chance. */
  async start(n: number[]): Promise<string> {
    const said = [await ACTIONS.create(n)];
    const id = said[0]!.endsWith("done ") ? w.ids.at(-1) : undefined;
    const c = id ? await getCampaignById(id, w.conn) : null;
    if (!id || !c) return said[0]!;
    const wild = numbers(n[4]!);
    const far = weighted([[1, 0], [2, 1], [3, 2], [4, 3], [5, 4], [9, 5], [6, 6]], wild());
    const go = async (what: string, end: Promise<End>) => said.push(`${what} ${(await end).kind}`);
    if (far >= 1) await go("deploy", press(FUNDER, id, "deploy", GOOD));
    if (far >= 2) await go("fund", press(FUNDER, id, "fund", GOOD));
    if (far >= 3) for (const by of PEOPLE.slice(0, 1 + (wild() % 5))) await go("post", submit(by, c.slug, GOOD));
    if (far >= 4) for (const s of (await w.conn.select().from(submissions)).filter((x) => x.campaignId === id)) await go("review", review(REVIEWERS[2]!, s.id, wild() % 5 !== 0, GOOD));
    if (far >= 5) w.net.tick(Math.max(0, c.deadlineAt.getTime() + SECOND - Date.now()));
    if (far >= 6) {
      const picks = picksOf(await view(id));
      if (picks.length > 0) await go("approve", press(FUNDER, id, "approve", GOOD, { picks }));
    }
    return said.join(", ");
  },
  async submit(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    const c = id ? await getCampaignById(id, w.conn) : null;
    if (!c) return "no campaign";
    const by = oneOf(PEOPLE, n[1]!);
    const end = await submit(by, c.slug, GOOD);
    return `${by} submits to ${c.id} → ${end.kind} ${end.message}`;
  },
  async decide(n: number[]): Promise<string> {
    const open = (await w.conn.select().from(submissions)).filter((s) => ["pending", "appealed"].includes(s.status) || n[4]! % 9 === 0);
    if (open.length === 0) return "nothing to decide";
    const s = oneOf(open, n[0]!);
    const by = oneOf(REVIEWERS, n[1]!);
    w.ledger.next = weighted([[70, "ok"], [8, "lost"], [8, "landed-lost"], [8, "late"], [6, "rejected"]], n[2]!);
    const luck = { ...GOOD, stop: n[4]! % 12 === 0 ? { request: 0, steps: (n[4]! >>> 8) % 25, once: n[4]! >>> 31 === 1 } : null };
    const pass = n[3]! % 10 < 7;
    const end = await review(by, s.id, pass, luck);
    w.ledger.next = "ok";
    return `${by} decides ${s.shortId} ${pass ? "PASS" : "FAIL"} → ${end.kind} ${end.message}`;
  },
  async appeal(n: number[]): Promise<string> {
    const all = (await w.conn.select().from(submissions)).filter((s) => s.status === "rejected" || n[4]! % 9 === 0);
    if (all.length === 0) return "nothing to appeal";
    const s = oneOf(all, n[0]!);
    const end = await ask(s.contributorPubkey, "appeal", GOOD, () => requestAppeal(s.id, { pubkey: s.contributorPubkey }, w.conn));
    return `${s.shortId} asks for a re-review → ${end.kind} ${end.message}`;
  },
  /** Any posts at any places, whatever the page would offer. */
  async approve(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    if (!id) return "no campaign";
    const v = await view(id);
    if (v.rows.length === 0) return "no posts";
    const wild = numbers(n[3]!);
    const places = v.c.prizes?.length ?? 0;
    const place = (over = 0) => (v.c.prizes === null ? null : 1 + (wild() % (places + over)));
    const how = weighted([[4, "page"], [3, "old page"], [2, "wild"], [3, "one"]] as const, n[4]!);
    const given = v.rows.flatMap((r) => (r.payoutStatus !== null && r.place !== null ? [r.place] : []));
    const picks =
      how === "page"
        ? picksOf(v).filter(() => wild() % 3 !== 0)
        : how === "old page"
          ? // It does not know the places given since.
            v.rows.filter((r) => approvable(r) && r.payoutStatus === null).slice(0, 1 + (wild() % 2)).map((r) => ({ submissionId: r.submissionId, place: given.length > 0 && wild() % 2 === 0 ? oneOf(given, wild()) : place() }))
          : how === "one"
            ? // Whoever it is: turned down, not looked at yet, or a winner already.
              [{ submissionId: oneOf(v.rows, wild()).submissionId, place: place() }]
            : v.rows.filter(() => wild() % 2 === 0).map((r) => ({ submissionId: r.submissionId, place: place(1) }));
    if (picks.length === 0) return "nobody picked";
    const end = await press(FUNDER, id, "approve", luckOf(n[1]!, n[2]!), { picks });
    return `${id} approve ${picks.map((p) => `${v.rows.find((r) => r.submissionId === p.submissionId)?.shortId}#${String(p.place)}`).join(" ")} → ${end.kind} ${end.message}`;
  },
  async release(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    if (!id) return "no campaign";
    const v = await view(id);
    const wild = numbers(n[3]!);
    const ids = v.rows.filter((r) => (r.payoutStatus === "approved" || wild() % 6 === 0) && wild() % 3 !== 0).map((r) => r.submissionId);
    if (ids.length === 0) return "nothing to release";
    const end = await press(FUNDER, id, "release", luckOf(n[1]!, n[2]!), { ids });
    return `${id} release ${ids.length} → ${end.kind} ${end.message}`;
  },
  /** The same press once more, right away or a little later. */
  async again(n: number[]): Promise<string> {
    if (!w.last) return "nothing was pressed";
    const { by, id, what, arg } = w.last;
    w.net.tick(oneOf([1, 1, 8, 25, 70], n[0]!) * SECOND);
    const end = await press(by, id, what, luckOf(n[1]!, n[2]!), arg);
    return `${id} ${what} once more → ${end.kind} ${end.message}`;
  },
  /** Any money button, whatever the page shows: an old page still has it. */
  async button(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    if (!id) return "no campaign";
    const what = oneOf(BUTTONS, n[3]!);
    if (what === "close") {
      const c = await getCampaignById(id, w.conn);
      // The page of an unfunded campaign has that button only while the escrow holds something.
      const holds = c?.escrowContractId ? stroops(w.net.escrows.get(c.escrowContractId)?.balance ?? "0") : 0n;
      if (!c?.fundedAt && holds < DUST) return `${id} has no close button`;
    }
    const end = await press(what === "return" ? RESOLVER : FUNDER, id, what, luckOf(n[1]!, n[2]!));
    return `${id} ${what} from an old page → ${end.kind} ${end.message}`;
  },
  /** The wrong person tries: nothing changes. */
  async wrong(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    if (!id) return "no campaign";
    const by = oneOf([STRANGER, PEOPLE[0]!, REVIEWERS[0]!, RESOLVER, OPERATOR], n[1]!);
    const v = await view(id);
    const what = oneOf(["deploy", "fund", "close", "abandon", "return", "release", "approve"] as const, n[2]!);
    const who = what === "return" && by === RESOLVER ? FUNDER : by;
    const before = await print(id);
    const end = await press(who, id, what, GOOD, { ids: v.rows.map((r) => r.submissionId).slice(0, 5).concat(v.rows.length === 0 ? ["sub_none"] : []), picks: picksOf(v).concat(v.rows.length === 0 ? [{ submissionId: "sub_none", place: 1 }] : []) });
    if ((await print(id)) !== before) broken(`${who} pressed ${what} on ${id} and something changed`);
    if (end.kind === "done" && !(what === "approve" && picksOf(v).length === 0)) broken(`${who} pressed ${what} on ${id} and it was taken`);
    return `${who} ${what} ${id} → ${end.kind} ${end.message}`;
  },
  /** An envelope a wallet was given a while ago: the wallet sends it now, or the page it came from does. */
  async old(n: number[]): Promise<string> {
    if (w.held.length === 0) return "no envelope";
    const h = oneOf(w.held, n[0]!);
    if (n[1]! % 2 === 0 || !h.signed) return `${h.by}'s wallet sends its ${h.kind} ${short(h.hash)} by itself → ${w.net.walletSends(h.hash) ? "lands" : "refused"}`;
    const luck = luckOf(n[2]!, 0);
    return page.run({ pubkey: h.by, luck, asked: 0 }, async () => {
      w.net.plan(luck.send, 0, luck.lateBy);
      // What was said of it before was said of another try.
      w.saidUnsent.delete(h.hash);
      const body = { action: "submit", opId: h.opId, signedXdr: h.xdr };
      const send = h.kind === "return" ? remainderCall(h.campaignId, body) : h.kind === "deploy" || h.kind === "fund" ? escrowCall(h.campaignId, { ...body, kind: h.kind }) : payoutsCall(h.campaignId, { ...body, kind: h.kind });
      const said = await send.then(() => "done", (e: unknown) => {
        if (e instanceof Broken) throw e;
        return say(e);
      });
      w.net.plan("ok");
      return `an old page submits ${h.kind} ${short(h.hash)} → ${said}`;
    });
  },
  /** Somebody uses another client on the escrow. */
  async elsewhere(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    const c = id ? await getCampaignById(id, w.conn) : null;
    if (!c?.escrowContractId) return "no escrow";
    const { net } = w;
    const contractId = c.escrowContractId;
    const chain = net.escrows.get(contractId)!;
    const rewards = chain.milestones.slice(1);
    // What is in dispute is settled before long.
    const fought = rewards.filter((x) => x.disputed);
    const settle = fought.length > 0 && n[4]! % 3 !== 0;
    const m = settle ? oneOf(fought, n[2]!) : rewards.length > 0 ? oneOf(rewards, n[2]!) : undefined;
    const what = settle ? "resolve" : weighted([[5, "release"], [6, "dispute"], [2, "resolve"], [2, "close"], [2, "withdraw"], [4, "gift"]] as const, n[1]!);
    const send = async (build: () => Promise<{ unsignedXdr: string } | undefined>): Promise<string> => {
      try {
        const u = await net.elsewhere(build);
        return u && net.walletSends(txHashOf(u.unsignedXdr)) ? "lands" : "refused";
      } catch (e) {
        return say(e);
      }
    };
    let said = "";
    if (what === "gift") {
      net.tick(5_000 - (Date.now() % 5_000));
      const amount = oneOf(["0.0000001", "0.5", c.closedAt ? "7" : c.budget], n[3]!);
      said = `gift of ${amount} ${short(net.gift(contractId, amount))}`;
    } else if (what === "close") said = await send(async () => (await net.buildDispute(contractId, FUNDER, [0]))[0]);
    // The resolver is Proofwork's own key: it empties an escrow once the campaign reads as closed.
    else if (what === "withdraw" && !c.closedAt) return "not closed yet";
    else if (what === "withdraw") said = await send(() => net.buildWithdrawRemaining(contractId, RESOLVER, [{ address: FUNDER, amount: chain.balance }]));
    else if (!m) return "no prize on the escrow";
    else if (what === "release") said = await send(async () => (await net.buildRelease(contractId, FUNDER, [m.index]))[0]);
    else if (what === "dispute") said = await send(async () => (await net.buildDispute(contractId, m.receiver, [m.index]))[0]);
    else {
      const half = amountOf(stroops(m.amount) / 2n);
      const to = oneOf([[{ address: m.receiver, amount: m.amount }], [{ address: FUNDER, amount: m.amount }], [{ address: m.receiver, amount: half }, { address: FUNDER, amount: half }], [{ address: m.receiver, amount: half }]], n[3]!);
      said = await send(() => net.buildResolve(contractId, RESOLVER, m.index, to));
    }
    if (settle && n[4]! % 2 === 0) await record(c.id);
    return `outside the app: ${what} on ${c.id} ${m ? `milestone ${m.index}` : ""} → ${said}`;
  },
  /** The operator records what was done outside. */
  async record(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    if (id) await record(id);
    return `the operator records ${String(id)}`;
  },
  async block(n: number[]): Promise<string> {
    const pubkey = oneOf([FUNDER, ...PEOPLE, ...REVIEWERS.slice(0, 2)], n[0]!);
    const on = (await blockState(pubkey, w.conn)) === null;
    const end = await ask(OPERATOR, "block", GOOD, () => (on ? blockWallet({ pubkey, reason: "farming" }, { pubkey: OPERATOR }, w.conn) : unblockWallet({ pubkey }, { pubkey: OPERATOR }, w.conn)));
    return `${on ? "block" : "unblock"} ${pubkey} → ${end.kind} ${end.message}`;
  },
  async post(n: number[]): Promise<string> {
    const all = [...w.posts.values()];
    if (all.length === 0) return "no posts";
    const p = oneOf(all, n[0]!);
    p.state = weighted([[4, "gone"], [2, "hidden"], [3, "live"], [1, "repost"]] as const, n[1]!);
    return `post ${p.id} of ${p.author} is ${p.state}`;
  },
  async sweep(n: number[]): Promise<string> {
    const sweep = () => ask(OPERATOR, "sweep", GOOD, () => sweepPosts(async (ids) => new Map(await Promise.all(ids.map(async (id) => [id, await authorOf(id)] as const))), w.conn, new Date()));
    await sweep();
    if (n[0]! % 2 === 0) {
      w.net.tick(11 * MINUTE);
      await sweep();
    }
    return "the posts are looked at";
  },
  async clock(n: number[]): Promise<string> {
    const ms = weighted([[4, 2 * SECOND], [6, 20 * SECOND], [6, 70 * SECOND], [6, 130 * SECOND], [6, 4 * MINUTE], [4, 11 * MINUTE], [3, HOUR], [1, DAY]], n[0]!);
    w.net.tick(ms);
    return `${ms / 1000} s go by`;
  },
  async deadline(n: number[]): Promise<string> {
    const id = pick(n[0]!);
    const c = id ? await getCampaignById(id, w.conn) : null;
    if (!c || deadlinePassed(c, new Date())) return "no deadline ahead";
    w.net.tick(c.deadlineAt.getTime() - Date.now() + oneOf([-30 * SECOND, SECOND, HOUR], n[1]!));
    return `to the deadline of ${c.id}`;
  },
  async nodes(n: number[]): Promise<string> {
    w.net.horizon = weighted<number | "down">([[12, 0], [2, 8 * SECOND], [3, 20 * SECOND], [3, 40 * SECOND], [2, 100 * SECOND], [1, 10 * MINUTE], [2, "down"]], n[0]!);
    w.net.rpc = weighted<number | "down">([[12, 0], [3, 8 * SECOND], [4, 20 * SECOND], [4, 40 * SECOND], [2, "down"]], n[1]!);
    w.net.rpcEvery = oneOf([1, 1, 2, 3], n[2]!);
    return `Horizon ${String(w.net.horizon)}, RPC ${String(w.net.rpc)} every ${w.net.rpcEvery}`;
  },
  async trustline(n: number[]): Promise<string> {
    const who = oneOf([...PEOPLE, FUNDER], n[0]!);
    const { cannotReceive } = w.net;
    if (!cannotReceive.delete(who)) cannotReceive.add(who);
    return `${who} ${cannotReceive.has(who) ? "drops" : "has"} the trustline`;
  },
  /** Two people, or one in two tabs, at the same moment. */
  async both(n: number[]): Promise<string> {
    const wild = numbers(n[0]!);
    const kinds = ["next", "next", "approve", "release", "button", "button", "submit", "decide", "appeal", "block", "sweep", "old"] as const;
    let a: (typeof kinds)[number] = oneOf(kinds, wild());
    let b: (typeof kinds)[number] = oneOf(kinds, wild());
    const na = Array.from({ length: 5 }, wild);
    const nb = Array.from({ length: 5 }, wild);
    const where = wild() % 3;
    const c = w.ids.length > 0 ? await getCampaignById(oneOf(w.ids, where), w.conn) : null;
    if (c && n[1]! % 4 !== 0) {
      // One campaign, and two steps of it that could get in each other's way.
      na[0] = nb[0] = where;
      const [x, y] = oneOf(PAIRS[c.closedAt ? "closed" : c.fundedAt ? "funded" : c.escrowContractId ? "deployed" : "draft"], wild());
      const as = (what: PairStep, m: number[]): (typeof kinds)[number] => {
        const nth = BUTTONS.indexOf(what as (typeof BUTTONS)[number]);
        if (nth < 0) return what as (typeof kinds)[number];
        m[3] = nth;
        return "button";
      };
      a = as(x, na);
      b = as(y, nb);
    } else if (n[1]! % 3 !== 0) nb[0] = na[0]!;
    const turns = numbers(n[2]!);
    w.net.hop = async () => {
      for (let k = turns() % 4; k > 0; k--) await new Promise((r) => setImmediate(r));
    };
    w.together = w.net.landings.length;
    try {
      const third = n[3]! % 4 === 0 ? [ACTIONS[oneOf(kinds, wild())]([nb[0]!, ...na.slice(1).map((x) => x ^ 0x5a5a5a5a).map((x) => x >>> 0)])] : [];
      const done = await Promise.allSettled([ACTIONS[a](na), ACTIONS[b](nb), ...third]);
      const said = `both: ${done.map((d) => (d.status === "fulfilled" ? d.value : "(broken)")).join("  //  ")}`;
      for (const d of done) {
        if (d.status === "fulfilled") continue;
        note(said);
        throw d.reason;
      }
      return said;
    } finally {
      w.net.hop = async () => undefined;
      w.together = null;
    }
  },
} satisfies Record<string, (n: number[]) => Promise<string>>;
export type Action = keyof typeof ACTIONS;

const WEIGHTS: ReadonlyArray<readonly [number, Action]> = [
  [34, "next"], [2, "create"], [2, "start"], [6, "submit"], [8, "decide"], [3, "appeal"], [9, "approve"], [8, "release"], [10, "again"], [5, "button"], [2, "wrong"], [5, "old"],
  [6, "elsewhere"], [2, "record"], [2, "block"], [3, "post"], [2, "sweep"], [9, "clock"], [2, "deadline"], [6, "nodes"], [2, "trustline"], [10, "both"],
];
const stepsOf = (seed: number, length: number): Step[] => {
  const r = numbers(seed);
  return Array.from({ length }, (_, i) => ({ a: i === 0 ? "start" : weighted(WEIGHTS, r()), n: Array.from({ length: 5 }, r) }));
};

/* ------------------------------------------------------------------ the run */

let conn: Db;
let closeDb: () => Promise<void>;

interface PGliteLike {
  query: (...args: unknown[]) => Promise<unknown>;
  transaction: (fn: (tx: PGliteLike) => Promise<unknown>) => Promise<unknown>;
}

/** The database's clock is the walk's, and a stopped request asks it nothing more. */
async function followClock(db: Db): Promise<void> {
  await asOwner(db, async () => {
    await db.execute(sql`create schema walk`);
    await db.execute(sql`create function walk.now() returns timestamptz language sql volatile as $$ select to_timestamp(current_setting('walk.ms')::double precision / 1000) $$`);
    await db.execute(sql`grant usage on schema walk to public`);
    const { rows } = (await db.execute(sql`select table_name, column_name from information_schema.columns where table_schema = 'public' and column_default like '%now()%'`)) as unknown as { rows: Array<{ table_name: string; column_name: string }> };
    await db.execute(sql`set walk.ms = '0'`);
    for (const r of rows) await db.execute(sql.raw(`alter table "${r.table_name}" alter column "${r.column_name}" set default walk.now()`));
  });
  await db.execute(sql`set search_path = walk, pg_catalog, public`);
  const client = (db as unknown as { $client: PGliteLike }).$client;
  let told = -1;
  const timed = (query: PGliteLike["query"]): PGliteLike["query"] => async (...args) => {
    alive();
    if (told !== Date.now()) {
      told = Date.now();
      await query(`set walk.ms = '${told}'`);
    }
    return query(...args);
  };
  const run = client.transaction.bind(client);
  client.query = timed(client.query.bind(client));
  client.transaction = async (fn) => {
    alive();
    try {
      return await run((tx) => {
        const query = timed(tx.query.bind(tx));
        return fn(new Proxy(tx, { get: (t, k) => (k === "query" ? query : (Reflect.get(t, k) as unknown)) }));
      });
    } finally {
      // A transaction that was rolled back took its `set` with it.
      told = -1;
    }
  };
}

async function fresh(): Promise<void> {
  vi.setSystemTime(START);
  await asOwner(conn, async () => {
    await conn.execute(sql`truncate campaign, submission, decision, decision_intent, payout, escrow_op, account, session_revocation, role_grant, funder_request, access_log, review_time, x_account cascade`);
  });
  world.ids = 0;
  const net = new Net();
  net.alive = alive;
  world.net = net;
  w = { conn, net, ledger: new Ledger(), posts: new Map(), postCount: 0, held: [], saidUnsent: new Map(), ids: [], escrowOf: new Map(), together: null, last: null, log: [] };
  world.x = { postAuthor: authorOf };
  await conn.insert(roleGrants).values([
    { pubkey: FUNDER, role: "funder" },
    { pubkey: OPERATOR, role: "ops" },
    ...REVIEWERS.map((pubkey) => ({ pubkey, role: "reviewer" as const })),
  ]);
}

interface Failure {
  what: string;
  at: number;
  log: string[];
}

/** How often the walk got to each thing, for whoever judges what it covers. */
const reached = new Map<string, number>();
const count = (what: string) => void reached.set(what, (reached.get(what) ?? 0) + 1);

/** Walks the steps in a new world, then brings every campaign to its end. Null when everything held. */
async function walk(steps: readonly Step[]): Promise<Failure | null> {
  await fresh();
  let i = 0;
  try {
    for (; i < steps.length; i++) {
      const { a, n } = steps[i]!;
      const said = await ACTIONS[a](n);
      note(`${i} ${a}: ${said}`);
      w.net.tick(SECOND);
      await check();
    }
    calm();
    await check();
    for (const id of w.ids) await level(id);
    // Every other one comes to its end without the operator: a prize that is over on the escrow alone holds nothing up.
    for (const [nth, id] of w.ids.entries()) if ((nth + (steps[0]?.n[4] ?? 0)) % 2 === 0) await record(id);
    for (const id of w.ids) await finish(id);
    await check();
    for (const l of w.net.landings) count(`${l.app ? "app" : "other"} ${l.kind}${l.bySelf && l.app ? " sent by the wallet" : ""}`);
    for (const c of await w.conn.select().from(campaigns)) count(c.remainderTxHash ? "returned" : c.closedAt && c.fundedAt ? "closed with nothing left" : c.closedAt ? "given up" : "never started");
    return null;
  } catch (e) {
    if (!(e instanceof Broken)) return { what: `the walk itself failed: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`, at: i, log: w.log };
    return { what: names(e.message), at: i, log: w.log };
  }
}

/** The same fault, whatever its ids and hashes are. */
const kindOf = (what: string) => what.replace(/[0-9a-f]{8,64}/g, "h").replace(/\b(cmp|sub|pay|op)_\w+/g, "$1").replace(/\b[a-z2-9]{8}\b/g, "s").replace(/\d+(\.\d+)?/g, "n").slice(0, 160);

/** The shortest run that still breaks the same way. */
async function shrink(steps: Step[], what: string): Promise<{ steps: Step[]; failure: Failure }> {
  let best = steps;
  let failure = (await walk(best)) as Failure;
  const still = async (candidate: Step[]) => {
    const f = await walk(candidate);
    if (!f || kindOf(f.what) !== kindOf(what)) return false;
    best = candidate;
    failure = f;
    return true;
  };
  if (failure && failure.at + 1 < best.length) await still(best.slice(0, failure.at + 1));
  for (let size = Math.ceil(best.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let from = 0; from < best.length; ) {
      if (!(await still([...best.slice(0, from), ...best.slice(from + size)]))) from += size;
    }
  }
  // Numbers that do not matter become 0.
  for (let k = 0; k < best.length; k++) {
    for (let j = 0; j < 5; j++) {
      const step = best[k]!;
      if (step.n[j] === 0) continue;
      const n = [...step.n];
      n[j] = 0;
      await still(best.map((x, y) => (y === k ? { ...x, n } : x)));
    }
  }
  return { steps: best, failure };
}

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", "postgres://u:p@localhost/db");
  vi.stubEnv("STELLAR_NETWORK", "testnet");
  vi.stubEnv("TW_API_KEY", "k".repeat(16));
  vi.stubEnv("PLATFORM_ADMIN_SECRET", keyOf("platform admin").secret());
  vi.stubEnv("PLATFORM_OPS_SECRET", keyOf("platform ops").secret());
  vi.stubEnv("DECISION_LEDGER_SECRET", keyOf("decision ledger").secret());
  vi.stubEnv("SESSION_SECRET", "s".repeat(43));
  // The caps have tests of their own; here three campaigns run side by side.
  vi.stubEnv("FUNDER_MAX_OPEN_CAMPAIGNS", "10");
  vi.stubEnv("FUNDER_MAX_OPEN_BUDGET", "1000");
  vi.stubEnv("APP_HOSTS", "https://proofwork.test");
  world.keys = { admin: G("platform admin"), ops: G("platform ops"), ledger: G("decision ledger") };
  reviewTiming.badSeqRecheckMs = 0;
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  vi.stubGlobal("fetch", browserFetch);
  ({ db: conn, close: closeDb } = await makeTestDb());
  world.conn = conn;
  await followClock(conn);
});
afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await closeDb();
});

const FROM = Number(process.env["WALK_FROM"] ?? 1);
const SEEDS = Number(process.env["WALK_SEEDS"] ?? 40);
const LENGTH = Number(process.env["WALK_STEPS"] ?? 60);
const LOG = process.env["WALK_LOG"];
const out = (line: string) => (LOG ? appendFileSync(LOG, `${line}\n`) : undefined);

const REPLAY = process.env["WALK_REPLAY"];
it.runIf(REPLAY)("one walk again", async () => {
  const f = await walk(/^\d+$/.test(REPLAY!) ? stepsOf(Number(REPLAY), LENGTH) : (JSON.parse(REPLAY!) as Step[]));
  out(`replay: ${f ? f.what : "ok"}\n${w.log.map((l) => `    ${l}`).join("\n")}`);
  out(w.net.landings.map((l) => `  landed ${new Date(l.at).toISOString().slice(5, 19)} ${l.kind} ${String(l.index)} ${short(l.hash)} app=${String(l.app)} self=${String(l.bySelf)}`).join("\n"));
  out((await w.conn.select().from(escrowOps)).map((o) => `  op ${o.kind} ${o.status} ${String(o.txHash).slice(0, 8)} ${o.updatedAt.toISOString().slice(5, 19)} ${JSON.stringify(o.payload)}`).join("\n"));
}, 60_000);

it.skipIf(REPLAY)(
  "whatever happens to the money of a campaign, nobody is paid twice or without a pass, the records claim nothing the chain does not show, and ordinary presses bring it to its end",
  async () => {
    const seen = new Map<string, number>();
    let first: { seed: number; what: string } | null = null;
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const steps = stepsOf(seed, LENGTH);
      const f = await walk(steps);
      if (!f) {
        out(`seed ${seed} ok ${short(createHash("sha256").update(w.log.join("\n")).digest("hex"))}`);
        continue;
      }
      first ??= { seed, what: f.what };
      const kind = kindOf(f.what);
      const times = (seen.get(kind) ?? 0) + 1;
      seen.set(kind, times);
      out(`seed ${seed} BROKEN at ${f.at}: ${f.what}`);
      if (LOG && times === 1 && process.env["WALK_SHRINK"] !== "0") {
        const least = await shrink(steps, f.what);
        out(`  shrunk to ${least.steps.length}: ${least.failure.what}\n${least.failure.log.map((l) => `    ${l}`).join("\n")}\n  steps ${JSON.stringify(least.steps)}`);
      }
    }
    out(`kinds: ${JSON.stringify([...seen], null, 1)}`);
    out(`reached: ${JSON.stringify(Object.fromEntries([...reached].sort()))}`);
    expect(first).toBeNull();
  },
  Number(process.env["WALK_LIMIT"] ?? 120_000),
);
