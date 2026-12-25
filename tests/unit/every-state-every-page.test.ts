import { StrKey } from "@stellar/stellar-sdk";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { accounts, campaigns, decisions, escrowOps, payouts, profiles, roleGrants, submissions, xAccountLinks, xAccounts } from "@/db/schema";
import { makeTestDb } from "./db";
import { namedTwice } from "./drive";

/**
 * Every state a post and its campaign can get into, on every page that speaks
 * of them to a contributor or a visitor.
 *
 * A `Scene` is a campaign of its own: how it pays, how far it is, what became
 * of the viewer's post and of the others', and what gets in the way. `scenes`
 * makes all of them that the services can produce, `truth` says in one place
 * what holds in each, and the real pages are rendered for every one, beside
 * the answer of the server to the steps they offer. Each `rule` then reads
 * them all. `PLACES` and `VIEWERS` do the same for who looks at which campaign.
 *
 * A new state goes into `POSTS`, `TROUBLES`, `PLACES` or `VIEWERS`; the rules
 * then hold for it too, or say in which scene they do not.
 */

/* ───────────────────────────── the scenes ───────────────────────────── */

type Phase = "open" | "ended" | "closed";

/** What can become of a post: the row's status, its decisions, its payout, what its deletion on X did to the row, and when a campaign with prizes can have it. */
const POSTS = {
  "in review": { status: "pending", decided: [], phases: ["open", "ended"] },
  passed: { status: "decided", decided: ["PASS"], phases: ["open", "ended", "closed"] },
  failed: { status: "rejected", decided: ["FAIL"], phases: ["open", "ended", "closed"] },
  "in re-review": { status: "appealed", decided: ["FAIL"], phases: ["open", "ended"] },
  "passed on re-review": { status: "decided", decided: ["FAIL", "PASS"], phases: ["open", "ended", "closed"] },
  "failed twice": { status: "rejected", decided: ["FAIL", "FAIL"], phases: ["open", "ended", "closed"] },
  "given a place": { status: "decided", decided: ["PASS"], payout: "approved", phases: ["ended"] },
  paid: { status: "paid", decided: ["PASS"], payout: "released", phases: ["ended", "closed"] },
  "settled without pay": { status: "decided", decided: ["PASS"], payout: "failed", phases: ["ended", "closed"] },
  "never reviewed": { status: "rejected", decided: [], phases: ["closed"] },
  "deleted in review": { status: "rejected", decided: [], deleted: "gave its place back", phases: ["open", "ended", "closed"] },
  "deleted after the pass": { status: "rejected", decided: ["PASS"], deleted: "gave its place back", phases: ["open", "ended", "closed"] },
  "deleted after a fail": { status: "rejected", decided: ["FAIL"], deleted: "keeps its place", phases: ["open", "ended", "closed"] },
  "deleted with a place": { status: "decided", decided: ["PASS"], payout: "approved", deleted: "keeps its place", phases: ["ended"] },
  "deleted after payment": { status: "paid", decided: ["PASS"], payout: "released", deleted: "keeps its place", phases: ["ended", "closed"] },
  // The funder released it with another client, or its dispute was settled there, and nobody recorded the transaction.
  "paid without a record": { status: "decided", decided: ["PASS"], payout: "approved", phases: ["ended", "closed"] },
} satisfies Record<string, PostRow>;
interface PostRow {
  status: "pending" | "decided" | "appealed" | "paid" | "rejected";
  decided: ReadonlyArray<"PASS" | "FAIL">;
  payout?: "approved" | "released" | "failed";
  deleted?: "gave its place back" | "keeps its place";
  phases: readonly Phase[];
}
type Post = keyof typeof POSTS;
const rowOf = (post: Post): PostRow => POSTS[post];
/** A campaign that pays per post pays before its deadline too; prizes are given after it. */
const phasesOf = (post: Post, prizes: boolean): readonly Phase[] => (prizes || !rowOf(post).payout ? rowOf(post).phases : ["open", ...rowOf(post).phases]);

/** What gets in the way: the operator blocked a wallet, X does not show the viewer's post (a protected account), or the funder's close went out and nobody knows yet whether it landed. */
const TROUBLES = ["none", "my wallet is blocked", "the funder is blocked", "a blocked wallet had my X account", "X hides my post", "a close is not recorded"] as const;
type Trouble = (typeof TROUBLES)[number];

interface Scene {
  /** Prizes by place, or the same reward for every approved post, as the campaigns from before the prizes have it. */
  prizes: boolean;
  phase: Phase;
  mine: Post | null;
  others: readonly Post[];
  trouble: Trouble;
}

/** Two places: enough for one given and one free, and for all given. */
const PRIZES = ["50", "30"];
const budgetOf = (s: Scene) => (s.prizes ? 80 : 100);

const OTHERS: Record<Phase, ReadonlyArray<readonly Post[]>> = {
  open: [[], ["passed", "in review"]],
  ended: [[], ["in review"], ["in re-review"], ["passed"], ["given a place"], ["paid", "paid"], ["settled without pay", "settled without pay"]],
  closed: [[], ["paid"], ["paid", "paid"], ["paid without a record"]],
};

/** Every post of the campaign, the viewer's first. */
const postsOf = (s: Scene): Post[] => [s.mine, ...s.others].filter((post) => post !== null);
const holdsPlace = (post: Post) => rowOf(post).payout !== undefined;
const inReview = (post: Post) => post === "in review" || post === "in re-review";
/** It passed, and nothing was decided about paying it. */
const isPass = (post: Post) => post === "passed" || post === "passed on re-review";
const placesGiven = (s: Scene) => postsOf(s).filter(holdsPlace).length;

/** A payout that is given and still to be signed for. */
const waitsForSignature = (post: Post) => rowOf(post).payout === "approved" && post !== "paid without a record";

