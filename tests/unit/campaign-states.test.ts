import { Keypair } from "@stellar/stellar-sdk";
import { eq } from "drizzle-orm";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/db/client";
import { accounts, campaigns, decisions, escrowOps, payouts, roleGrants, submissions, type Campaign } from "@/db/schema";
import { addAmounts, ESCROW_DUST_STROOPS, fromStroops, subAmounts, toStroops } from "@/escrow/amount";
import { FakeEscrow } from "@/escrow/fake";
import type { EscrowMilestone } from "@/escrow/port";
import { FakeDecisionLedger } from "@/ledger/decision-ledger";
import { formatDateShort } from "@/lib/format";
import { idempotencyKey } from "@/lib/ids";
import type { Role } from "@/services/auth";
import { makeTestDb } from "./db";
import { elements, mount, namedTwice, words, type Props } from "./drive";
import { openGate, wallet } from "./funder-wallet";

/**
 * Every state a campaign can be in, on every page of the people who run it:
 * the funder's campaign page and list, the operator's table and metrics, the
 * resolver's returns, the reviewer's queue, the count in the menu, and the
 * public page beside them.
 *
 * `STATES` lists the states, `make` writes one the way the services leave it,
 * with an escrow that agrees, and each test below is one rule asked of all of
 * them: what the pages say, against how the state was made and against what
 * the real services answer on the same rows (rolled back).
 *
 * A new state is one more line in `STATES`. A failing rule names its states.
 */

