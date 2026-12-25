import { and, asc, count, desc, eq, exists, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { accessLog, campaigns, escrowOps, funderRequests, payouts, profiles, roleGrants, submissions, type AccessLogEntry, type Campaign, type FunderRequest } from "@/db/schema";
import { plainLines, plainText } from "@/domain/plain-text";
import { campaignStage, NO_SUBMISSIONS, nextStep, type CampaignStage, type NextStep, type SubmissionCounts } from "@/domain/campaign-status";
import { AppError, isUniqueViolation } from "@/lib/errors";
import { newId } from "@/lib/ids";
import type { Role } from "./auth";
import { assertNotBlocked } from "./moderation";
import { countSubmissionsByCampaign } from "./submission-counts";

/**
 * Funder access: a wallet asks, the operator (the `ops` role) decides, and
 * every change of a role is written to `access_log`.
 *
 * `changeRole` is the only code that inserts into or deletes from
 * `role_grant`. `scripts/grant-role.ts` runs it too, so this module does not
 * import "server-only" and every function takes its connection.
 */

/** Who is changing the role: an ops wallet on the admin page, or the operator's script. */
export type RoleChangeActor = { via: "admin"; pubkey: string } | { via: "script" };

export interface RoleChange {
  pubkey: string;
  role: Role;
  action: "grant" | "revoke";
  /** Scope of the grant. Omitted or null = global. */
  campaignId?: string | null;
  /** The approved request behind a grant, when there is one. */
  requestId?: string;
}

async function holdsGlobalRole(pubkey: string, role: Role, conn: Db): Promise<boolean> {
  const rows = await conn
    .select({ pubkey: roleGrants.pubkey })
    .from(roleGrants)
    .where(and(eq(roleGrants.pubkey, pubkey), eq(roleGrants.role, role), isNull(roleGrants.campaignId)))
    .limit(1);
  return rows.length > 0;
}

/** Refuses (FORBIDDEN) a wallet without the global `ops` role. Every operator-only read and write starts here. */
export async function requireOps(pubkey: string, conn: Db): Promise<void> {
  if (!(await holdsGlobalRole(pubkey, "ops", conn))) throw AppError.forbidden("requires ops role");
}

/**
 * Grants or revokes one role and writes its access-log entry in the same
 * transaction: if either write fails, neither is kept. Returns whether
 * anything changed. Granting a role already held, or revoking one not held,
 * changes nothing and writes no entry. An `admin` actor must hold `ops` and
 * not be blocked, and no role is granted to a blocked wallet, whoever grants it.
 * Only the script changes `ops`: an operator's wallet in the wrong hands must
 * not be able to make another operator or remove one.
 */
export async function changeRole(change: RoleChange, actor: RoleChangeActor, conn: Db): Promise<boolean> {
  const { pubkey, role, action } = change;
  const campaignId = change.campaignId ?? null;
  return conn.transaction(async (tx) => {
    if (actor.via === "admin") {
      await requireOps(actor.pubkey, tx);
      await assertNotBlocked(actor.pubkey, tx);
      if (role === "ops") throw AppError.forbidden("the ops role is changed with the script only");
    }
    if (action === "grant") await assertNotBlocked(pubkey, tx);
    const changed =
      action === "grant"
        ? await tx.insert(roleGrants).values({ pubkey, role, campaignId }).onConflictDoNothing().returning({ pubkey: roleGrants.pubkey })
        : await tx
            .delete(roleGrants)
            .where(
              and(
                eq(roleGrants.pubkey, pubkey),
                eq(roleGrants.role, role),
                campaignId === null ? isNull(roleGrants.campaignId) : eq(roleGrants.campaignId, campaignId),
              ),
            )
            .returning({ pubkey: roleGrants.pubkey });
    if (changed.length === 0) return false;
    await tx.insert(accessLog).values({
      id: newId("acl"),
      pubkey,
      role,
      action,
      actorPubkey: actor.via === "admin" ? actor.pubkey : null,
      via: actor.via,
      campaignId,
      requestId: change.requestId ?? null,
    });
    return true;
  });
}

/** The request form: a team name and a short note. No contact field of any kind. */
export const funderRequestSchema = z.object({
  team: plainText(2, 80),
  note: plainLines(1, 500),
});

export type FunderRequestInput = z.infer<typeof funderRequestSchema>;

/**
 * Stores a pending request for the caller's wallet. Refused when the wallet
 * is blocked, already has funder access or already has a pending request; the
 * partial unique index refuses the second of two concurrent posts.
 */
export async function requestFunderAccess(input: FunderRequestInput, actor: { pubkey: string }, conn: Db): Promise<FunderRequest> {
  await assertNotBlocked(actor.pubkey, conn);
  if (await holdsGlobalRole(actor.pubkey, "funder", conn)) throw AppError.conflict("this wallet already has funder access");
  try {
    const [row] = await conn
      .insert(funderRequests)
      .values({ id: newId("frq"), pubkey: actor.pubkey, team: input.team, note: input.note })
      .returning();
    if (!row) throw new AppError("INTERNAL", "request was not stored");
    return row;
  } catch (e) {
    if (isUniqueViolation(e)) throw AppError.conflict("a request from this wallet is already pending");
    throw e;
  }
}

/** The wallet's most recent request, whatever its status. */
export async function latestFunderRequest(pubkey: string, conn: Db): Promise<FunderRequest | null> {
  const rows = await conn
    .select()
    .from(funderRequests)
    .where(eq(funderRequests.pubkey, pubkey))
    .orderBy(desc(funderRequests.createdAt), desc(funderRequests.id))
    .limit(1);
  return rows[0] ?? null;
}

export type FunderAccessState = "none" | "pending" | "rejected" | "removed";

/**
 * What a wallet without the funder role is shown on the campaigns page.
 * `removed` comes from the access log, not from the requests: the wallet's
 * last global funder entry is a revocation, however the role was granted. A
 * request rejected after that revocation is shown as rejected.
 */
export async function funderAccessState(pubkey: string, conn: Db): Promise<{ state: FunderAccessState; request: FunderRequest | null }> {
  const request = await latestFunderRequest(pubkey, conn);
  if (request?.status === "pending") return { state: "pending", request };
  const last = (
    await conn
      .select({ action: accessLog.action, at: accessLog.at })
      .from(accessLog)
      .where(and(eq(accessLog.pubkey, pubkey), eq(accessLog.role, "funder"), isNull(accessLog.campaignId)))
      .orderBy(desc(accessLog.at), desc(accessLog.id))
      .limit(1)
  )[0];
  const revokedAt = last?.action === "revoke" ? last.at : null;
  if (request?.status === "rejected" && (revokedAt === null || (request.decidedAt ?? request.createdAt) > revokedAt)) {
    return { state: "rejected", request };
  }
  return { state: revokedAt ? "removed" : "none", request };
}

/**
 * Operator decision on a pending request. Approval grants the funder role
 * through `changeRole` in the same transaction as the status change, so a
 * request is never approved without its grant. A rejection changes no role
 * and writes no log entry. A request that is no longer pending is refused, and
 * so is any decision by a blocked ops wallet and the approval of a request
 * whose wallet is blocked.
 */
export async function decideRequest(
  input: { requestId: string; decision: "approve" | "reject" },
  actor: { pubkey: string },
  conn: Db,
): Promise<FunderRequest> {
  return conn.transaction(async (tx) => {
    await requireOps(actor.pubkey, tx);
    await assertNotBlocked(actor.pubkey, tx);
    const [row] = await tx
      .update(funderRequests)
      .set({ status: input.decision === "approve" ? "approved" : "rejected", decidedAt: new Date(), decidedBy: actor.pubkey })
      .where(and(eq(funderRequests.id, input.requestId), eq(funderRequests.status, "pending")))
      .returning();
    if (!row) {
      const known = await tx.select({ id: funderRequests.id }).from(funderRequests).where(eq(funderRequests.id, input.requestId)).limit(1);
      if (known.length === 0) throw AppError.notFound("request");
      throw AppError.conflict("this request has already been decided");
    }
    if (input.decision === "approve") {
      await assertNotBlocked(row.pubkey, tx);
      await changeRole({ pubkey: row.pubkey, role: "funder", action: "grant", requestId: row.id }, { via: "admin", pubkey: actor.pubkey }, tx);
    }
    return row;
  });
}

/** Removes a wallet's funder access. `changed` is false when it had none. */
export async function revokeFunder(pubkey: string, actor: { pubkey: string }, conn: Db): Promise<{ changed: boolean }> {
  return { changed: await changeRole({ pubkey, role: "funder", action: "revoke" }, { via: "admin", pubkey: actor.pubkey }, conn) };
}

/** Lets a wallet review every campaign. Refused when it already may. */
export async function grantReviewer(pubkey: string, actor: { pubkey: string }, conn: Db): Promise<{ changed: true }> {
  if (!(await changeRole({ pubkey, role: "reviewer", action: "grant" }, { via: "admin", pubkey: actor.pubkey }, conn))) {
    throw AppError.conflict("this wallet already has the reviewer role");
  }
  return { changed: true };
}

/** Takes the reviewer role from a wallet. `changed` is false when it had none. */
export async function revokeReviewer(pubkey: string, actor: { pubkey: string }, conn: Db): Promise<{ changed: boolean }> {
  return { changed: await changeRole({ pubkey, role: "reviewer", action: "revoke" }, { via: "admin", pubkey: actor.pubkey }, conn) };
}

export interface FunderRow {
  pubkey: string;
  grantedAt: Date;
  /** Team name from the wallet's latest approved request; null for a grant made with the script. */
  team: string | null;
}

export interface ReviewerRow {
  pubkey: string;
  grantedAt: Date;
  /** The ops wallet that granted the role; null when the script did. */
  grantedBy: string | null;
}

export interface PendingRequest extends FunderRequest {
  /** The Telegram name in the wallet's own profile, so the operator can reach the team. */
  telegram: string | null;
}

/** One page of the admin page's pending requests. */
export const PENDING_LIMIT = 100;
/** The admin page reads at most this many log entries, newest first. */
export const LOG_LIMIT = 200;

export interface AccessOverview {
  /** One page of the pending requests, oldest first (newest first on the page "newest"), at most PENDING_LIMIT. */
  pending: PendingRequest[];
  /** Which page `pending` is, from 1, or "newest". */
  pendingPage: number | "newest";
  /** True when more pending requests follow this page. */
  pendingCut: boolean;
  /** Every pending request, on this page or not. */
  pendingTotal: number;
  /** Wallets holding the funder role, newest grant first. */
  funders: FunderRow[];
  /** Wallets holding the reviewer role for every campaign, newest grant first. */
  reviewers: ReviewerRow[];
  /** Access-log entries, newest first, at most LOG_LIMIT. */
  log: AccessLogEntry[];
  /** True when older entries exist than `log` holds. */
  logCut: boolean;
}

/** Wallets holding a role for every campaign, newest grant first. */
function globalGrants(role: Role, conn: Db): Promise<Array<{ pubkey: string; grantedAt: Date }>> {
  return conn
    .select({ pubkey: roleGrants.pubkey, grantedAt: roleGrants.grantedAt })
    .from(roleGrants)
    .where(and(eq(roleGrants.role, role), isNull(roleGrants.campaignId)))
    .orderBy(desc(roleGrants.grantedAt), asc(roleGrants.pubkey));
}

/** The reviewers with who granted each one, from the access log's latest grant. */
async function reviewerRows(conn: Db): Promise<ReviewerRow[]> {
  const grants = await globalGrants("reviewer", conn);
  if (grants.length === 0) return [];
  const entries = await conn
    .select({ pubkey: accessLog.pubkey, by: accessLog.actorPubkey })
    .from(accessLog)
    .where(and(eq(accessLog.role, "reviewer"), eq(accessLog.action, "grant"), isNull(accessLog.campaignId), inArray(accessLog.pubkey, grants.map((g) => g.pubkey))))
    .orderBy(asc(accessLog.at), asc(accessLog.id));
  // Oldest first, so the latest grant wins.
  const by = new Map(entries.map((e) => [e.pubkey, e.by]));
  return grants.map((g) => ({ ...g, grantedBy: by.get(g.pubkey) ?? null }));
}

/**
 * Everything the admin page shows. Ops only. `requestsPage` picks the page of
 * pending requests, and "newest" the latest ones, so requests sent in bulk
 * cannot keep a real one out of sight; a page that is not there gives the first.
 */
export async function accessOverview(actor: { pubkey: string }, conn: Db, requestsPage: number | "newest" = 1): Promise<AccessOverview> {
  await requireOps(actor.pubkey, conn);
  const [waiting] = await conn.select({ n: count() }).from(funderRequests).where(eq(funderRequests.status, "pending"));
  const pendingTotal = waiting?.n ?? 0;
  const newest = requestsPage === "newest";
  const page = !newest && Number.isSafeInteger(requestsPage) && requestsPage > 1 && (requestsPage - 1) * PENDING_LIMIT < pendingTotal ? requestsPage : 1;
  const along = newest ? desc : asc;
  const pending = await conn
    .select({ request: funderRequests, telegram: profiles.telegram })
    .from(funderRequests)
    .leftJoin(profiles, eq(profiles.pubkey, funderRequests.pubkey))
    .where(eq(funderRequests.status, "pending"))
    .orderBy(along(funderRequests.createdAt), along(funderRequests.id))
    .limit(PENDING_LIMIT)
    .offset((page - 1) * PENDING_LIMIT);
  const grants = await globalGrants("funder", conn);
  const teams = new Map<string, string>();
  if (grants.length > 0) {
    const approved = await conn
      .select({ pubkey: funderRequests.pubkey, team: funderRequests.team })
      .from(funderRequests)
      .where(and(eq(funderRequests.status, "approved"), inArray(funderRequests.pubkey, grants.map((g) => g.pubkey))))
      .orderBy(asc(funderRequests.createdAt), asc(funderRequests.id));
    // Oldest first, so the latest approved request wins.
    for (const r of approved) teams.set(r.pubkey, r.team);
  }
  // One row past the limit tells whether the log was cut.
  const log = await conn.select().from(accessLog).orderBy(desc(accessLog.at), desc(accessLog.id)).limit(LOG_LIMIT + 1);
  return {
    pending: pending.map((r) => ({ ...r.request, telegram: r.telegram })),
    pendingPage: newest ? "newest" : page,
    pendingCut: page * PENDING_LIMIT < pendingTotal,
    pendingTotal,
    funders: grants.map((g) => ({ ...g, team: teams.get(g.pubkey) ?? null })),
    reviewers: await reviewerRows(conn),
    log: log.slice(0, LOG_LIMIT),
    logCut: log.length > LOG_LIMIT,
  };
}

/**
 * Whether a wallet may open and act on a campaign as its funder: it must own
 * the campaign and either hold the funder role or have funded the campaign.
 * Funding is enough on its own so that revoking funder access never strands
 * money in an escrow: the owner keeps approval, release and close.
 */
export function canManageCampaign(
  campaign: { funderPubkey: string; fundedAt: Date | null },
  actor: { pubkey: string; roles: ReadonlySet<Role> },
): boolean {
  return campaign.funderPubkey === actor.pubkey && (actor.roles.has("funder") || campaign.fundedAt !== null);
}

/**
 * SQL: this campaign has an escrow, or a transaction that deploys one went to
 * the network (`opWasSent` in escrow-ops.ts), so it may have one while
 * `escrow_contract_id` is still empty.
 */
function hasEscrow(conn: Db) {
  const sent = or(ne(escrowOps.status, "intent"), sql`jsonb_path_exists(${escrowOps.payload}, '$.earlier[*] ? (!exists(@.handed))')`);
  return or(
    isNotNull(campaigns.escrowContractId),
    exists(
      conn
        .select({ id: escrowOps.id })
        .from(escrowOps)
        .where(and(eq(escrowOps.campaignId, campaigns.id), eq(escrowOps.kind, "deploy"), sent)),
    ),
  );
}

/**
 * The campaigns among `list` that a wallet may open: the ones it may manage
 * (`canManageCampaign`), and its own that have an escrow (`hasEscrow`). A
 * wallet that lost funder access before it funded one can still abandon it,
 * close it to get back what its escrow holds, and have a deploy or fund it
 * sent looked up: the routes take those steps, and only the page offers them.
 */
export async function openableCampaigns<C extends { id: string; funderPubkey: string; fundedAt: Date | null }>(
  list: readonly C[],
  actor: { pubkey: string; roles: ReadonlySet<Role> },
  conn: Db,
): Promise<C[]> {
  const unfunded = list.filter((c) => c.funderPubkey === actor.pubkey && !canManageCampaign(c, actor)).map((c) => c.id);
  const deployed = new Set<string>();
  if (unfunded.length > 0) {
    const rows = await conn
      .select({ id: campaigns.id })
      .from(campaigns)
      .where(and(inArray(campaigns.id, unfunded), hasEscrow(conn)));
    for (const r of rows) deployed.add(r.id);
  }
  return list.filter((c) => canManageCampaign(c, actor) || deployed.has(c.id));
}

/**
 * The /campaigns nav item for a signed-in wallet. `manage`: it has campaigns
 * to run there, as a funder or as the owner of one it may still open
 * (`openableCampaigns`). `request`: the page offers it the funder access form.
 */
export async function campaignsNav(actor: { pubkey: string; roles: ReadonlySet<Role> }, conn: Db): Promise<"manage" | "request"> {
  if (actor.roles.has("funder")) return "manage";
  const kept = await conn
    .select({ id: campaigns.id })
    .from(campaigns)
    .where(and(eq(campaigns.funderPubkey, actor.pubkey), or(isNotNull(campaigns.fundedAt), hasEscrow(conn))))
    .limit(1);
  return kept.length > 0 ? "manage" : "request";
}

export interface CampaignOverviewRow {
  campaign: Campaign;
  counts: SubmissionCounts;
  stage: CampaignStage;
  /** The one next step and whose it is, as the funder's own pages show it. */
  step: NextStep;
  /** Wallets that were given a prize here and were created by the campaign's funder. A hint for the operator: a team may set up wallets for its community. */
  funderCreatedWinners: string[];
}

/** Per campaign, the wallets with a prize whose first funding came from the campaign's own funder. A public source says nothing about who is behind a wallet. */
async function funderCreatedWinners(publicSources: ReadonlySet<string>, conn: Db): Promise<Map<string, string[]>> {
  const rows = await conn
    .select({ campaignId: submissions.campaignId, wallet: submissions.contributorPubkey, funder: campaigns.funderPubkey })
    .from(payouts)
    .innerJoin(submissions, eq(submissions.id, payouts.submissionId))
    .innerJoin(campaigns, eq(campaigns.id, submissions.campaignId))
    .where(eq(submissions.fundingSource, campaigns.funderPubkey))
    .orderBy(asc(submissions.contributorPubkey));
  const winners = new Map<string, string[]>();
  for (const r of rows) if (!publicSources.has(r.funder)) winners.set(r.campaignId, [...(winners.get(r.campaignId) ?? []), r.wallet]);
  return winners;
}

/**
 * Every campaign with its stage and whose action it waits on, newest first,
 * for the operator's Campaigns view. Ops only. Stages come from the same
 * chain-confirmed columns and counts as the funder's pages. `publicSources`
 * is `publicFundingSources()` and `resolver` is `pinnedDisputeResolver()`,
 * handed in because this module runs in scripts.
 */
export async function campaignsOverview(
  actor: { pubkey: string },
  conn: Db,
  now: Date = new Date(),
  publicSources: ReadonlySet<string> = new Set(),
  resolver: string | null = null,
): Promise<CampaignOverviewRow[]> {
  await requireOps(actor.pubkey, conn);
  const rows = await conn.select().from(campaigns).orderBy(desc(campaigns.createdAt), asc(campaigns.id));
  const counts = await countSubmissionsByCampaign(rows.map((c) => c.id), conn);
  const linked = await funderCreatedWinners(publicSources, conn);
  const funders = await conn.select().from(roleGrants).where(eq(roleGrants.role, "funder"));
  return rows.map((campaign) => {
    const mayStart = funders.some((g) => g.pubkey === campaign.funderPubkey && (g.campaignId === null || g.campaignId === campaign.id));
    const n: SubmissionCounts = { ...(counts.get(campaign.id) ?? NO_SUBMISSIONS), ...(mayStart ? {} : { revoked: true as const }), resolver };
    const stage = campaignStage(campaign, n, now);
    return { campaign, counts: n, stage, step: nextStep(stage, campaign, n, now), funderCreatedWinners: linked.get(campaign.id) ?? [] };
  });
}

/**
 * The campaigns in stage `closed_awaiting_return`, the same everywhere
 * (`campaignStage`), whose dispute resolver is this wallet, oldest close
 * first. No role is needed: being the campaign's resolver is the
 * authorization, and the return itself checks it again.
 */
export async function awaitingReturn(actor: { pubkey: string }, conn: Db): Promise<Campaign[]> {
  const closed = await conn
    .select()
    .from(campaigns)
    .where(and(eq(campaigns.disputeResolverPubkey, actor.pubkey), isNotNull(campaigns.closedAt), isNull(campaigns.remainderTxHash)))
    .orderBy(asc(campaigns.closedAt), asc(campaigns.id));
  if (closed.length === 0) return closed;
  const now = new Date();
  const counts = await countSubmissionsByCampaign(closed.map((c) => c.id), conn, now);
  return closed.filter((c) => campaignStage(c, counts.get(c.id) ?? NO_SUBMISSIONS, now) === "closed_awaiting_return");
}

/** Whether the nav shows Admin: the operator, or a wallet with a remainder waiting on it. */
export async function adminNav(actor: { pubkey: string; roles: ReadonlySet<Role> }, conn: Db): Promise<boolean> {
  if (actor.roles.has("ops")) return true;
  return (await awaitingReturn(actor, conn)).length > 0;
}