/** What a close waits for (`closeBlocker`): the reviews, the payouts that are given, and before the deadline the posts of a campaign with prizes. */
const closable = (s: Scene) => s.phase !== "closed" && !postsOf(s).some((post) => inReview(post) || waitsForSignature(post)) && !(s.prizes && s.phase === "open" && postsOf(s).length > 0);

/** Only what the services can produce: no more places than prizes, and none given beside a first review (`approveWinners`). */
function possible(s: Scene): boolean {
  if (placesGiven(s) > PRIZES.length) return false;
  if (placesGiven(s) > 0 && postsOf(s).includes("in review")) return false;
  if (s.trouble === "X hides my post" && (s.mine === null || rowOf(s.mine).deleted)) return false;
  // Until the close a page of the campaign only knows of it by reading the escrow, which the funder's own does.
  if (postsOf(s).includes("paid without a record") && s.phase !== "closed" && s.trouble !== "a close is not recorded") return false;
  if (s.trouble === "a close is not recorded") return closable(s);
  // One set of other posts is enough to see what a block does, and what a reward per post changes.
  return (s.prizes && s.trouble === "none") || s.others === OTHERS[s.phase][0];
}

const scenes: Scene[] = [true, false].flatMap((prizes) =>
  (["open", "ended", "closed"] as const).flatMap((phase) =>
    [null, ...(Object.keys(POSTS) as Post[]).filter((post) => phasesOf(post, prizes).includes(phase))].flatMap((mine) =>
      OTHERS[phase].flatMap((others) => TROUBLES.map((trouble) => ({ prizes, phase, mine, others, trouble })).filter(possible)),
    ),
  ),
);

/* ───────────────────────────── what is true in a scene ───────────────────────────── */

type WaitsFor = "its review" | "the other reviews" | "the deadline" | "the funder's pick" | "the funder's signature" | "the end of a block" | "the close";

interface Truth {
  /** What has to happen before anything more can come of the viewer's post. Null: nothing more comes of it. */
  waitsFor: WaitsFor | null;
  /** X has to show the post again before that can happen. */
  needsX: boolean;
  mayEnter: boolean;
  mayAskAgain: boolean;
  /** The funder can give somebody a prize now. */
  mayPick: boolean;
  /** What the campaign's next payout, to whomever, waits for. Null: there will be none. */
  payoutAfter: "the funder's signature" | "the end of a block" | "the funder's pick" | "the first pass" | null;
}

function truth(s: Scene): Truth {
  const { phase, mine, trouble } = s;
  const blocked = trouble === "my wallet is blocked" || trouble === "the funder is blocked";
  const closing = trouble === "a close is not recorded";
  const placesLeft = phase !== "closed" && !(s.prizes && phase === "ended" && placesGiven(s) >= PRIZES.length);
  let waitsFor: WaitsFor | null = null;
  if (mine && inReview(mine)) waitsFor = "its review";
  else if (mine && waitsForSignature(mine)) waitsFor = "the funder's signature";
  else if (mine && isPass(mine) && placesLeft) {
    if (blocked) waitsFor = "the end of a block";
    else if (closing) waitsFor = "the close";
    else if (!s.prizes) waitsFor = "the funder's signature";
    else if (phase === "open") waitsFor = "the deadline";
    else waitsFor = s.others.some(inReview) ? "the other reviews" : "the funder's pick";
  }
  const mayAskAgain = mine === "failed" && phase !== "closed" && !closing && trouble !== "my wallet is blocked";

  // A pass whose own wallet is blocked holds nothing up: the funder picks among the others.
  const passes = (trouble === "my wallet is blocked" ? s.others : postsOf(s)).filter(isPass).length;
  const reviews = postsOf(s).filter(inReview).length;
  let payoutAfter: Truth["payoutAfter"] = null;
  if (postsOf(s).some(waitsForSignature)) payoutAfter = "the funder's signature";
  else if (placesLeft && !closing && (phase === "open" || passes + reviews > 0)) {
    if (trouble === "the funder is blocked") payoutAfter = "the end of a block";
    else payoutAfter = s.prizes ? "the funder's pick" : "the first pass";
  }
  return {
    waitsFor,
    // A payout that is there is released without asking X again.
    needsX: trouble === "X hides my post" && (mayAskAgain || (waitsFor !== null && mine !== null && !holdsPlace(mine))),
    mayEnter: phase === "open" && !blocked && !closing && trouble !== "a blocked wallet had my X account" && (mine === null || rowOf(mine).deleted === "gave its place back"),
    mayAskAgain,
    mayPick: s.prizes && phase === "ended" && placesLeft && passes > 0 && reviews === 0 && !closing && trouble !== "the funder is blocked",
    payoutAfter,
  };
}

/* ───────────────────────────── the world ───────────────────────────── */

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

const { default: CampaignPage, generateMetadata } = await import("@/app/(public)/c/[slug]/page");
const { default: HomePage } = await import("@/app/(public)/page");
const { default: ExplorePage } = await import("@/app/(public)/explore/page");
const { default: PublicProfilePage } = await import("@/app/(public)/u/[pubkey]/page");
const { default: ProfilePage } = await import("@/app/(workspace)/profile/page");
const { encodeSession } = await import("@/lib/session");
const { requestAppeal } = await import("@/services/review");
const { createSubmission } = await import("@/services/submission");

const DAY = 86_400_000;
const at = (days: number) => new Date(Date.now() + days * DAY);
let count = 0;
const next = () => ++count;
/** A wallet's address, a new one each time. */
const wallet = () => {
  const raw = Buffer.alloc(32, 7);
  raw.writeUInt32BE(next());
  return StrKey.encodeEd25519PublicKey(raw);
};
const hash = (n: number) => n.toString(16).padStart(64, "0");
const signIn = (pubkey: string | null) => {
  world.jar = pubkey ? new Map([["pw_session", encodeSession(pubkey)]]) : new Map();
};

