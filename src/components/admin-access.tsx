"use client";

import Link from "next/link";
import { publicEnv } from "@/config/public-env";
import { Button } from "@/components/ui/button";
import { HashChip } from "@/components/ui/hash-chip";
import { Pill } from "@/components/ui/pill";
import { RowConfirm } from "./row-confirm";
import { useAdminAction } from "./use-admin-action";

export interface PendingRequestRow {
  id: string;
  pubkey: string;
  team: string;
  note: string;
  /** From the wallet's own profile, without the "@". */
  telegram: string | null;
  requestedAt: string;
}

export interface FunderAccessRow {
  pubkey: string;
  team: string | null;
  grantedAt: string;
}

export interface AccessLogRow {
  id: string;
  pubkey: string;
  /** Null on a block or unblock, which changes no role. */
  role: string | null;
  /** Campaign the changed grant was scoped to; null for a global grant. */
  campaignId: string | null;
  action: "grant" | "revoke" | "block" | "unblock";
  /** The reason given for a block; null otherwise. */
  reason: string | null;
  /** The ops wallet that acted; null when the change came from the script. */
  actor: string | null;
  via: "admin" | "script";
  at: string;
}

const th = "whitespace-nowrap px-4 py-3 text-left font-mono text-[10.5px] font-medium uppercase tracking-[0.16em] text-white/60 first:pl-6";
const tdWrap = "px-4 py-4 align-top first:pl-6";
// `relative` keeps absolutely placed children (the sr-only Revoke header) inside the scroller, so a phone does not scroll the page sideways.
const table = "relative overflow-x-auto rounded-[24px] border border-white/[0.07] bg-[#0d0d0d] [&_tbody_tr]:transition-colors [&_tbody_tr:hover]:bg-white/[0.02]";
const h3 = "font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-white/55";
const empty = "rounded-[22px] border border-dashed border-white/12 px-5 py-7 text-sm text-white/60";
/** Wallets, times and one-word values stay on one line; a narrow screen scrolls the table sideways instead. */
const td = `${tdWrap} whitespace-nowrap`;

const pageLink = "text-white/75 underline decoration-white/30 underline-offset-4 hover:text-text";
/** The admin page on one page of the pending requests, at their section. */
const requestsPageHref = (page: number | "newest") => `/admin${page === 1 ? "" : `?requests=${page}`}#access-heading`;

function Wallet({ pubkey }: { pubkey: string }) {
  return <HashChip value={pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(pubkey)} />;
}

/**
 * The operator's controls. Each button is one request to the admin route,
 * which checks the `ops` role again; the page reloads its data afterwards.
 * Nothing here decides on its own: every change is a click.
 */
