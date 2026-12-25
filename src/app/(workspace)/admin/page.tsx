import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { AdminAccess } from "@/components/admin-access";
import { AdminReviewers } from "@/components/admin-reviewers";
import { BlockedWallets } from "@/components/blocked-wallets";
import { SignedOut } from "@/components/signed-out";
import { HashChip } from "@/components/ui/hash-chip";
import { budgetLine, describeStep, plural, StagePill, stepOwner } from "@/components/workspace/campaign-phase";
import { slotParts } from "@/components/workspace/campaign-list";
import { Figure, Section } from "@/components/workspace/admin-kit";
import { ax, figure, SlotMeter } from "@/components/workspace/kit";
import { PageHeader } from "@/components/workspace/page-header";
import { RemainderReturn } from "@/components/workspace/remainder-return";
import { pinnedDisputeResolver, publicFundingSources } from "@/config/env";
import { publicEnv } from "@/config/public-env";
import { db } from "@/db/client";
import type { Campaign } from "@/db/schema";
import { currentUser } from "@/lib/current-user";
import { isAppError } from "@/lib/errors";
import type { NextStep } from "@/domain/campaign-status";
import { formatDateShort, formatTimestamp } from "@/lib/format";
import { accessOverview, awaitingReturn, campaignsOverview, LOG_LIMIT, PENDING_LIMIT, type CampaignOverviewRow } from "@/services/access";
import { BLOCKED_LIMIT, blockedWallets } from "@/services/moderation";
import { xConnected, xProfileUrl, type XConnectedRow } from "@/services/x-connected";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Admin" };

/** A service read the session wallet may not make: null, so the page leaves that section out. */
async function opsOnly<T>(read: Promise<T>): Promise<T | null> {
  return read.catch((e: unknown) => {
    if (isAppError(e) && e.code === "FORBIDDEN") return null;
    throw e;
  });
}

/**
 * Operator page: every campaign and whose step it waits on, funder access, reviewers
 * and blocked wallets. A wallet that is the dispute resolver of a closed campaign sees
 * only the campaigns whose remainder waits on it.
 */