/** What nobody but its owner, or nobody at all, may read on these pages. */
const SECRET = { reason: "REASON-OF-THE-BLOCK", telegram: "secret_telegram", city: "Secretville" };

const RESOLVER = wallet();
const rows = {
  campaigns: [] as Array<typeof campaigns.$inferInsert>,
  submissions: [] as Array<typeof submissions.$inferInsert>,
  decisions: [] as Array<typeof decisions.$inferInsert>,
  payouts: [] as Array<typeof payouts.$inferInsert>,
  escrowOps: [] as Array<typeof escrowOps.$inferInsert>,
  profiles: [] as Array<typeof profiles.$inferInsert>,
  xAccounts: [] as Array<typeof xAccounts.$inferInsert>,
  xAccountLinks: [] as Array<typeof xAccountLinks.$inferInsert>,
  accounts: [] as Array<typeof accounts.$inferInsert>,
  roleGrants: [] as Array<typeof roleGrants.$inferInsert>,
};

const block = (pubkey: string) => rows.accounts.push({ pubkey, blockedAt: at(-0.1), blockedReason: SECRET.reason, blockedBy: "G_OPS" });
/** The X account was connected to another wallet once, and that one is blocked. */
function blockFormerHolder(xUserId: string): void {
  const former = wallet();
  rows.xAccountLinks.push({ id: `xln_${next()}`, pubkey: former, xUserId, linkedAt: at(-9), unlinkedAt: at(-5) });
  block(former);
}

function addCampaign(funder: string, over: Partial<typeof campaigns.$inferInsert> = {}): { id: string; slug: string } {
  const n = next();
  const id = `cmp_${n}`;
  const slug = `bounty-${n}`;
  rows.campaigns.push({
    id,
    slug,
    title: `Bounty ${n}`,
    brief: "Try the product and post about it.",
    rewardAmount: PRIZES[0] as string,
    prizes: PRIZES,
    budget: "80",
    deadlineAt: at(2),
    fundedAt: at(-3),
    escrowContractId: `C${String(n).padStart(55, "A")}`,
    funderPubkey: funder,
    disputeResolverPubkey: RESOLVER,
    ...over,
  });
  return { id, slug };
}

/** The rows the services leave behind for `post`. `place`: the one its payout holds, null where the campaign pays per post. */
function addPost(campaignId: string, post: Post, author: string, place: number | null = null, over: Partial<typeof submissions.$inferInsert> = {}): string {
  const n = next();
  const { status, decided, payout, deleted } = rowOf(post);
  const id = `sub_${n}`;
  const postId = `2064240374379${String(n).padStart(6, "0")}`;
  rows.submissions.push({
    id,
    shortId: `s${n}`,
    campaignId,
    contributorPubkey: author,
    workUrl: `https://x.com/i/status/${postId}`,
    postId,
    xUserId: `9${n}`,
    status,
    submittedAt: at(-2),
    ...(deleted ? { postRemovedAt: at(-0.2) } : {}),
    ...(deleted === "gave its place back" ? { withdrawnAt: at(-0.2) } : {}),
    ...over,
  });
  for (const [i, outcome] of decided.entries()) {
    rows.decisions.push({
      id: `dec_${n}_${i}`,
      submissionId: id,
      reviewerPubkey: "G_REVIEWER",
      outcome,
      reasonCode: outcome === "PASS" ? "R00_PASS" : "R03_TASK",
      signals: {},
      note: "a note",
      appealOf: i > 0 ? `dec_${n}_${i - 1}` : null,
      canonicalJson: "{}",
      decisionHash: `h${n}_${i}`,
      ledgerKey: `pw:${n}_${i}`,
      txHash: hash(n * 10 + i),
      decidedAt: at(-1.5 + i / 10),
    });
  }
  if (payout) {
    const milestoneIndex = place ?? 1;
    const amount = PRIZES[milestoneIndex - 1] as string;
    rows.payouts.push({ id: `pay_${n}`, submissionId: id, place, milestoneIndex, amount, status: payout, ...(payout === "released" ? { releaseTxHash: hash(n * 10 + 5), releasedAt: at(-0.3) } : {}) });
    if (payout === "failed") rows.escrowOps.push({ id: `op_${n}`, campaignId, kind: "resolve", idempotencyKey: `resolve-${n}`, status: "confirmed", txHash: hash(n * 10 + 6), payload: { milestoneIndex, elsewhere: amount } });
  }
  return id;
}

const PHASES: Record<Phase, Partial<typeof campaigns.$inferInsert>> = {
  open: { deadlineAt: at(2) },
  ended: { deadlineAt: at(-1) },
  closed: { deadlineAt: at(-1), closedAt: at(-0.05) },
};

/** What a reader sees of some HTML: tags out, entities back, spaces collapsed. */
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;|&rsquo;|’/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .replace(/ ([.,])/g, "$1");
/** The words from the first `from` on, up to the next `to`. */
const between = (html: string, from: string, to: string) => {
  const start = html.indexOf(from);
  if (start < 0) return "";
  const end = html.indexOf(to, start);
  return words(html.slice(start, end < 0 ? undefined : end));
};
const html = async (page: Promise<unknown>) => renderToStaticMarkup((await page) as ReactElement);