export function AdminAccess({
  pending,
  funders,
  log,
  pendingPage,
  logCut,
}: {
  pending: PendingRequestRow[];
  funders: FunderAccessRow[];
  log: AccessLogRow[];
  /** Which page of the pending requests `pending` is, how many a page holds and whether more follow; null when all are shown. */
  pendingPage: { page: number | "newest"; size: number; more: boolean } | null;
  /** The number of entries shown when older ones exist than the page read; null when all are shown. */
  logCut: number | null;
}) {
  const { busy, error, send } = useAdminAction("/api/admin/access");

  return (
    <div className="space-y-12">
      {error ? (
        <p role="alert" className="rounded-2xl border border-fail-line bg-fail-soft px-4 py-3 text-sm text-fail">
          {error}
        </p>
      ) : null}

      <section className="space-y-4">
        <h3 className={h3}>Pending requests</h3>
        {pending.length === 0 ? (
          <p className={empty}>No pending requests.</p>
        ) : (
          <ul className="grid gap-4 lg:grid-cols-2">
            {pending.map((r) => (
              <li key={r.id} data-surface="paper" className="flex flex-col rounded-[28px] bg-paper p-6 text-paper-ink">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <p className="font-display text-[26px] leading-[0.95] [overflow-wrap:anywhere]" style={{ fontVariationSettings: `"wdth" 88, "wght" 820` }}>
                    {r.team}
                  </p>
                  <span className="rounded-full bg-[#000] [&>span]:border-0 [&>span]:bg-transparent [&>span]:text-white">
                    <Wallet pubkey={r.pubkey} />
                  </span>
                </div>
                <p className="mt-4 whitespace-pre-wrap break-words text-[15px] leading-relaxed">{r.note}</p>
                <p className="mt-3 font-mono text-[11.5px] text-black/65">
                  Requested {r.requestedAt}
                  {r.telegram ? ` · Telegram @${r.telegram}` : null}
                </p>
                <div className="mt-auto flex flex-wrap gap-2.5 pt-5 [&>button:last-child]:border-black/25 [&>button:last-child]:bg-transparent [&>button:last-child]:text-paper-ink [&>button:last-child:hover]:bg-black/5">
                  <Button
                    size="sm"
                    disabled={busy !== null}
                    busy={busy === `approve:${r.id}`}
                    busyLabel="Approving…"
                    onClick={() => send(`approve:${r.id}`, { action: "approve", requestId: r.id })}
                  >
                    Approve
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy !== null}
                    busy={busy === `reject:${r.id}`}
                    busyLabel="Rejecting…"
                    onClick={() => send(`reject:${r.id}`, { action: "reject", requestId: r.id })}
                  >
                    Reject
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {pendingPage !== null ? (
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] text-white/60">
            {pendingPage.page === "newest" ? (
              <>
                <span>Showing the {pending.length} newest pending requests.</span>
                <Link href={requestsPageHref(1)} className={pageLink}>
                  Oldest first
                </Link>
              </>
            ) : pendingPage.page === 1 ? (
              <span>Showing the {pendingPage.size} oldest pending requests.</span>
            ) : (
              <>
                <span>
                  Showing requests {(pendingPage.page - 1) * pendingPage.size + 1} to {(pendingPage.page - 1) * pendingPage.size + pending.length}, oldest first.
                </span>
                <Link href={requestsPageHref(pendingPage.page - 1)} className={pageLink}>
                  Older requests
                </Link>
              </>
            )}
            {pendingPage.page !== "newest" && pendingPage.more ? (
              <Link href={requestsPageHref(pendingPage.page + 1)} className={pageLink}>
                Newer requests
              </Link>
            ) : null}
            {pendingPage.page !== "newest" ? (
              <Link href={requestsPageHref("newest")} className={pageLink}>
                Newest first
              </Link>
            ) : null}
          </p>
        ) : null}
      </section>

      <section className="space-y-4">
        <h3 className={h3}>Funders</h3>
        {funders.length === 0 ? (
          <p className={empty}>No wallet has funder access.</p>
        ) : (
          <div className={table}>
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={th}>Wallet</th>
                  <th className={th}>Team</th>
                  <th className={th}>Granted</th>
                  <th className={th}>
                    <span className="sr-only">Revoke</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {funders.map((f) => (
                  <tr key={f.pubkey} className="border-t border-line">
                    <td className={td}>
                      <Wallet pubkey={f.pubkey} />
                    </td>
                    <td className={`${tdWrap} min-w-[10rem] font-semibold`}>{f.team ?? <span className="font-normal text-white/60">granted with the script</span>}</td>
                    <td className={td}>{f.grantedAt}</td>
                    <td className="px-4 py-4 pr-6 text-right align-top">
                      <RowConfirm
                        label="Revoke"
                        busyLabel="Revoking…"
                        danger
                        disabled={busy !== null}
                        busy={busy === `revoke:${f.pubkey}`}
                        onConfirm={() => send(`revoke:${f.pubkey}`, { action: "revoke", pubkey: f.pubkey })}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[12.5px] leading-relaxed text-white/60">
          A revoked wallet can no longer create, deploy or fund a campaign. It keeps final approval, release and close on
          campaigns it already funded, and can give up one it never funded.
        </p>
      </section>

      <section className="space-y-4">
        <h3 className={h3}>Access log</h3>
        {log.length === 0 ? (
          <p className={empty}>No role has been granted or revoked and no wallet blocked yet.</p>
        ) : (
          <div className={table}>
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <th className={th}>Time</th>
                  <th className={th}>Wallet</th>
                  <th className={th}>Role</th>
                  <th className={th}>Action</th>
                  <th className={th}>By</th>
                  <th className={th}>Reason</th>
                </tr>
              </thead>
              <tbody>
                {log.map((e) => (
                  <tr key={e.id} className="border-t border-line">
                    <td className={td}>{e.at}</td>
                    <td className={td}>
                      <Wallet pubkey={e.pubkey} />
                    </td>
                    <td className={td}>
                      {e.role ?? <span className="text-white/25">—</span>}
                      {e.campaignId ? <span className="text-white/60"> · campaign {e.campaignId}</span> : null}
                    </td>
                    <td className={td}>
                      <Pill tone={e.action === "grant" || e.action === "unblock" ? "pass" : "fail"}>{e.action}</Pill>
                    </td>
                    <td className={td}>{e.via === "script" || e.actor === null ? "script" : <Wallet pubkey={e.actor} />}</td>
                    <td className={`${tdWrap} min-w-[14rem] whitespace-pre-wrap break-words text-white/75`}>{e.reason ?? <span className="text-white/25">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {logCut !== null ? (
          <p className="text-[12.5px] text-white/60">Showing the {logCut} newest entries. Older entries stay in the access log table.</p>
        ) : null}
      </section>
    </div>
  );
}