export default async function AdminPage({ searchParams }: { searchParams: Promise<{ requests?: string | string[] }> }) {
  const user = await currentUser();
  if (!user) return <SignedOut />;
  const now = new Date();
  const { requests } = await searchParams;
  const requestsPage = requests === "newest" ? requests : Number(requests);
  // The services decide who may read what. A wallet with nothing here gets the same page as a wrong URL.
  const access = await opsOnly(accessOverview(user, db, requestsPage));
  const overview = await opsOnly(campaignsOverview(user, db, now, publicFundingSources(), pinnedDisputeResolver()));
  const blocked = await opsOnly(blockedWallets(user, db));
  const xLinked = await opsOnly(xConnected(user, db));
  const awaiting = await awaitingReturn(user, db);
  const ops = access !== null && overview !== null;
  // Whoever the resolver is: `awaiting` holds only the returns this wallet itself can sign.
  const toReturn = overview?.filter((r) => r.stage === "closed_awaiting_return").length ?? 0;
  if (!ops && awaiting.length === 0) notFound();

  const wallet = (
    <span className="flex flex-wrap items-center gap-2">
      <span>Signed in with</span>
      <HashChip value={user.pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(user.pubkey)} />
    </span>
  );

  return (
    <div className="space-y-12">
      <PageHeader eyebrow={ops ? "Operator" : "Dispute resolver"} title={ops ? "Admin" : "Remainder returns"} description={wallet} />

      {ops ? (
        // Waiting requests lead when there are any; with none, the campaigns do and the requests are one quiet line.
        access.pendingTotal > 0 ? (
          <div className="flex flex-wrap items-end gap-x-16 gap-y-8">
            <Figure hero value={access.pendingTotal} label={access.pendingTotal === 1 ? "request waiting" : "requests waiting"} />
            <dl className="grid grid-cols-3 gap-x-8 sm:gap-x-12">
              <Figure value={toReturn} label={toReturn === 1 ? "remainder to return" : "remainders to return"} />
              <Figure value={overview.length} label={overview.length === 1 ? "campaign" : "campaigns"} />
              <Figure value={access.funders.length} label={access.funders.length === 1 ? "funder" : "funders"} />
            </dl>
          </div>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-wrap items-end gap-x-16 gap-y-8">
              <Figure hero value={overview.length} label={overview.length === 1 ? "campaign" : "campaigns"} />
              <dl className="grid grid-cols-2 gap-x-8 sm:gap-x-12">
                <Figure value={toReturn} label={toReturn === 1 ? "remainder to return" : "remainders to return"} />
                <Figure value={access.funders.length} label={access.funders.length === 1 ? "funder" : "funders"} />
              </dl>
            </div>
            <p className="flex items-center gap-2.5 text-[14px] text-white/60">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-pass" />
              No funder requests waiting.{" "}
              <a href="#access-heading" className="text-white/75 underline decoration-white/30 underline-offset-4 hover:text-text">
                Funder access
              </a>
            </p>
          </div>
        )
      ) : null}

      {awaiting.length > 0 ? (
        <Section
          id="awaiting"
          title="Awaiting your return"
          count={awaiting.length}
          description="This wallet is the dispute resolver of these closed campaigns. Returning sends what is left in each escrow to its funder; you sign in your own wallet."
        >
          <ul className="grid grid-cols-[minmax(0,1fr)] gap-3">
            {awaiting.map((c) => (
              <li key={c.id}>
                <AwaitingRow campaign={c} />
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {overview ? (
        <Section id="campaigns" title="Campaigns" count={overview.length} description="Every campaign, its stage and whose step it waits on.">
          {overview.length === 0 ? <p className="rounded-[22px] border border-dashed border-white/12 px-5 py-8 text-sm text-white/60">No campaigns yet.</p> : <CampaignsTable rows={overview} now={now} />}
        </Section>
      ) : null}

      {access ? (
        <Section
          id="access"
          title="Funder access"
          description="Approve or reject requests and revoke access. Every grant and revocation is written to the access log; a rejection changes no role and stays on the request."
        >
          <AdminAccess
            pending={access.pending.map((r) => ({ id: r.id, pubkey: r.pubkey, team: r.team, note: r.note, telegram: r.telegram, requestedAt: formatDateShort(r.createdAt) }))}
            funders={access.funders.map((f) => ({ pubkey: f.pubkey, team: f.team, grantedAt: formatDateShort(f.grantedAt) }))}
            log={access.log.map((e) => ({ id: e.id, pubkey: e.pubkey, role: e.role, action: e.action, reason: e.reason, actor: e.actorPubkey, via: e.via, campaignId: e.campaignId, at: formatTimestamp(e.at) }))}
            pendingPage={access.pendingCut || access.pendingPage !== 1 ? { page: access.pendingPage, size: PENDING_LIMIT, more: access.pendingCut } : null}
            logCut={access.logCut ? LOG_LIMIT : null}
          />
        </Section>
      ) : null}

      {access ? (
        <Section
          id="reviewers"
          title="Reviewers"
          count={access.reviewers.length}
          description="Wallets that may score posts in every campaign they have no part in. Every grant and revocation is written to the access log."
        >
          <AdminReviewers reviewers={access.reviewers.map((r) => ({ pubkey: r.pubkey, grantedAt: formatDateShort(r.grantedAt), grantedBy: r.grantedBy }))} />
        </Section>
      ) : null}

      {xLinked ? (
        <Section
          id="x-accounts"
          title="X accounts"
          count={xLinked.total}
          description="Wallets with a connected X account, newest first. X gives this app the account's numeric ID, not its handle: each link opens the profile. Nothing is sent from here."
        >
          {xLinked.rows.length === 0 ? (
            <p className="rounded-[22px] border border-dashed border-white/12 px-5 py-8 text-sm text-white/60">No wallet has connected an X account yet.</p>
          ) : (
            <div className="space-y-3">
              <XAccountsTable rows={xLinked.rows} />
              <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[13px] text-white/60">
                {xLinked.cut ? <span>Showing the newest {xLinked.rows.length} of {xLinked.total}.</span> : null}
                <a href="/api/admin/x-accounts" className="text-white/75 underline decoration-white/30 underline-offset-4 hover:text-text">
                  Download all as CSV
                </a>
              </p>
            </div>
          )}
        </Section>
      ) : null}

      {blocked ? (
        <Section
          id="blocked"
          title="Blocked wallets"
          count={blocked.wallets.length}
          description="A blocked wallet can sign in and read, but cannot submit, connect X, request funder access, appeal, review or be given a prize. Its past decisions and payouts stay, and so do its roles. An X account it has or had connected cannot enter campaigns from another wallet. Its open campaigns take no new posts and can give no new prizes until it is unblocked. Every block and unblock is written to the access log."
        >
          <BlockedWallets
            blocked={blocked.wallets.map((b) => ({ pubkey: b.pubkey, reason: b.reason, blockedAt: formatTimestamp(b.blockedAt), blockedBy: b.blockedBy, xAccounts: b.xUserIds.map((id) => ({ id, href: xProfileUrl(id) })), campaigns: b.campaigns }))}
            cut={blocked.cut ? BLOCKED_LIMIT : null}
          />
        </Section>
      ) : null}
    </div>
  );
}

function Wallet({ pubkey }: { pubkey: string }) {
  return <HashChip value={pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(pubkey)} />;
}

/** Connected X accounts: who to reach on X, and the wallet and Telegram name behind each. */
function XAccountsTable({ rows }: { rows: XConnectedRow[] }) {
  const cell = "px-4 py-3 align-middle first:pl-6 last:pr-6";
  return (
    <div className="relative overflow-x-auto rounded-[24px] border border-white/[0.07] bg-[#0d0d0d] [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-white/[0.02]">
      <table className="w-full min-w-[760px] text-sm">
        <thead>
          <tr>
            <th scope="col" className={th}>X account</th>
            <th scope="col" className={th}>Name</th>
            <th scope="col" className={th}>Telegram</th>
            <th scope="col" className={th}>Wallet</th>
            <th scope="col" className={th}>Connected</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.pubkey} className="border-t border-line">
              <td className={cell}>
                <a href={xProfileUrl(r.xUserId)} target="_blank" rel="noopener noreferrer" className="font-mono text-[12.5px] underline decoration-white/30 underline-offset-4 hover:text-text">
                  x.com/i/user/{r.xUserId}
                </a>
                {r.blocked ? <span className="ml-2 rounded-full bg-white/10 px-2 py-0.5 font-mono text-[10.5px] uppercase tracking-[0.12em] text-white/70">blocked</span> : null}
              </td>
              <td className={`${cell} min-w-[11rem] [overflow-wrap:anywhere]`}>{r.displayName ?? <span className="text-white/25">—</span>}</td>
              <td className={`${cell} font-mono text-[12.5px]`}>{r.telegram ? `@${r.telegram}` : <span className="text-white/25">—</span>}</td>
              <td className={cell}>
                <Wallet pubkey={r.pubkey} />
              </td>
              <td className={`${cell} whitespace-nowrap font-mono text-[12px] text-white/60`}>{formatDateShort(r.connectedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One closed campaign whose remainder waits on this wallet. */
function AwaitingRow({ campaign: c }: { campaign: Campaign }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-6 rounded-[28px] border border-white/20 bg-[#0d0d0d] p-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] md:items-start md:p-7">
      <div className="min-w-0 space-y-3">
        <StagePill stage="closed_awaiting_return" />
        <h3 className="font-display text-[clamp(1.5rem,2.4vw,2rem)] leading-[0.95] [overflow-wrap:anywhere]" style={{ fontVariationSettings: ax(88, 800) }}>
          {c.title}
        </h3>
        <p className="font-mono text-[12px] text-white/60">Closed {c.closedAt ? formatDateShort(c.closedAt) : "—"}</p>
        <dl className="space-y-2 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            <dt className="text-white/60">Funder</dt>
            <dd>
              <Wallet pubkey={c.funderPubkey} />
            </dd>
          </div>
          {c.escrowContractId ? (
            <div className="flex flex-wrap items-center gap-2">
              <dt className="text-white/60">Escrow</dt>
              <dd>
                <HashChip value={c.escrowContractId} href={publicEnv.explorerContractUrl(c.escrowContractId)} />
              </dd>
            </div>
          ) : null}
        </dl>
      </div>
      <div className="min-w-0 md:justify-self-end">
        <RemainderReturn campaignId={c.id} resolver={c.disputeResolverPubkey} />
      </div>
    </div>
  );
}

/** The campaign's escrow as slots, one per reward: paid, waiting, in review, free; a dashed run until it is funded. */
function EscrowLine({ campaign: c, counts, now }: { campaign: Campaign; counts: CampaignOverviewRow["counts"]; now: Date }) {
  const meter = slotParts(c, counts, now);
  const funded = c.fundedAt !== null;
  return (
    <div className="mt-3 max-w-[300px]">
      {funded ? (
        <SlotMeter total={meter.total} parts={meter.parts} size="xs" stagger={false} />
      ) : (
        <div aria-hidden="true" className="h-2 rounded-[2px] border border-dashed border-white/15" />
      )}
      <p className="mt-1.5 font-mono text-[10.5px] uppercase tracking-[0.12em] text-white/55">
        {funded ? `${counts.paid} of ${meter.total} paid · ${figure(c.budget)} USDC` : `${figure(c.budget)} USDC · ${counts.escrow.sent === "fund" ? budgetLine(c, counts, now) : "not funded"}`}
      </p>
    </div>
  );
}

const th = "whitespace-nowrap px-4 py-3 text-left font-mono text-[10.5px] font-medium uppercase tracking-[0.16em] text-white/60 first:pl-6 last:pr-6";
// Below xl (the table needs the width the sidebar leaves at 1280) a row is a card. On a phone: the campaign across the top, then the
// stage chip, whose step it waits on, the funder and the deadline, each inline after its label (drawn from data-label), wrapping as
// they fit. From sm: the campaign on the left, those four stacked on the right. From xl, the table.
const td =
  "align-top xl:whitespace-nowrap xl:px-4 xl:py-4 xl:last:pr-6 max-xl:flex max-xl:min-w-0 max-xl:flex-wrap max-xl:items-center max-xl:gap-x-2 max-xl:gap-y-1 sm:max-xl:justify-end max-xl:before:font-mono max-xl:before:text-[10px] max-xl:before:uppercase max-xl:before:tracking-[0.16em] max-xl:before:text-white/55 max-xl:before:content-[attr(data-label)]";

/** The step as the funder's pages name it, with how many wait when the name leaves the number out. */
function stepWithCount(step: NextStep, c: Campaign): string {
  const { title } = describeStep(step, c);
  return step.count && !title.endsWith(` ${step.count}`) ? `${title} (${step.count})` : title;
}

/** Every campaign: a table from xl up, one card per campaign below it. */
function CampaignsTable({ rows, now }: { rows: CampaignOverviewRow[]; now: Date }) {
  return (
    <div className="relative overflow-x-auto rounded-[24px] border border-white/[0.07] bg-[#0d0d0d] [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-white/[0.02]">
      <table className="w-full text-sm max-xl:block">
        <thead className="max-xl:hidden">
          <tr>
            <th scope="col" className={th}>Campaign</th>
            <th scope="col" className={th}>Stage</th>
            <th scope="col" className={th}>Waits on</th>
            <th scope="col" className={th}>Funder</th>
            <th scope="col" className={th}>Deadline</th>
          </tr>
        </thead>
        {/* The row markup stays the plain table row; the card layout is set from here. */}
        <tbody className="max-xl:block max-xl:[&>tr]:flex max-xl:[&>tr]:flex-wrap max-xl:[&>tr]:items-center max-xl:[&>tr]:gap-x-5 max-xl:[&>tr]:gap-y-2.5 max-xl:[&>tr]:px-5 max-xl:[&>tr]:py-5 sm:max-xl:[&>tr]:grid sm:max-xl:[&>tr]:grid-cols-[minmax(0,1fr)_auto] sm:max-xl:[&>tr]:items-start sm:max-xl:[&>tr]:gap-x-8 sm:max-xl:[&>tr]:gap-y-2 sm:max-xl:[&>tr]:px-6 max-xl:[&>tr:first-child]:border-t-0">
          {rows.map(({ campaign: c, counts, stage, step, funderCreatedWinners }) => {
            const owner = stepOwner(step, c);
            return (
              <tr key={c.id} className="border-t border-line">
                <td className="align-top max-xl:mb-1 max-xl:block max-xl:basis-full sm:max-xl:row-span-4 sm:max-xl:mb-0 xl:min-w-[12.5rem] xl:py-4 xl:pl-6 xl:pr-4">
                  <Link href={`/c/${c.slug}`} className="font-semibold underline decoration-white/30 underline-offset-4 [overflow-wrap:anywhere] hover:decoration-white">
                    {c.title}
                  </Link>
                  <p className="mt-0.5 font-mono text-[11.5px] text-white/60 [overflow-wrap:anywhere]">{c.slug}</p>
                  <EscrowLine campaign={c} counts={counts} now={now} />
                  {funderCreatedWinners.length > 0 ? (
                    <div className="mt-3 max-w-[40ch] space-y-1.5 whitespace-normal text-[12.5px] leading-relaxed text-white/75">
                      <p>
                        {plural(funderCreatedWinners.length, "prize winner's wallet was", "prize winners' wallets were")} created by the funder:
                      </p>
                      <p className="flex flex-wrap gap-1.5">
                        {funderCreatedWinners.map((w) => (
                          <Wallet key={w} pubkey={w} />
                        ))}
                      </p>
                    </div>
                  ) : null}
                </td>
                {/* The chip says what it is: no label on the card. */}
                <td className={`${td} max-xl:before:hidden`} data-label="Stage">
                  <StagePill stage={stage} />
                  {/* A block says nothing about a closed campaign: that one gave its last prize. */}
                  {counts.paused && c.closedAt === null ? <span className="text-[12.5px] text-white/70 xl:mt-2 xl:block xl:pl-1">Funder blocked</span> : null}
                </td>
                <td className={td} data-label="Waits on">
                  {owner ? (
                    <span className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{owner.label}</span>
                      <span className="text-white/60">{stepWithCount(step, c)}</span>
                      {owner.wallet && owner.wallet !== c.funderPubkey ? <Wallet pubkey={owner.wallet} /> : null}
                    </span>
                  ) : step.kind === "done" ? (
                    <span className="text-white/25">—</span>
                  ) : (
                    // Nobody can take a step, and the title says why.
                    <span className="text-white/60">{describeStep(step, c).title}</span>
                  )}
                </td>
                <td className={td} data-label="Funder">
                  <Wallet pubkey={c.funderPubkey} />
                </td>
                <td className={`${td} font-mono text-[12px] text-white/60`} data-label="Deadline">
                  {formatDateShort(c.deadlineAt)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