interface CampaignSeen {
  whole: string;
  /** Above the paper: the title, the stage, the prizes and the big button. */
  hero: string;
  /** The black ticket down to its figures: the date, the tally, and what it says to this viewer. */
  panel: string;
  /** The black ticket whole. */
  ticket: string;
  /** The yellow section at the foot. */
  paidOut: string;
  share: string;
  namedTwice: string[];
}
async function campaignAs(viewer: string | null, slug: string): Promise<CampaignSeen> {
  signIn(viewer);
  const params = Promise.resolve({ slug });
  const page = await html(CampaignPage({ params, searchParams: Promise.resolve({}) }));
  const aside = page.slice(page.indexOf("<aside"), page.indexOf("</aside>"));
  return {
    whole: words(page),
    hero: between(page, "<section", 'data-surface="paper"'),
    panel: between(aside, "<aside", "<dl"),
    ticket: words(aside),
    paidOut: between(page, "Released from this escrow", "</section>"),
    share: (await generateMetadata({ params })).description ?? "",
    namedTwice: namedTwice(page),
  };
}

interface Seen {
  name: string;
  scene: Scene;
  truth: Truth;
  strangers: string[];
  campaign: CampaignSeen;
  /** The row in Account › My submissions, empty without one. */
  list: string;
  /** Account › Overview, and the public page as a stranger gets it: only an approved post is on them, and a blocked wallet has no public page. */
  overview: string;
  profile: string;
  /** The campaign's card in the funder's own account, read once for every scene without a post of the viewer's. */
  funders: string;
  /** The campaign's card on the home page and on /explore. */
  cards: { home: string; explore: string };
  /** Null when the server took the step, else why it refused. */
  refused: { entry: string | null; reReview: string | null };
}
const seen: Seen[] = [];

const refusal = async (step: Promise<unknown>): Promise<string | null> =>
  step.then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
const enter = (slug: string, who: string, xUserId: string) =>
  refusal(
    createSubmission({ campaignSlug: slug, workUrl: `https://x.com/i/status/2064240374380${String(next()).padStart(6, "0")}` }, { pubkey: who }, world.conn as never, async () => true, async () => null, async () => ({
      found: true,
      authorId: xUserId,
      latestId: null,
    })),
  );

/* Who looks, on a campaign of every kind, without a post of their own. */

/** `open`: it takes posts. `listed`: on the home page, on /explore and for search engines, not by its link alone. */
interface Place {
  over: Partial<typeof campaigns.$inferInsert>;
  open: boolean;
  listed: boolean;
}
const PLACES: Record<string, Place> = {
  "a draft": { over: { fundedAt: null, escrowContractId: null }, open: false, listed: false },
  "a deployed escrow without its budget": { over: { fundedAt: null }, open: false, listed: false },
  "a draft past its deadline": { over: { fundedAt: null, escrowContractId: null, deadlineAt: at(-1) }, open: false, listed: false },
  "a campaign given up before its budget went in": { over: { fundedAt: null, closedAt: at(-0.1) }, open: false, listed: false },
  "an open campaign": { over: {}, open: true, listed: true },
  "an open campaign off the lists": { over: { unlistedAt: at(-1) }, open: true, listed: false },
  "an open campaign in its last minutes": { over: { deadlineAt: at(0.002) }, open: true, listed: true },
  "an open campaign with a sealed review": { over: { founderSealedReview: true }, open: true, listed: true },
  "an ended campaign": { over: PHASES.ended, open: false, listed: true },
  "a closed campaign": { over: PHASES.closed, open: false, listed: true },
};

const ASK = "If you think this is a mistake, write to @proofworkapp on X\\.";
/** Who may not submit to an open campaign, and why, as its page tells them. Null: may. */
const VIEWERS = {
  "somebody with an X account": null,
  "an operator": null,
  "a reviewer of another campaign": null,
  "somebody without an X account": /You can submit once it is connected/,
  "the campaign's funder": /This wallet funds this campaign/,
  "the campaign's dispute resolver": /This wallet signs for this campaign's escrow/,
  "a reviewer": /This wallet reviews posts on Proofwork/,
  "a reviewer of this campaign": /This wallet reviews posts on Proofwork/,
  "a blocked wallet": new RegExp(`This wallet is blocked, so it cannot submit.* ${ASK}`),
  "somebody whose X account entered from another wallet": /already entered this campaign from another wallet/,
  "somebody whose X account a blocked wallet had": new RegExp(`X account connected to this wallet cannot enter campaigns here\\. ${ASK}`),
} satisfies Record<string, RegExp | null>;
type Viewer = keyof typeof VIEWERS;

interface Visit {
  name: string;
  viewer: Viewer;
  open: boolean;
  campaign: CampaignSeen;
  refused: string | null;
}
const visits: Visit[] = [];
/** The same campaigns as a visitor without a sign-in finds them. */
const signedOut: Array<Pick<Place, "listed"> & { name: string; funded: boolean; campaign: CampaignSeen; onHome: boolean; onExplore: boolean; indexed: boolean }> = [];

