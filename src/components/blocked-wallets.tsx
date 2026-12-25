"use client";

import Link from "next/link";
import { useId } from "react";
import { publicEnv } from "@/config/public-env";
import { Button } from "@/components/ui/button";
import { HashChip } from "@/components/ui/hash-chip";
import { RowConfirm } from "./row-confirm";
import { useAdminAction } from "./use-admin-action";

export interface BlockedWalletRow {
  pubkey: string;
  reason: string;
  blockedAt: string;
  /** The ops wallet that blocked it. */
  blockedBy: string | null;
  /** The X accounts it has or had, each with the address of its profile. */
  xAccounts: Array<{ id: string; href: string }>;
  /** Funded campaigns of this wallet that are not closed. */
  campaigns: Array<{ slug: string; title: string }>;
}

const field =
  "mt-2 w-full rounded-[16px] border border-white/15 bg-white/[0.04] px-4 py-3 text-[14.5px] text-text placeholder:text-white/50 focus-visible:border-white focus-visible:outline-white";
const label = "block font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60";
const h3 = "font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-white/55";
const empty = "rounded-[22px] border border-dashed border-white/12 px-5 py-7 text-sm text-white/60";

function Wallet({ pubkey }: { pubkey: string }) {
  return <HashChip value={pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(pubkey)} />;
}

/** What the block does to the campaigns this wallet funds. The money in their escrows stays the funder's to pay out and close. */
function HeldCampaigns({ campaigns }: { campaigns: BlockedWalletRow["campaigns"] }) {
  return (
    <div className="max-w-[62ch] space-y-1.5 text-[13.5px] leading-relaxed text-white/75">
      <p>
        Funds{" "}
        {campaigns.map((c, i) => (
          <span key={c.slug}>
            {i > 0 ? ", " : null}
            <Link href={`/c/${c.slug}`} className="underline decoration-white/30 underline-offset-4 hover:text-text">
              {c.title}
            </Link>
          </span>
        ))}
        .
      </p>
      <p>
        {campaigns.length === 1 ? "It takes" : "Each takes"} no new posts and can give no new prizes while this wallet is blocked. The funder can still release prizes already approved and close it. The dispute
        resolver then returns the rest of the budget to the funder, on this page.
      </p>
    </div>
  );
}

/**
 * The operator's block form and the blocked wallets. Each change is one
 * request to /api/admin/block, which checks the `ops` role again; the page
 * reloads its data afterwards. The limits mirror `blockSchema`.
 */
export function BlockedWallets({
  blocked,
  cut,
}: {
  blocked: BlockedWalletRow[];
  /** The number of wallets shown when more are blocked than the page read; null when all are shown. */
  cut: number | null;
}) {
  const { busy, error, send } = useAdminAction("/api/admin/block", { pubkey: "Wallet", reason: "Reason" });
  const pubkeyId = useId();
  const reasonId = useId();

  async function onBlock(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    if (await send("block", { pubkey: String(f.get("pubkey") ?? "").trim(), reason: f.get("reason") })) form.reset();
  }

  return (
    <div className="space-y-10">
      {error ? (
        <p role="alert" className="rounded-2xl border border-fail-line bg-fail-soft px-4 py-3 text-sm text-fail">
          {error}
        </p>
      ) : null}

      <form onSubmit={onBlock} className="max-w-2xl">
        <label htmlFor={pubkeyId} className={label}>
          Wallet address
        </label>
        <input id={pubkeyId} name="pubkey" required minLength={56} maxLength={56} autoComplete="off" spellCheck={false} placeholder="G…" className={`${field} font-mono`} />
        <label htmlFor={reasonId} className={`${label} mt-5`}>
          Reason
        </label>
        <textarea id={reasonId} name="reason" required minLength={3} maxLength={500} rows={3} className={field} placeholder="What this wallet did. The wallet sees this text." />
        <Button type="submit" variant="danger" className="mt-5" disabled={busy !== null} busy={busy === "block"} busyLabel="Blocking…">
          Block wallet
        </Button>
      </form>

      <section className="space-y-4">
        <h3 className={h3}>Blocked wallets</h3>
        {blocked.length === 0 ? (
          <p className={empty}>No wallet is blocked.</p>
        ) : (
          <ul className="grid gap-3">
            {blocked.map((b) => (
              <li key={b.pubkey} className="flex flex-wrap items-start justify-between gap-4 rounded-[24px] border border-white/[0.07] bg-[#0d0d0d] p-5">
                <div className="min-w-0 space-y-2">
                  <Wallet pubkey={b.pubkey} />
                  <p className="whitespace-pre-wrap break-words text-[14.5px] leading-relaxed">{b.reason}</p>
                  {b.xAccounts.length > 0 ? (
                    <p className="text-[13.5px] leading-relaxed text-white/75">
                      Has or had {b.xAccounts.length === 1 ? "X account" : "X accounts"}{" "}
                      {b.xAccounts.map((x, i) => (
                        <span key={x.id}>
                          {i > 0 ? ", " : null}
                          <a href={x.href} target="_blank" rel="noopener noreferrer" className="font-mono text-[12.5px] underline decoration-white/30 underline-offset-4 hover:text-text">
                            {x.id}
                          </a>
                        </span>
                      ))}
                    </p>
                  ) : null}
                  {b.campaigns.length > 0 ? <HeldCampaigns campaigns={b.campaigns} /> : null}
                  <p className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-white/60">
                    Blocked {b.blockedAt}
                    {b.blockedBy ? (
                      <>
                        <span>by</span>
                        <Wallet pubkey={b.blockedBy} />
                      </>
                    ) : null}
                  </p>
                </div>
                <RowConfirm
                  label="Unblock"
                  busyLabel="Unblocking…"
                  disabled={busy !== null}
                  busy={busy === `unblock:${b.pubkey}`}
                  onConfirm={() => send(`unblock:${b.pubkey}`, { pubkey: b.pubkey }, "DELETE")}
                />
              </li>
            ))}
          </ul>
        )}
        {cut !== null ? <p className="text-[12.5px] text-white/60">Showing the {cut} newest blocks. Older blocked wallets stay blocked and are not listed here.</p> : null}
      </section>
    </div>
  );
}