const h = vi.hoisted(() => ({ db: undefined as unknown, escrow: undefined as unknown, resolver: "", user: null as { pubkey: string; roles: Set<string> } | null }));
vi.mock("@/db/client", () => ({
  get db() {
    return h.db;
  },
}));
vi.mock("@/escrow", () => ({ getEscrow: () => h.escrow }));
vi.mock("@/config/env", async (original) => ({ ...(await original<object>()), pinnedDisputeResolver: () => h.resolver }));
vi.mock("@/lib/current-user", () => ({ currentUser: async () => h.user, viewer: async () => h.user }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/campaigns",
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/wallet/kit", () => ({ signTransaction: async () => "", login: async () => null, logout: async () => undefined }));
// The funder's wallet holds enough for every step.
vi.mock("@/wallet/onboarding", async (original) => ({ ...(await original<object>()), readFunderAccount: async () => wallet("1000") }));

const { default: CampaignPage } = await import("@/app/(workspace)/campaigns/[slug]/page");
const { default: CampaignsPage } = await import("@/app/(workspace)/campaigns/page");
const { default: AdminPage } = await import("@/app/(workspace)/admin/page");
const { default: MetricsPage } = await import("@/app/(workspace)/admin/metrics/page");
const { default: ReviewPage } = await import("@/app/(workspace)/review/page");
const { default: PublicPage } = await import("@/app/(public)/c/[slug]/page");
const { SubmissionsBoard } = await import("@/components/workspace/submissions-board");
const { canManageCampaign } = await import("@/services/access");
const { abandonCampaign, prepareDeploy, prepareFund } = await import("@/services/campaign");
const { approveForPayout, approveWinners, prepareClose, prepareReleaseOp } = await import("@/services/payout");
const { prepareRemainderReturn } = await import("@/services/remainder-op");
const { decide } = await import("@/services/review");
const { navCounts } = await import("@/services/waiting");

/* ───────────── the states ───────────── */

/**
 * What a post went through. `part` and `lost`: its prize was in dispute, and the resolver gave the contributor half of it, or nothing.
 * `outside`: its prize was approved here and released with another client, and nobody recorded that.
 */
type Went = "waiting" | "passed" | "failed" | "re-review" | "deleted" | "started" | "delivered" | "approved" | "outside" | "paid" | "part" | "lost";
/** Since then the operator blocked its contributor, or X lost the post. */
type Post = Went | `${Went} blocked` | `${"failed" | "started" | "approved" | "paid" | "lost"} removed`;
interface State {
  life: "draft" | "deployed" | "given up" | "funded" | "closed" | "returned";
  /** Days from now. */
  deadline: number;
  posts?: Post[];
  /** A campaign from before the prizes: 25 USDC for each post, 100 in all. Otherwise prizes of 50, 30 and 20. */
  perPost?: true;
  /** USDC a stranger sent to the escrow. */
  extra?: string;
  /** Closed without ever being funded, to give that money back. */
  unfunded?: true;
  /** This step was sent, no answer came, and it can land no more. `release` is that of the first post. */
  sent?: keyof typeof SENT;
  /** The fund that was `sent` did land: the budget is in the escrow, and nothing says so. */
  landed?: true;
  /** The network refused what was `sent`. */
  refused?: true;
  /** Closed before the app kept what the escrow held then. */
  old?: true;
  /** Founder-sealed: the founder wallet approves and releases, not the funder. */
  sealed?: true;
  /** From before a rule for new campaigns: it has twelve prizes, or names the resolver key the site used then. */
  outdated?: "prizes" | "resolver";
  funderBlocked?: true;
  /** The funder has lost the role since. */
  noRole?: true;
  /** Taken off the public lists by the operator. */
  unlisted?: true;
}
const PRIZES = ["50", "30", "20"];
const REWARD = "25";
const BUDGET = "100";
/** A step's transaction in the records: its kind and the name in its key. */
const SENT = { deploy: ["deploy", "deploy"], fund: ["fund", "fund"], release: ["release", "release"], close: ["dispute", "dispute-close"], return: ["withdraw_remaining", "withdraw-remaining"] } as const;

const OPEN: Post[][] = [[], ["waiting"], ["passed"], ["passed", "passed", "failed"], ["failed"], ["failed removed"], ["waiting", "passed", "re-review"], ["deleted"], ["passed blocked"], ["waiting blocked"]];
const ENDED: Post[][] = [
  ...OPEN,
  ["passed", "passed", "passed", "passed"], ["passed blocked", "passed"], ["started"], ["started blocked"], ["started removed"], ["started", "passed", "passed"], ["delivered", "delivered", "delivered"],
  ["approved"], ["approved blocked"], ["approved removed"], ["approved", "passed"], ["approved", "approved", "approved", "passed"],
  ["paid"], ["paid removed", "passed"], ["paid", "re-review"], ["paid", "paid", "paid"], ["paid", "paid", "paid", "passed", "failed"], ["paid", "paid", "paid", "re-review"],
  ["part"], ["part", "paid", "paid"], ["lost"], ["lost", "passed"], ["lost removed", "paid", "paid"],
  ["outside"], ["outside", "passed"], ["outside", "approved"], ["outside", "started"], ["outside", "waiting"], ["outside", "paid", "paid"],
];
const MANY: Post[] = ["paid", "approved", "started", "passed", "passed", "passed blocked", "failed", "failed", "failed removed", "deleted", "deleted", "failed"];
/** What a close can leave in the escrow, and what leaves nothing in one with prizes. */
const LEFT: Post[][] = [[], ["passed"], ["failed"], ["deleted"], ["paid", "passed"], ["lost"], ["part"]];
const EMPTIED: Post[][] = [["paid", "paid", "paid"], ["paid", "paid", "paid", "passed"], ["part", "paid", "paid"], ["lost", "paid", "paid"]];
/** A prize that is over on the escrow alone does not hold the close up. */
const OUTSIDE: Post[][] = [["outside"], ["outside", "passed"], ["paid", "outside"]];

const each = (state: State, posts: Post[][]): State[] => posts.map((p) => ({ ...state, posts: p }));
const before = { life: "funded", deadline: 5 } as const;
const after = { life: "funded", deadline: -3 } as const;
const STATES: State[] = [
  ...(["draft", "deployed"] as const).flatMap((life): State[] => [{ life, deadline: 5 }, { life, deadline: -1 }, { life, deadline: 5, funderBlocked: true }]),
  ...[5, -1].flatMap((deadline): State[] => [{ life: "draft", deadline, sent: "deploy" }, { life: "deployed", deadline, sent: "fund" }, { life: "deployed", deadline, sent: "fund", landed: true }, { life: "deployed", deadline, extra: "5" }]),
  { life: "deployed", deadline: 5, sent: "fund", landed: true, funderBlocked: true },
  ...[{ deadline: 5 }, { deadline: -1 }, { deadline: 5, funderBlocked: true as const }].map((when): State => ({ life: "deployed", sent: "fund", refused: true, ...when })),
  { life: "given up", deadline: 5 }, { life: "given up", deadline: -4 }, { life: "given up", deadline: 5, funderBlocked: true },
  ...each(before, OPEN), ...each(after, [...ENDED, MANY]), ...each({ ...before, perPost: true }, ENDED), ...each({ ...after, perPost: true }, ENDED),
  ...each({ ...before, funderBlocked: true }, [[], ["passed"], ["waiting"]]), ...each({ ...after, funderBlocked: true }, [[], ["passed"], ["waiting"], ["approved", "passed"], ["started"], ["paid", "paid", "paid"]]),
  ...[{ deadline: 5 }, { deadline: -1 }, { deadline: 5, extra: "5" }, { deadline: 5, sent: "fund" }, { deadline: 5, sent: "fund", landed: true }, { deadline: 5, sent: "fund", refused: true }, { deadline: 5, funderBlocked: true }].map((when) => ({ life: "deployed", noRole: true, ...when }) as State),
  { life: "draft", deadline: 5, sent: "deploy", noRole: true }, ...each({ ...before, noRole: true }, [[], ["waiting"]]), ...each({ ...after, noRole: true }, [["passed"], ["approved"], ["paid", "paid", "paid"]]), ...each({ ...before, unlisted: true }, [[], ["passed"]]), ...each({ ...after, unlisted: true }, [["passed"], ["approved"]]),
  ...each({ ...after, extra: "7" }, [["passed"], ["paid", "paid", "paid"]]), ...each({ ...after, sent: "release" }, [["approved"], ["approved", "approved", "passed"]]),
  ...each({ ...after, sent: "close" }, [[], ["passed"], ["paid", "paid", "paid"], ...OUTSIDE]), ...each({ ...after, sent: "close", perPost: true }, [["passed"], ["paid", "passed"], ...OUTSIDE]), { ...before, sent: "close" }, { ...before, sent: "close", noRole: true },
  { life: "deployed", deadline: 5, extra: "5", sent: "close" }, { life: "deployed", deadline: -1, extra: "5", sent: "close" }, { life: "deployed", deadline: 5, extra: "5", sent: "close", noRole: true },
  ...(["prizes", "resolver"] as const).flatMap((outdated): State[] => [
    { life: "draft", deadline: 5, outdated }, { life: "draft", deadline: -1, outdated }, { life: "draft", deadline: 5, sent: "deploy", outdated },
    { life: "deployed", deadline: 5, outdated }, { life: "deployed", deadline: 5, extra: "5", outdated }, { life: "deployed", deadline: 5, sent: "fund", landed: true, outdated },
  ]),
  { life: "draft", deadline: 5, sealed: true }, { life: "draft", deadline: 5, sent: "deploy", sealed: true }, { life: "deployed", deadline: 5, sealed: true }, { life: "deployed", deadline: 5, extra: "5", sealed: true },
  { ...before, sealed: true }, ...each({ ...before, sealed: true }, [["waiting"]]), ...each({ ...after, sealed: true }, [["waiting"], ["waiting", "passed"], ["approved"]]),
  ...each({ life: "closed", deadline: -3 }, [...LEFT, ...OUTSIDE, ...EMPTIED]), ...each({ life: "returned", deadline: -3 }, [...LEFT, ...OUTSIDE]),
  ...each({ life: "closed", deadline: -3, old: true }, [...LEFT, ...EMPTIED]), ...each({ life: "closed", deadline: -3, sent: "return" }, [[], ["paid", "passed"]]),
  ...(["closed", "returned"] as const).flatMap((life): State[] => [
    { life, deadline: 5 }, { life, deadline: 5, extra: "5", unfunded: true }, { life, deadline: -3, extra: "5", unfunded: true }, ...each({ life, deadline: 5, perPost: true }, [...LEFT, ...OUTSIDE, ...EMPTIED]), ...each({ life, deadline: -3, extra: "7" }, [[], ...EMPTIED]),
    ...each({ life, deadline: -3, funderBlocked: true }, [["passed"]]), ...each({ life, deadline: -3, noRole: true }, [["passed"]]),
  ]),
];

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
/** The id X gives a post written then. */
const postId = (when: Date, n: number) => String((BigInt(when.getTime() - 1288834974657) << 22n) + BigInt(n));
const key = () => Keypair.random().publicKey();
const [RESOLVER, OPERATOR, REVIEWER, FOUNDER] = [key(), key(), key(), key()] as const;
h.resolver = RESOLVER;
const YES = { account_genuine: true, content_original: true, task_done: true, follows_brief: true, single_account: true, not_spam: true };
const NO = { ...YES, task_done: false, follows_brief: false, not_spam: false };
const STATUS: Partial<Record<Went, "pending" | "appealed" | "rejected" | "paid">> = { waiting: "pending", "re-review": "appealed", failed: "rejected", deleted: "rejected", paid: "paid", part: "paid" };
const PAYOUT: Partial<Record<Went, "milestone_added" | "delivered" | "approved" | "released" | "failed">> = { started: "milestone_added", delivered: "delivered", approved: "approved", outside: "approved", paid: "released", part: "released", lost: "failed" };

interface Row {
  id: string;
  shortId: string;
  went: Went;
  wallet: string;
  place: number | null;
}
/** One state in the database and on the escrow, with what is true of it by its making. */
interface Made {
  name: string;
  state: State;
  c: Campaign;
  posts: Row[];
  /** What the contributors got and what settlements sent elsewhere, by the records, and what was left in the escrow. */
  paid: string;
  elsewhere: string;
  held: string;
}
interface World extends Made {
  /** The whole page of the funder, the funder's list and the visitor, and the campaign's row in the operator's two tables. */
  html: { funder: string; list: string; operator: string; metrics: string; visitor: string };
  /** What the funder's page hands to its board. */
  board: Props | undefined;
  /** "yes" or the refusal, by step; a step on a post is named by it. */
  server: Record<string, string>;
}

let conn: Db;
let close: () => Promise<void>;
let escrow: FakeEscrow;

async function make(state: State, n: number): Promise<Made> {
  const { life, posts = [] } = state;
  const [id, contractId, slug, funder] = [`cmp_${n}`, `C_${n}`, `contest-${n}`, key()];
  const prizes = state.perPost ? null : state.outdated === "prizes" ? [...Array<string>(8).fill("10"), ...Array<string>(4).fill("5")] : PRIZES;
  const closed = life === "closed" || life === "returned";
  const funded = life === "funded" || (closed && !state.unfunded);
  await conn.insert(campaigns).values({
    id, slug, title: `Contest ${n}`, brief: "Write about our wallet and link to it.", rewardAmount: prizes ? prizes[0]! : REWARD, prizes, budget: BUDGET, funderPubkey: funder, disputeResolverPubkey: state.outdated === "resolver" ? key() : RESOLVER,
    createdAt: at(-20 - n / 1000), fundedAt: funded ? at(-19) : null, deadlineAt: at(state.deadline), closedAt: closed || life === "given up" ? at(-1) : null, escrowContractId: life === "draft" ? null : contractId,
    unlistedAt: state.unlisted ? at(-10) : null, founderSealedReview: state.sealed ?? false, releaseSignerPubkey: state.sealed ? FOUNDER : null,
  });
  if (!state.noRole) await conn.insert(roleGrants).values({ pubkey: funder, role: "funder" });
  const block = (pubkey: string) => conn.insert(accounts).values({ pubkey, blockedAt: at(-1), blockedReason: `why ${pubkey}`, blockedBy: OPERATOR });
  if (state.funderBlocked) await block(funder);

  let ops = 0;
  const op = async (kind: "resolve" | (typeof SENT)[keyof typeof SENT][0], keyParts: Array<string | number>, payload: Record<string, unknown>, status: "confirmed" | "submitted" | "failed" = "confirmed") => {
    ops += 1;
    const hash = `${n}${ops}`.padStart(64, "0");
    const result = status === "confirmed" ? { status, txHash: hash } : { status, error: status === "failed" ? "refused" : "no answer" };
    await conn.insert(escrowOps).values({ id: `op_${n}_${ops}`, campaignId: id, kind, idempotencyKey: idempotencyKey(keyParts), payload: { ...payload, unsignedHash: hash }, updatedAt: at(-1), ...result });
    return hash;
  };
  const milestones: EscrowMilestone[] = [{ index: 0, description: `campaign close · ${slug}`, amount: "0.0000001", receiver: funder, status: "pending", evidence: "", approved: false, released: false, disputed: closed, resolved: false }];
  let [paid, elsewhere, unrecorded] = ["0", "0", "0"];
  const rows: Row[] = [];
  for (const [i, post] of posts.entries()) {
    const [went, since] = post.split(" ") as [Went, ("blocked" | "removed")?];
    const payout = PAYOUT[went];
    const row: Row = { id: `sub_${n}_${i}`, shortId: `p${n}x${i}`, went, wallet: key(), place: prizes && payout ? rows.filter((r) => r.place !== null).length + 1 : null };
    rows.push(row);
    const link = postId(at(-6), n * 100 + i);
    await conn.insert(submissions).values({
      id: row.id, shortId: row.shortId, campaignId: id, contributorPubkey: row.wallet, workUrl: `https://x.com/a/status/${link}`, postId: link, status: STATUS[went] ?? "decided", submittedAt: at(-5),
      postRemovedAt: went === "deleted" || since === "removed" ? at(-1) : null, withdrawnAt: went === "deleted" ? at(-1) : null,
    });
    if (since === "blocked") await block(row.wallet);
    if (went !== "waiting" && went !== "deleted") {
      const fail = went === "failed" || went === "re-review";
      await conn.insert(decisions).values({
        id: `dec_${n}_${i}`, submissionId: row.id, reviewerPubkey: REVIEWER, outcome: fail ? "FAIL" : "PASS", reasonCode: fail ? "R03_TASK" : "R00_PASS", signals: fail ? NO : YES,
        note: `note ${row.shortId}`, canonicalJson: "{}", decisionHash: "h", ledgerKey: `pw:${n}:${i}`, txHash: "d".repeat(64), decidedAt: at(-2),
      });
    }
    if (!payout) continue;
    const prize = prizes ? prizes[row.place! - 1]! : REWARD;
    const got = went === "paid" ? prize : went === "part" ? fromStroops(toStroops(prize) / 2n) : "0";
    const settled = went === "part" || went === "lost";
    const index = milestones.length;
    const release = got === "0" ? {} : { releaseTxHash: `${n}${i}`.padStart(64, "a"), releasedAt: at(-1.5) };
    await conn.insert(payouts).values({ id: `pay_${n}_${i}`, submissionId: row.id, place: row.place, milestoneIndex: index, amount: went === "part" ? got : prize, status: payout, ...release });
    milestones.push({
      index, description: `${row.shortId} ${row.place ? `#${row.place} ` : ""}https://x.com/i/status/${link}`, amount: prize, receiver: row.wallet, status: "completed", evidence: link,
      approved: went !== "started" && went !== "delivered", released: went === "paid" || went === "outside", disputed: false, resolved: settled,
    });
    paid = addAmounts(paid, got);
    if (went === "outside") unrecorded = addAmounts(unrecorded, prize);
    if (!settled) continue;
    elsewhere = addAmounts(elsewhere, subAmounts(prize, got));
    await op("resolve", ["outside", `${n}-${i}`], { milestoneIndex: index, elsewhere: subAmounts(prize, got), outside: true });
  }
  const held = subAmounts(addAmounts(funded || state.landed ? BUDGET : "0", state.extra ?? "0"), addAmounts(addAmounts(paid, elsewhere), unrecorded));
  if (life !== "draft") {
    const roles = { funder, platformAdmin: "G_ADMIN", platformOps: "G_OPS", disputeResolver: RESOLVER, releaseSigner: state.sealed ? FOUNDER : funder };
    escrow.escrows.set(contractId, { contractId, engagementId: slug, balance: life === "returned" ? "0" : held, milestones, roles });
    await op("deploy", ["deploy", id], { contractId });
  }
  if (funded) await op("fund", ["fund", id], {});
  if (closed) await op("dispute", ["dispute-close", id], { milestoneIndex: 0, ...(state.old ? {} : { held }) });
  if (state.sent) {
    const [kind, step] = SENT[state.sent];
    const first = state.sent === "release" ? [1] : [];
    const hash = await op(kind, [step, id, ...first], { contractId, milestoneIndex: first[0] ?? 0, maxTime: Math.floor(Date.now() / 1000) - 600 }, state.refused ? "failed" : "submitted");
    if (state.landed) escrow.landed.add(hash);
  }
  if (life === "returned") await conn.update(campaigns).set({ remainderTxHash: await op("withdraw_remaining", ["withdraw-remaining", id], { amount: held }) }).where(eq(campaigns.id, id));
  const [c] = await conn.select().from(campaigns).where(eq(campaigns.id, id));
  const marks = Object.entries(state).flatMap(([k, v]) => (["life", "deadline", "posts"].includes(k) ? [] : [v === true ? k : `${k} ${v}`]));
  return { name: [`${id}: ${life}`, `${state.deadline > 0 ? "before" : "after"} the deadline`, posts.join(", ") || "no posts", ...marks].join(" · "), state, c: c!, posts: rows, paid, elsewhere, held };
}

/* ───────────── what the server answers ───────────── */

class Undo extends Error {}
/** "yes", or why the server refuses this step. Nothing it writes is kept. */
async function ask(step: (tx: Db) => Promise<unknown>): Promise<string> {
  let said = "";
  await conn
    .transaction(async (tx) => {
      said = await step(tx as unknown as Db).then(() => "yes", (e: Error) => e.message);
      throw new Undo();
    })
    .catch((e: unknown) => {
      if (!(e instanceof Undo)) throw e;
    });
  return said;
}
const livePost = async () => ({ found: true as const, authorId: "x", latestId: null });
const rolesOf = (state: State): Set<Role> => new Set(state.noRole ? [] : ["funder"]);

async function answers({ state, c, posts }: Made): Promise<Record<string, string>> {
  const actor = (pubkey: string) => ({ pubkey, platformAdmin: "G_ADMIN", platformOps: "G_OPS", pinnedDisputeResolver: RESOLVER });
  const funder = actor(c.funderPubkey);
  const payer = state.sealed ? actor(FOUNDER) : funder;
  // Before the service, the routes ask for the role: to pay out, unless this wallet funded the campaign, and to put new money in.
  const pays = async (step: (tx: Db) => Promise<unknown>) => (canManageCampaign(c, { ...funder, roles: rolesOf(state) }) ? ask(step) : "requires funder role");
  const starts = async (step: (tx: Db) => Promise<unknown>) => (state.noRole ? "requires funder role" : ask(step));
  const free = PRIZES.map((_, i) => i + 1).find((p) => posts.every((x) => x.place !== p)) ?? 1;
  const said: Record<string, string> = {
    deploy: await starts((tx) => prepareDeploy(c.id, funder, escrow, openGate(), tx)),
    fund: await starts((tx) => prepareFund(c.id, funder, escrow, openGate(), tx)),
    abandon: await ask((tx) => abandonCampaign(c.id, funder, escrow, tx)),
    close: await ask((tx) => prepareClose(c.id, funder, escrow, tx)),
    return: await ask((tx) => prepareRemainderReturn(c.id, { pubkey: RESOLVER }, escrow, tx)),
  };
  for (const { id, shortId, place } of posts) {
    said[`approve ${shortId}`] = await pays((tx) =>
      c.prizes ? approveWinners(c.id, [{ submissionId: id, place: place ?? free }], payer, escrow, tx, livePost, { dryRun: true }) : approveForPayout(c.id, [id], payer, escrow, tx, livePost, { dryRun: true }),
    );
    said[`release ${shortId}`] = await pays(async (tx) => {
      if ((await prepareReleaseOp(c.id, [id], payer, escrow, tx)).length === 0) throw new Error("nothing to release");
    });
    const decision = { submissionId: id, signals: NO, reasonCode: "R03_TASK" as const, note: "Shows no use.", secondsTotal: 60, secondsPerSignal: {}, sharedFundingCount: null };
    said[`decide ${shortId}`] = await ask((tx) => decide(decision, { pubkey: REVIEWER }, new FakeDecisionLedger(), tx));
  }
  return said;
}

/* ───────────── what the pages say ───────────── */

const text = (html: string) => html.replace(/<(style|svg)[\s\S]*?<\/\1>/g, " ").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
/** The words of a piece of a page, one entry per element that has some. */
const pieces = (html: string) => html.split(/<[^>]+>/).map(text).filter((s) => s !== "");
/** What a page has behind the tag with this mark, up to the next `end`. */
const part = (html: string, mark: string, end: string) => {
  const start = html.indexOf(mark);
  return start < 0 ? "" : html.slice(html.indexOf(">", start) + 1, html.indexOf(end, start));
};
/** A button by its words: "on", "off", or "none" when the page has no such button. */
function button(html: string, label: string): "on" | "off" | "none" {
  for (const [, attributes = "", inside = ""] of html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)) if (text(inside) === label) return / disabled=""/.test(attributes) ? "off" : "on";
  return "none";
}
/** Whether the funder's board has a control for this post that is on: a place to give, or a box to tick. */
const control = (html: string, { shortId }: Row) => {
  const [, attributes] = new RegExp(`<(?:select|input)([^>]*aria-label="(?:Place for|Select) ${shortId}"[^>]*)>`).exec(html) ?? [];
  return attributes !== undefined && !/ disabled=""/.test(attributes);
};
/** The next step as each page names it: its title, and whose it is. */
const steps = ({ html }: World) => {
  const page = pieces(part(html.funder, 'aria-label="Next step"', "</section>"));
  const row = pieces(html.list.slice(html.list.indexOf(">Next:<") + 1));
  const cell = pieces(part(html.operator, 'data-label="Waits on"', "</td>"));
  return {
    page: { title: page[1], owner: page.includes("Waits on") ? page[page.indexOf("Waits on") + 1] : null },
    row: { title: row[1], owner: row[2] === "·" ? row[3] : null },
    cell: { title: cell.length > 1 ? cell[1] : cell[0], owner: cell.length > 1 ? cell[0] : null },
  };
};
/** An amount as the pages print it. */
const usdc = (amount: string) => (amount.includes(".") ? amount.replace(/\.?0+$/, "") : amount);

const worlds: World[] = [];
let operator: string;
let metrics: string;
let resolver: string;
let queue: { html: string; items: Array<{ shortId: string }> };

beforeAll(async () => {
  for (const name of ["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET"]) vi.stubEnv(name, Keypair.random().secret());
  const env = { DATABASE_URL: "postgres://u:p@localhost/db", STELLAR_NETWORK: "testnet", TW_API_KEY: "k".repeat(16), SESSION_SECRET: "s".repeat(43), SEALED_DUAL_REVIEW_ENABLED: "true", SEALED_REVIEW_ADMIN_PUBKEY: FOUNDER };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  ({ db: conn, close } = await makeTestDb());
  h.db = conn;
  h.escrow = escrow = new FakeEscrow();
  await conn.insert(roleGrants).values([{ pubkey: OPERATOR, role: "ops" }, { pubkey: REVIEWER, role: "reviewer" }]);
  const made: Made[] = [];
  for (const [i, state] of STATES.entries()) made.push(await make(state, i + 1));

  const as = (pubkey: string, roles: Iterable<string> = []) => {
    h.user = { pubkey, roles: new Set(roles) };
  };
  const draw = (page: unknown) => renderToStaticMarkup(page as ReactElement);
  const admin = async () => draw(await AdminPage({ searchParams: Promise.resolve({}) }));
  as(OPERATOR, ["ops"]);
  operator = await admin();
  metrics = draw(await MetricsPage());
  as(RESOLVER);
  resolver = await admin();
  as(REVIEWER, ["reviewer"]);
  const review = await ReviewPage();
  queue = { html: draw(review), items: elements(review).find((p) => "items" in p)!["items"] as Array<{ shortId: string }> };
  const rowOf = (page: string, { slug }: Campaign) => page.split("<tr").find((r) => r.includes(`/c/${slug}"`))?.split("</tr>")[0] ?? "";
  for (const m of made) {
    const params = Promise.resolve({ slug: m.c.slug });
    as(m.c.funderPubkey, rolesOf(m.state));
    const page = await CampaignPage({ params });
    const list = draw(await CampaignsPage());
    h.user = null;
    const visitor = draw(await PublicPage({ params, searchParams: Promise.resolve({}) }));
    const board = elements(page).find((p) => "campaignId" in p && "rows" in p && "counts" in p);
    worlds.push({ ...m, board, html: { funder: draw(page), list, operator: rowOf(operator, m.c), metrics: rowOf(metrics, m.c), visitor }, server: await answers(m) });
  }
}, 120_000);
afterAll(async () => {
  vi.unstubAllEnvs();
  await close();
});

/* ───────────── the rules ───────────── */

/** Asks every state, and lists the ones that break the rule with what is wrong there. */
const every = (rule: (w: World) => string | false | null): string[] =>
  worlds.flatMap((w) => {
    const wrong = rule(w);
    return wrong ? [`${w.name}: ${wrong}`] : [];
  });
/** The lines that are not on the page they belong on. */
const missing = (...lines: Array<readonly [who: string, page: string, line: string]>) => lines.flatMap(([who, page, line]) => (text(page).includes(line) ? [] : [`${who} does not say "${line}"`])).join("; ");
const yes = ({ server }: World, step: string) => server[step] === "yes";
/** A step that was sent and has no outcome in the records: pressing again finds out. */
const open = ({ state }: World) => (state.refused ? undefined : state.sent);
/** Whether pressing Deploy or Fund does something: the server builds it, or it was sent and the press finds out what became of it. */
const takes = (w: World, step: "deploy" | "fund") => yes(w, step) || open(w) === step;
const count = ({ posts }: World, ...went: Went[]) => posts.filter((p) => went.includes(p.went)).length;
const passes = ({ posts }: World) => posts.filter((p) => !["waiting", "failed", "re-review", "deleted"].includes(p.went)).length;
/** Whether approving this post does something. The server takes it for one that is approved already too, and does nothing. */
const approves = (w: World, p: Row) => p.went !== "approved" && p.went !== "outside" && yes(w, `approve ${p.shortId}`);
/** How many posts the server would approve that are not approved yet, and how many it would release. */
const approvable = (w: World) => w.posts.filter((p) => approves(w, p)).length;
const releasable = (w: World) => w.posts.filter((p) => yes(w, `release ${p.shortId}`)).length;
const sum = (of: (w: World) => number) => worlds.reduce((n, w) => n + of(w), 0);
const isFunded = ({ c }: World) => c.fundedAt !== null;
const isClosed = ({ c }: World) => c.closedAt !== null;
/** How many prizes of an open campaign are over on the escrow alone. Only the campaign's own page reads it: the list and the table still ask for their release, and lead there. A close that was sent says so of every one. */
const unread = (w: World) => (isClosed(w) || open(w) === "close" ? 0 : count(w, "outside"));
/** It never got its budget, and the server takes none for it any more. */
const isTooLate = (w: World) => !isFunded(w) && !isClosed(w) && (w.state.deadline < 0 || w.state.sealed === true || w.state.outdated !== undefined);
/** Too little for a return: it stays in the escrow. */
const nothing = (amount: string) => toStroops(amount) < ESCROW_DUST_STROOPS;

describe("every state of a campaign", () => {
  it("has one next step, the same on the funder's page, the funder's list and the operator's table", () => {
    expect(
      every((w) => {
        const { page, row, cell } = steps(w);
        const inTable = page.title === "Nothing left to do" ? "—" : page.title;
        const same = page.title !== undefined && row.title === page.title && cell.title?.replace(/ \(\d+\)$/, "") === inTable && row.owner === page.owner && cell.owner === page.owner;
        if (unread(w) > 0) return row.title !== `Release ${unread(w) + releasable(w)}` && JSON.stringify(row);
        return !same && JSON.stringify(steps(w));
      }),
    ).toEqual([]);
  });

  it("names a step that its owner can take, and says that nothing is left only once it is so", () => {
    expect(
      every((w) => {
        const { title = "", owner } = steps(w).page;
        const n = Number(/^(?:Release|Approve|Review) (\d+)$/.exec(title)?.[1]);
        const payer = w.state.sealed ? "Founder" : "Funder";
        const started = count(w, "started", "delivered");
        const takesPosts = text(w.html.visitor).includes("Submit your post");
        const right: Record<string, () => boolean> = {
          "Deploy escrow": () => owner === "Funder" && takes(w, "deploy"),
          [`Fund ${BUDGET} USDC`]: () => owner === "Funder" && takes(w, "fund"),
          "Share the link": () => owner === "Contributors" && takesPosts && w.posts.length === 0,
          "Collect submissions": () => owner === "Contributors" && takesPosts && w.posts.length > 0,
          // The two who review a sealed post are its funder and the founder wallet.
          [`Review ${n}`]: () => owner === (w.state.sealed ? "Funder" : "Reviewer") && n === count(w, "waiting", "re-review"),
          "Pick winners": () => owner === payer && approvable(w) > started,
          "Finish approving": () => owner === payer && approvable(w) === started,
          [`Approve ${n}`]: () => owner === payer && approvable(w) === n,
          [`Release ${n}`]: () => owner === payer && releasable(w) === n && count(w, "approved") === n,
          "Close campaign": () => owner === "Funder" && yes(w, "close") && w.state.sent !== "close",
          "Finish the close": () => owner === "Funder" && yes(w, "close") && w.state.sent === "close",
          "Return remainder": () => owner === "Resolver" && yes(w, "return"),
          "Cannot go live": () => owner === null && (w.state.sealed === true || w.state.outdated !== undefined) && !takes(w, "deploy") && !takes(w, "fund"),
          "Deadline passed": () => owner === null && !takes(w, "deploy") && !takes(w, "fund"),
          "No funder access": () => owner === null && w.state.noRole === true && !isFunded(w) && !takes(w, "deploy") && !takes(w, "fund"),
          "On hold": () => owner === null && w.state.funderBlocked === true && approvable(w) + releasable(w) === 0,
          "Nothing left to do": () => owner === null && isClosed(w) && (w.state.life === "returned" || nothing(w.held)) && Object.values(w.server).every((a) => a !== "yes"),
        };
        return !right[title]?.() && `"${title}" waits on ${owner}, and the server says ${JSON.stringify(w.server)}`;
      }),
    ).toEqual([]);
  });

  it("offers the funder the steps the server accepts, and no other", () => {
    const offers = (w: World) => [["1 · Deploy escrow", "deploy"], ["2 · Fund budget", "fund"], ["Abandon this campaign instead", "abandon"], [w.state.sent === "close" ? "Finish the close" : "Close campaign", "close"]] as const;
    expect(
      every((w) =>
        offers(w)
          // An escrow with nothing in it could be closed as well: the page offers to give it up, which takes no transaction.
          .filter(([label, step]) => (button(w.html.funder, label) === "on") !== (step === "deploy" || step === "fund" ? takes(w, step) : yes(w, step) && !(step === "close" && yes(w, "abandon"))))
          .map(([label, step]) => `"${label}" is ${button(w.html.funder, label)}, and the server says "${w.server[step]}"`)
          .join("; "),
      ),
    ).toEqual([]);
  });

  it("has a control on exactly the posts the server takes a step on", () => {
    expect(
      every((w) =>
        w.posts
          // The rewards of a founder-sealed campaign are the founder's to give: its funder only reads them.
          .filter((p) => control(w.html.funder, p) !== (!w.state.sealed && (approves(w, p) || yes(w, `release ${p.shortId}`))))
          .map((p) => `${p.went} has ${control(w.html.funder, p) ? "a" : "no"} control, and the server says "${w.server[`approve ${p.shortId}`]}" to approve, "${w.server[`release ${p.shortId}`]}" to release`)
          .join("; "),
      ),
    ).toEqual([]);
  });

  it("shows behind each filter of the board as many posts as the filter counts", () => {
    expect(
      every((w) => {
        if (!w.board) return isFunded(w) && "no board";
        const board = mount(SubmissionsBoard as unknown as (props: Props) => unknown, w.board);
        const filters = elements(board()).filter((p) => "aria-pressed" in p);
        const wrong = filters.flatMap((f) => {
          (f["onClick"] as () => void)();
          const shown = elements(board()).filter((p) => "onToggle" in p).length;
          return words(f["children"]).replace(/^\D+/, "") === String(shown) ? [] : [`${words(f["children"])} shows ${shown}`];
        });
        return filters.length === 6 ? wrong.join("; ") : `${filters.length} filters`;
      }),
    ).toEqual([]);
  });

  it("puts before the resolver exactly the returns the server accepts", () => {
    expect(every((w) => resolver.includes(`>${w.c.title}<`) !== yes(w, "return") && `the server says "${w.server["return"]}"`)).toEqual([]);
    expect(text(operator)).toContain(` remainders to return ${sum((w) => Number(yes(w, "return")))} `);
  });

  it("gives the reviewer the posts the server takes a decision on, and counts as many in the menu", async () => {
    const waiting = worlds.flatMap((w) => w.posts.filter((p) => !w.state.sealed && (p.went === "waiting" || p.went === "re-review")).map((p) => p.shortId)).sort();
    expect(worlds.flatMap((w) => w.posts.filter((p) => yes(w, `decide ${p.shortId}`)).map((p) => p.shortId)).sort()).toEqual(waiting);
    expect(queue.items.map((q) => q.shortId).sort()).toEqual(waiting);
    expect((await navCounts({ pubkey: REVIEWER, roles: new Set(["reviewer"]) }, conn)).review).toBe(waiting.length);
  });

  it("has the same figures on every page, and they are the true ones", () => {
    expect(
      every((w) => {
        const { state, c, html } = w;
        const over = state.deadline < 0;
        const never = isClosed(w) || isTooLate(w);
        const total = state.perPost ? 4 : 3;
        const paid = count(w, "paid", "part");
        const table = ["metrics", html.metrics, `${c.slug} ${w.posts.length} ${passes(w)} ${paid} ${usdc(w.paid)}`] as const;
        if (!isFunded(w)) {
          const sent = open(w) === "fund";
          const own = sent ? "sent and not recorded yet" : never ? "never funded" : "not in escrow yet";
          const visitors = sent ? "sent to escrow, not recorded yet" : never ? "never put in escrow" : "not in escrow yet";
          return missing(
            ["the page", html.funder, `Budget ${BUDGET} USDC, ${own}`],
            ["the list", html.list, `Amount ${BUDGET} USDC budget, ${own}`],
            ["the operator", html.operator, `${BUDGET} USDC · ${sent ? own : "not funded"}`],
            table,
            ["the visitor", html.visitor, `${BUDGET} USDC budget · ${visitors}`],
          );
        }
        const both = [table, ["the operator", html.operator, `${paid} of ${total} paid · ${BUDGET} USDC`]] as const;
        // Without a figure of the budget: the records count what is missing as still in the escrow.
        const lost = (isClosed(w) || open(w) === "close") && count(w, "outside");
        const unrecorded = lost ? `${lost} ${state.perPost ? "payout" : "prize"}${lost === 1 ? "" : "s"} not recorded` : null;
        if (isClosed(w)) {
          return missing(
            ...both,
            ["the page", html.funder, `Paid out ${usdc(w.paid)} USDC released to contributors Posts paid ${paid} of ${w.posts.length} submission`],
            ["the list", html.list, `Amount ${usdc(w.paid)} USDC paid out`],
            ["the visitor", html.visitor, `${paid} paid of ${total} · closed ${usdc(w.paid)} of ${BUDGET} USDC paid out`],
            ["the visitor", html.visitor, unrecorded ?? ""],
          );
        }
        const left = usdc(subAmounts(BUDGET, addAmounts(w.paid, w.elsewhere)));
        const started = count(w, "started", "delivered");
        const free = state.perPost ? Infinity : total - w.posts.filter((p) => p.place !== null).length;
        const toApprove = started + Math.min(approvable(w) - started, free);
        const toRelease = releasable(w);
        const toPay = toApprove + toRelease;
        const listed = toPay + unread(w);
        return missing(
          ...both,
          ["the page", html.funder, `Left of budget ${unread(w) > 0 ? usdc(w.held) : left} USDC of ${BUDGET} still in escrow Ready to pay ${toPay} ${toApprove} to approve · ${toRelease} to release`],
          ["the list", html.list, `Amount ${left} USDC left of ${BUDGET} Ready to pay ${listed} ready to pay`],
          // Without the role the list has no totals.
          ["the totals", html.list, state.noRole ? "" : `${left} USDC left in funded budgets ${listed === 1 ? "post" : "posts"} ready to pay ${listed} in review ${count(w, "waiting", "re-review")} USDC paid out ${usdc(w.paid)}`],
          ["the visitor", html.visitor, unrecorded ? `${paid} paid · no new posts ${unrecorded}` : `${left} of ${BUDGET} USDC ${over || state.funderBlocked || state.sent === "close" ? "still" : "left"} in escrow`],
        );
      }),
    ).toEqual([]);
  });

  it("adds up for the operator", () => {
    const paid = Number(worlds.reduce((s, w) => addAmounts(s, w.paid), "0")).toLocaleString("en-US");
    const [posts, passed, winners, funders] = [sum((w) => w.posts.length), sum(passes), sum((w) => count(w, "paid", "part")), sum((w) => Number(isFunded(w)))];
    expect(text(operator)).toContain(` ${worlds.length} campaigns `);
    expect(text(metrics)).toContain(` Contributors ${posts} Approved ${passed} Paid users ${winners} USDC paid ${paid} Funders ${funders} `);
  });

  it("says of a closed campaign where all of its money went", () => {
    expect(
      every((w) => {
        if (w.state.life !== "closed" && w.state.life !== "returned") return null;
        const story = part(w.html.funder, 'data-surface="yellow"', "</section>");
        const n = count(w, "paid", "part");
        const [settled, back] = [w.elsewhere === "0" ? null : `${usdc(w.elsewhere)} USDC`, nothing(w.held) ? null : `${usdc(w.held)} USDC`];
        const returned = w.state.life === "returned";
        const lost = count(w, "outside");
        const unknown = lost > 0 && `${lost} ${w.state.perPost ? "payout" : "prize"}${lost === 1 ? "" : "s"} not recorded`;
        const rest = [settled && `${settled} settled in a dispute`, unknown, back && (returned ? `${back} returned to the funder` : `${back} · remainder return pending`)].filter(Boolean).join(", ");
        return missing(
          ["the page", story, `Paid ${usdc(w.paid)} USDC in ${n} ${n === 1 ? "payout" : "payouts"}`],
          ["the page", story, settled ? `Settled ${settled} not to the contributor` : ""],
          ["the page", story, `Returned ${returned ? "Remainder to the funder" : back ? "Awaiting the resolver" : "Nothing left to return"}`],
          ["the visitor", w.html.visitor, isFunded(w) ? `The rest ${rest || "Nothing left over"}` : "Funded Never"],
        );
      }),
    ).toEqual([]);
  });

  it("carries the campaign's own dates", () => {
    expect(
      every(({ c, html }) => {
        const day = formatDateShort(c.closedAt ?? c.deadlineAt);
        return missing(["the page", html.funder, day], ["the list", html.list, day], ["the operator", html.operator, formatDateShort(c.deadlineAt)], ["the visitor", html.visitor, day]);
      }),
    ).toEqual([]);
  });

  it("counts one thing as one and many as many", () => {
    const one = "post|prize|winner|submission|payout|pass|place|reward|campaign|contributor|funder|remainder|wallet|decision|item";
    const many = "posts|prizes|winners|submissions|payouts|passes|places|rewards|campaigns|contributors|funders|remainders|wallets|decisions|items";
    const slip = new RegExp(`(?<![\\d.,#] ?)\\b(?:1 (?:${many})|(?:0|[2-9]|[1-9]\\d+) (?:${one}))\\b(?! pool)`, "g");
    const slips = (html: string) => [...text(html).matchAll(slip)].map((m) => `"${text(html).slice(Math.max(0, m.index - 30), m.index + 40)}"`);
    expect(every((w) => Object.entries(w.html).flatMap(([who, html]) => slips(html).map((s) => `${who} ${s}`)).join("; "))).toEqual([]);
    expect([queue.html, resolver].flatMap(slips)).toEqual([]);
  });

  it("shows nobody what is not theirs to see", () => {
    expect(
      every(({ c, posts, html }) => {
        const others = [html.funder, html.list, html.visitor].flatMap((page) => [...page.matchAll(/Contest \d+/g)].map(([title]) => title)).filter((title) => title !== c.title);
        // Why a wallet is blocked: its owner alone is told.
        const reasons = [html.funder, html.list].flatMap((page) => [...page.matchAll(/why (G[A-Z2-7]{55})/g)].map(([, wallet]) => wallet)).filter((wallet) => wallet !== c.funderPubkey);
        const inPublic = posts.flatMap((p) => [p.wallet, `note ${p.shortId}`]).filter((secret) => html.visitor.includes(secret));
        return [...others, ...reasons, ...inPublic, ...(html.visitor.includes("why G") ? ["a reason in public"] : [])].join("; ");
      }),
    ).toEqual([]);
    expect(`${resolver}${queue.html}`).not.toContain("why G");
  });

  it("gives no two parts of a page one name, as a screen reader lists them by it", () => {
    expect(every(({ html }) => [html.funder, html.list, html.visitor].flatMap(namedTwice).join(", "))).toEqual([]);
  });

  it("speaks of nothing still to come once the campaign is over", () => {
    expect(
      every((w) => {
        if (!isClosed(w)) return null;
        // The public page prints the same rules on every campaign.
        const said = Object.entries(w.html).map(([who, html]) => [who, text(html).replace("It is not a win yet.", "")] as const);
        return said.flatMap(([who, page]) => [...page.matchAll(/.{0,40}\b(?:yet|once funded|to approve|to release|awaiting your signature|Waits on Funder)\b.{0,20}/g)].map(([line]) => `${who} "${line}"`)).join("; ");
      }),
    ).toEqual([]);
  });

  it("promises no budget, prize or step once it can no longer be funded, to its funder or a visitor", () => {
    expect(
      every((w) => {
        // A budget that was sent can still turn out to be there, and before the deadline the campaign opens then.
        if (!isTooLate(w) || (open(w) === "fund" && w.state.deadline > 0)) return null;
        const pages = [w.html.funder, w.html.list, w.html.visitor].map(text).join(" | ");
        const hopes = [...pages.matchAll(/.{0,40}(?:not in escrow yet|given after the deadline|once funded|once the budget is in escrow|when funded|funded yet|Before you).{0,20}/g)].map(([line]) => `"${line}"`);
        // Only what was sent can still turn out to be done.
        const next = open(w) ? [] : [...text(w.html.funder).matchAll(/[\w ]+ \((?:current step|not yet)\)/g)].map(([line]) => `"${line}"`);
        return [...hopes, ...next].join("; ");
      }),
    ).toEqual([]);
  });
});