beforeAll(async () => {
  const { db: conn } = await makeTestDb();
  world.conn = conn;

  const staged = scenes.map((scene) => {
    const [me, funder] = [wallet(), wallet()];
    const { id, slug } = addCampaign(funder, { ...PHASES[scene.phase], ...(scene.prizes ? {} : { prizes: null, budget: "100" }) });
    rows.profiles.push({ pubkey: me, displayName: "Deniz", telegram: SECRET.telegram, city: SECRET.city, country: "TR" });
    const x = `8${next()}`;
    rows.xAccounts.push({ pubkey: me, xUserId: x });
    const post = scene.mine ? addPost(id, scene.mine, me, scene.prizes ? 1 : null, scene.trouble === "X hides my post" ? { postHiddenAt: at(-0.1) } : {}) : null;
    let given = scene.mine && holdsPlace(scene.mine) ? 1 : 0;
    const strangers = scene.others.map((other) => {
      const author = wallet();
      addPost(id, other, author, holdsPlace(other) ? ++given : null);
      return author;
    });
    if (scene.trouble === "my wallet is blocked") block(me);
    if (scene.trouble === "the funder is blocked") block(funder);
    if (scene.trouble === "a blocked wallet had my X account") blockFormerHolder(x);
    if (scene.trouble === "a close is not recorded") rows.escrowOps.push({ id: `op_${next()}`, campaignId: id, kind: "dispute", idempotencyKey: `close-${id}`, status: "submitted", payload: {}, updatedAt: at(-0.1) });
    return { scene, me, x, funder, slug, post, strangers };
  });

  const looked = Object.entries(PLACES).map(([name, place]) => {
    const funder = wallet();
    const { id, slug } = addCampaign(funder, place.over);
    const people = (Object.keys(VIEWERS) as Viewer[]).map((viewer) => {
      const who = viewer === "the campaign's funder" ? funder : viewer === "the campaign's dispute resolver" ? RESOLVER : wallet();
      const x = `7${next()}`;
      if (viewer !== "somebody without an X account" && who !== RESOLVER) rows.xAccounts.push({ pubkey: who, xUserId: x });
      if (viewer === "an operator") rows.roleGrants.push({ pubkey: who, role: "ops" });
      if (viewer === "a reviewer") rows.roleGrants.push({ pubkey: who, role: "reviewer" });
      if (viewer === "a reviewer of this campaign") rows.roleGrants.push({ pubkey: who, role: "reviewer", campaignId: id });
      if (viewer === "a reviewer of another campaign") rows.roleGrants.push({ pubkey: who, role: "reviewer", campaignId: rows.campaigns[0]!.id });
      if (viewer === "a blocked wallet") block(who);
      if (viewer === "somebody whose X account a blocked wallet had") blockFormerHolder(x);
      if (viewer === "somebody whose X account entered from another wallet" && place.open) addPost(id, "failed twice", wallet(), null, { xUserId: x });
      return { viewer, who, x };
    });
    return { name, place, slug, people };
  });

  await conn.insert(campaigns).values(rows.campaigns);
  await conn.insert(submissions).values(rows.submissions);
  await conn.insert(decisions).values(rows.decisions);
  await conn.insert(payouts).values(rows.payouts);
  await conn.insert(escrowOps).values(rows.escrowOps);
  await conn.insert(profiles).values(rows.profiles);
  await conn.insert(xAccounts).values(rows.xAccounts);
  await conn.insert(xAccountLinks).values(rows.xAccountLinks);
  await conn.insert(accounts).values(rows.accounts);
  await conn.insert(roleGrants).values(rows.roleGrants);

  signIn(null);
  const home = await html(HomePage());
  const explore = await html(ExplorePage({ searchParams: Promise.resolve({}) }));
  /** A campaign's card on a page, "" when it has none there. */
  const card = (page: string, slug: string) => between(page.split(`href="/c/${slug}" class="relative`)[1] ?? "", "<span", "</a>");

  for (const { scene, me, x, funder, slug, post, strangers } of staged) {
    const campaign = await campaignAs(me, slug);
    const list = scene.mine ? between(await html(ProfilePage({ searchParams: Promise.resolve({ tab: "submissions" }) })), 'aria-label="Submissions"', "</ul>") : "";
    const shown = scene.mine !== null && ["decided", "paid"].includes(rowOf(scene.mine).status);
    const overview = shown ? words(await html(ProfilePage({ searchParams: Promise.resolve({}) }))) : "";
    signIn(null);
    const profile = shown && scene.trouble !== "my wallet is blocked" ? words(await html(PublicProfilePage({ params: Promise.resolve({ pubkey: me }) }))) : "";
    signIn(funder);
    const funders = scene.mine === null ? between(await html(ProfilePage({ searchParams: Promise.resolve({}) })), 'aria-label="Campaigns funded"', "</ul>") : "";
    seen.push({
      name: `${scene.prizes ? "" : "per post, "}${scene.phase}, my post: ${scene.mine ?? "none"}, others: ${scene.others.join(" + ") || "none"}${scene.trouble === "none" ? "" : `, ${scene.trouble}`}`,
      scene,
      truth: truth(scene),
      strangers,
      campaign,
      list,
      overview,
      profile,
      funders,
      cards: { home: card(home, slug), explore: card(explore, slug) },
      refused: { entry: await enter(slug, me, x), reReview: post ? await refusal(requestAppeal(post, { pubkey: me }, conn)) : "no post" },
    });
  }

  for (const { name, place, slug, people } of looked) {
    signedOut.push({
      name,
      listed: place.listed,
      funded: place.over.fundedAt !== null,
      campaign: await campaignAs(null, slug),
      onHome: card(home, slug) !== "",
      onExplore: card(explore, slug) !== "",
      indexed: (await generateMetadata({ params: Promise.resolve({ slug }) })).robots === undefined,
    });
    for (const { viewer, who, x } of people) {
      visits.push({ name: `${viewer} on ${name}`, viewer, open: place.open, campaign: await campaignAs(who, slug), refused: await enter(slug, who, x) });
    }
  }
}, 120_000);

/* ───────────────────────────── the rules ───────────────────────────── */

const counted: Array<{ says: string; scenes: () => number }> = [];

/** One test over every scene `of` picks out of `all`: `wrong` says what is wrong in one, or nothing. */
function rule<S extends { name: string }>(says: string, all: () => S[], of: (s: S) => boolean, wrong: (s: S) => string | false | null | undefined): void {
  it(says, () => expect(all().filter(of).flatMap((s) => (wrong(s) ? [`${s.name}: ${String(wrong(s))}`] : []))).toEqual([]));
  counted.push({ says, scenes: () => all().filter(of).length });
}
const inScenes = (says: string, of: (s: Seen) => boolean, wrong: (s: Seen) => string | false | null | undefined) => rule(says, () => seen, of, wrong);
const inVisits = (says: string, of: (v: Visit) => boolean, wrong: (v: Visit) => string | false | null | undefined) => rule(says, () => visits, of, wrong);
const lacks = (text: string, what: RegExp) => (what.test(text) ? null : `lacks ${String(what)} in "${text.slice(0, 700)}"`);
const has = (text: string, what: RegExp) => (what.test(text) ? `has ${String(what)}` : null);
/** `what` stands in `text` exactly when `there`. */
const only = (there: boolean, text: string, what: RegExp) => (there ? lacks(text, what) : has(text, what));

/** A waiting post's next event, as the ticket and My submissions name it. */
const WAITS: Record<WaitsFor, { panel: RegExp; list: RegExp }> = {
  "its review": { panel: /Waiting for review\. Every post is read by a person\.|A person will look again\./, list: /In review/ },
  "the other reviews": { panel: /Your post is eligible\. The funder picks the winners once every post is reviewed\./, list: /Eligible for a prize/ },
  "the deadline": { panel: /Your post is eligible\. The funder picks the winners after the deadline\./, list: /The funder picks the winners after the deadline\./ },
  "the funder's pick": { panel: /The funder is picking the winners among the passes\./, list: /Eligible for a prize/ },
  "the funder's signature": { panel: /Released from escrow to your wallet once the funder signs\./, list: /Payout not released yet/ },
  "the end of a block": {
    panel: /This wallet is blocked, so its post cannot be (given a prize|paid)\.|nothing new can be paid from this campaign while that lasts\./,
    list: /This wallet is blocked, so its post cannot be (given a prize|paid)\.|nothing new can be paid from this campaign while that lasts\./,
  },
  "the close": { panel: /The funder is closing this campaign, so (no new prize is given|nothing new is paid from it)\./, list: /The funder is closing this campaign, so (no new prize is given|nothing new is paid from it)\./ },
};
const PROMISE = /funder picks|is picking|can pick it|once the funder signs|Waiting for review|will look again|Eligible for a prize|not released yet/i;
const COME_BACK = /For the result, come back here/;
const NOT_VISIBLE = /Post not visible on X \(protected or suspended account\)\. It cannot (pass a review|be given a prize|be paid) until X shows it again\./;
const ON_HOLD = /On hold: nothing new can be paid now/;
const UNRECORDED = /(Won 1st place|Passed|Paid) .*Already released or settled on the escrow, and the transaction is not recorded here\. If nothing reached your wallet, write to @proofworkapp on X\./;

describe("what is said about the viewer's own post", () => {
  inScenes(
    "a post that waits says what for, in the ticket and in My submissions",
    (s) => s.truth.waitsFor !== null,
    (s) => s.truth.waitsFor && (lacks(s.campaign.panel, WAITS[s.truth.waitsFor].panel) ?? lacks(s.list, WAITS[s.truth.waitsFor].list)),
  );
  inScenes(
    "a post that waits for nothing is promised nothing",
    (s) => s.scene.mine !== null && s.truth.waitsFor === null,
    (s) => has(s.campaign.panel, PROMISE) ?? has(s.list, PROMISE) ?? has(s.overview, PROMISE) ?? has(s.profile, PROMISE),
  );
  inScenes(
    "its author is asked to come back for the result only while one is to come, and from a blocked wallet only for a payout it was given",
    (s) => s.scene.mine !== null,
    (s) => {
      const toCome = s.truth.waitsFor !== null && (s.scene.trouble !== "my wallet is blocked" || s.truth.waitsFor === "the funder's signature");
      return only(toCome, s.campaign.panel, COME_BACK);
    },
  );
  inScenes(
    "the end of a post is told alike in the ticket, My submissions, the account and on the public page",
    (s) => s.scene.trouble === "none" && s.scene.mine !== null && s.truth.waitsFor === null,
    (s) => {
      const post = s.scene.mine as Post;
      const told = (panel: RegExp, list: RegExp, account?: RegExp) => lacks(s.campaign.panel, panel) ?? lacks(s.list, list) ?? (account && (lacks(s.overview, account) ?? lacks(s.profile, account)));
      if (post === "paid without a record") return told(UNRECORDED, UNRECORDED, /Released or settled on the escrow, not recorded here/);
      if (post === "settled without pay") return told(/(1st place · )?Not paid/, /Not paid/, /Not paid: settled in a dispute/);
      if (post === "never reviewed") return told(/Closed unreviewed/, /Closed unreviewed/);
      if (rowOf(post).deleted) return told(/Your post was removed from X on/, /Post removed from X/);
      if (rowOf(post).decided.at(-1) === "FAIL") return told(/ · FAIL/, /Not passed/);
      if (post === "paid") return null;
      return s.scene.prizes ? told(/Not selected/, /Not selected/, /Passed review, no prize/) : told(/closed without paying this post/, /Closed unpaid/, /closed without paying this post/);
    },
  );
  inScenes(
    "what was paid is what arrived, after the 0.3% fee",
    (s) => s.scene.mine === "paid",
    (s) =>
      lacks(s.campaign.panel, /(Won 1st place|Paid) · 50 USDC released \(done\) 49\.85 USDC reached your wallet/) ??
      lacks(s.list, /Paid( · 1st place)? \+49\.85 USDC/) ??
      lacks(s.overview, /\+49\.85 USDC/) ??
      (s.profile === "" ? null : lacks(s.profile, /Earned on Proofwork \+ ?49\.85 USDC/)),
  );
  inScenes(
    "a post X hides is said to wait for X exactly where it does, in the ticket and in My submissions",
    (s) => s.scene.trouble === "X hides my post",
    (s) => only(s.truth.needsX, s.campaign.panel, NOT_VISIBLE) ?? only(s.truth.needsX, s.list, NOT_VISIBLE),
  );
  inScenes(
    "a pass that a block or a close holds up is on hold in the account and on the public page",
    (s) => s.overview !== "",
    (s) => {
      const held = s.truth.waitsFor === "the end of a block" || s.truth.waitsFor === "the close";
      return only(held, s.overview, ON_HOLD) ?? (s.profile === "" ? null : only(held, s.profile, ON_HOLD));
    },
  );
});

describe("the steps a page offers are the ones the server takes", () => {
  /** The form in the ticket stands open. */
  const form = (there: boolean, c: CampaignSeen) => only(there, c.panel, /Submit (your|a new) post .*X account connected/);
  /** What leads to it: the big button at the top and the bar at a phone's foot. */
  const buttons = (there: boolean, c: CampaignSeen) => only(there, c.hero, /Submit your post/) ?? only(there, c.whole.slice(-60), /(Submit your post|Connect X to submit) · \S+ USDC( pool)? ↓/);

  inScenes(
    "a post can be submitted exactly where the form stands open and the buttons lead to it",
    () => true,
    (s) => ((s.refused.entry === null) !== s.truth.mayEnter ? `the server says ${String(s.refused.entry)}` : (form(s.truth.mayEnter, s.campaign) ?? buttons(s.truth.mayEnter, s.campaign))),
  );
  inScenes(
    "a re-review can be asked exactly where it is offered",
    (s) => s.scene.mine !== null,
    (s) => {
      if ((s.refused.reReview === null) !== s.truth.mayAskAgain) return `the server says ${String(s.refused.reReview)}`;
      return only(s.truth.mayAskAgain, s.campaign.panel, /Request a re-review/) ?? only(s.truth.mayAskAgain, s.list, /You can ask for one re-review/);
    },
  );
  inVisits(
    "whoever may submit finds the form, and whoever may not reads why",
    (v) => v.open,
    (v) => {
      const why: RegExp | null = VIEWERS[v.viewer];
      const may = why === null;
      if ((v.refused === null) !== may) return `the server says ${String(v.refused)}`;
      // Connecting X comes first in the same steps, so the buttons lead there too.
      return (why && lacks(v.campaign.panel, why)) ?? form(may, v.campaign) ?? buttons(may || v.viewer === "somebody without an X account", v.campaign);
    },
  );
  inVisits(
    "a campaign that takes no posts has no form for anybody",
    (v) => !v.open,
    (v) => (v.refused === null ? "the server took it" : (has(v.campaign.whole, /Submit (your|a new) post/) ?? buttons(false, v.campaign))),
  );
  rule(
    "a visitor who is not signed in is asked for a wallet where a post could be submitted or looked up",
    () => signedOut,
    () => true,
    (v) => only(v.funded, v.campaign.panel, /Connect a Stellar wallet|Submitted a post here\? Connect your wallet/),
  );
});

describe("what is said about the campaign", () => {
  const stage = (s: Scene) => (s.phase === "open" ? (["the funder is blocked", "a close is not recorded"].includes(s.trouble) ? "Not taking posts" : "Open") : s.phase === "ended" ? "Deadline passed" : "Closed");
  const SHARED: Record<string, RegExp> = {
    Open: /reviewed by a person, paid from escrow on Stellar\.$/,
    "Not taking posts": /reviewed by a person\. Not taking posts right now\.$/,
    "Deadline passed": /reviewed by a person\. The deadline has passed\.$/,
    Closed: /reviewed by a person\. This campaign is closed\.$/,
  };
  const paid = (s: Scene) => postsOf(s).filter((post) => rowOf(post).payout === "released").length;
  /** By the place each payout holds: the viewer's is the 1st, the others follow. */
  const sum = (s: Scene, status: PostRow["payout"]) => postsOf(s).filter(holdsPlace).reduce((total, post, i) => total + (rowOf(post).payout === status ? Number(PRIZES[i]) : 0), 0);
  const missing = (s: Scene) => postsOf(s).filter((post) => post === "paid without a record").length;
  const leftOf = (s: Scene) => budgetOf(s) - sum(s, "released") - sum(s, "failed");

  inScenes(
    "its page, its shared link, its cards and its funder's account name one stage",
    () => true,
    (s) => {
      const word = stage(s.scene);
      const onCard = word === "Open" ? /closes in .* Do this bounty/ : new RegExp(`^ ?(\\S+ )?${word} .* ${word} · `);
      return (
        lacks(s.campaign.hero, new RegExp(`All bounties ${word} `)) ??
        lacks(s.campaign.share, SHARED[word] as RegExp) ??
        lacks(s.cards.home, onCard) ??
        lacks(s.cards.explore, onCard) ??
        (s.funders === "" ? null : lacks(s.funders, new RegExp(` ${word} Bounty `)))
      );
    },
  );
  inScenes("on a card the date of a stopped campaign is called its deadline", (s) => stage(s.scene) === "Not taking posts", (s) => lacks(s.cards.home, /Not taking posts · deadline/) ?? lacks(s.cards.explore, /Not taking posts · deadline/));
  inScenes(
    "its page and its cards count the same posts and prizes",
    () => true,
    (s) => {
      const n = postsOf(s.scene).length;
      const card = new RegExp(`${paid(s.scene)} of 2 ${s.scene.prizes ? "prizes " : ""}paid ${n} posts? in`);
      return lacks(s.campaign.hero, new RegExp(` ${n} submissions? `)) ?? lacks(s.campaign.hero, new RegExp(`${paid(s.scene)} paid`)) ?? lacks(s.cards.home, card) ?? lacks(s.cards.explore, card);
    },
  );
  inScenes(
    "its figures add up: the budget is what was paid, what went elsewhere and what is left",
    (s) => s.scene.phase !== "open",
    (s) => {
      const left = leftOf(s.scene);
      // What a close on its way will find is not known: the records still have the prize in the escrow.
      if (s.scene.phase !== "closed" && missing(s.scene) > 0) return lacks(s.campaign.ticket, /In escrow 1 (prize|payout) not recorded\. What is left goes back to the funder when they close\./);
      const rest = s.scene.phase === "closed" ? (left > 0 ? `${left} USDC · remainder return pending` : "(Nothing left over|\\d+ USDC settled in a dispute)") : left > 0 ? `In escrow ${left} USDC` : "Nothing left";
      return lacks(s.campaign.ticket, new RegExp(`Paid out ${sum(s.scene, "released")} USDC`)) ?? lacks(s.campaign.ticket, new RegExp(rest));
    },
  );
  inScenes("a return is announced only when something is left to return", (s) => s.scene.phase === "closed", (s) => only(leftOf(s.scene) > 0, s.campaign.whole, /remainder return pending/i));
  inScenes(
    "the ticket says that winners are being picked only while the funder can pick one",
    () => true,
    (s) => only(s.truth.mayPick, s.campaign.ticket, /Picking winners/),
  );

  /** What stands where the payouts go while there is none, by what the first one waits for. */
  const NO_PAYOUT: Record<NonNullable<Truth["payoutAfter"]>, RegExp> = {
    "the funder's signature": /Nobody yet\. (Each prize given goes out|Each approved post is paid) once the funder signs it\./,
    "the end of a block": /Nobody yet\. (Prizes|Payouts) are on hold: the funder can (give|approve) none right now\./,
    "the funder's pick": /Nobody yet\. Prizes go out once the funder picks the winners\./,
    "the first pass": /Nobody yet\. The first approved post here gets paid first\./,
  };
  inScenes(
    "the yellow section counts the payouts, or says what the first one waits for, or that there will be none",
    () => true,
    (s) => {
      const n = paid(s.scene);
      if (n > 0) return lacks(s.campaign.paidOut, new RegExp(` ${n} payouts?\\.`));
      if (missing(s.scene) > 0) return lacks(s.campaign.paidOut, new RegExp(`None recorded\\. ${missing(s.scene)} (prize|payout)s? (was|were) already released or settled on the escrow, and (its transaction is|their transactions are) not recorded here\\.`));
      if (s.scene.phase === "closed") return lacks(s.campaign.paidOut, /Nobody\. This bounty closed without a payout\./);
      return s.truth.payoutAfter ? lacks(s.campaign.paidOut, NO_PAYOUT[s.truth.payoutAfter]) : (lacks(s.campaign.paidOut, /Nobody\. /) ?? has(s.campaign.paidOut, /\byet\b|once the funder|shows up/));
    },
  );
  inScenes("and so does the funder's own account", (s) => s.funders !== "", (s) =>
    lacks(s.funders, paid(s.scene) > 0 ? new RegExp(` ${paid(s.scene)} payouts? released`) : missing(s.scene) > 0 ? / 1 payout not recorded/ : s.scene.phase === "closed" ? / No payouts(?! yet)/ : / No payouts yet/),
  );
  rule(
    "it is on both lists and open to search engines, or on neither and reached by its link alone",
    () => signedOut,
    () => true,
    (v) => [v.onHome, v.onExplore, v.indexed].some((there) => there !== v.listed) && `on the home page: ${v.onHome}, on /explore: ${v.onExplore}, indexed: ${v.indexed}`,
  );
  rule(
    "only one that can still get its budget is called not funded yet",
    () => signedOut,
    () => true,
    (v) => only(v.name === "a draft" || v.name === "a deployed escrow without its budget", v.campaign.whole, /Not funded yet/),
  );
});

describe("what stays private", () => {
  inScenes(
    "the reason of a block is read by the blocked wallet alone, on the campaign's page and in its account",
    (s) => !["none", "X hides my post", "a close is not recorded"].includes(s.scene.trouble),
    (s) => {
      const reason = new RegExp(SECRET.reason);
      const mine = s.scene.trouble === "my wallet is blocked";
      const post = s.scene.mine === null ? null : rowOf(s.scene.mine);
      const concerned = s.scene.phase === "open" || (post !== null && post.deleted !== "gave its place back");
      return (
        (mine && concerned ? lacks(s.campaign.panel, reason) : has(s.campaign.whole, reason)) ??
        only(mine && s.overview !== "", s.overview, reason) ??
        has([s.list, s.profile, s.campaign.share, s.cards.home, s.cards.explore].join(" "), reason)
      );
    },
  );
  inScenes("that another wallet with the same X account is blocked is not said at all", (s) => s.scene.trouble === "a blocked wallet had my X account", (s) => has([s.campaign.whole, s.list, s.overview, s.profile].join(" "), /\bblock(ed|s)?\b/i));
  inScenes(
    "Telegram, city and the other contributors' wallets are on none of these pages",
    () => true,
    (s) => {
      const text = [s.campaign.whole, s.campaign.share, s.list, s.overview, s.profile].join(" ");
      const found = [SECRET.telegram, SECRET.city, ...s.strangers.flatMap((w) => [w, `${w.slice(0, 4)}…${w.slice(-4)}`])].filter((secret) => text.includes(secret));
      return found.length > 0 && `shows ${found.join(", ")}`;
    },
  );
  inScenes("no two parts of the campaign's page have one name, as a screen reader lists them by it", () => true, (s) => s.campaign.namedTwice.join(", "));
  inScenes("a stranger on a public page is not called you", (s) => s.profile !== "", (s) => has(s.profile, /\b(you|your)\b/i));
});

it("no rule is kept for want of a scene", () => expect(counted.filter((r) => r.scenes() === 0).map((r) => r.says)).toEqual([]));
