"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import { publicEnv } from "@/config/public-env";
import { Button } from "@/components/ui/button";
import { HashChip } from "@/components/ui/hash-chip";

export interface BlockedWalletRow {
  pubkey: string;
  reason: string;
  blockedAt: string;
  /** The ops wallet that blocked it. */
  blockedBy: string | null;
}

const field =
  "mt-2 w-full rounded-[16px] border border-white/15 bg-white/[0.04] px-4 py-3 text-[14.5px] text-text placeholder:text-white/35 focus-visible:border-white focus-visible:outline-white";
const label = "block font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60";
const h3 = "font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-white/55";
const empty = "rounded-[22px] border border-dashed border-white/12 px-5 py-7 text-sm text-white/60";

function Wallet({ pubkey }: { pubkey: string }) {
  return <HashChip value={pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(pubkey)} />;
}

type ApiError = { message?: string; details?: { issues?: Array<{ path: unknown[]; message: string }> } };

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
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pubkeyId = useId();
  const reasonId = useId();

  async function send(key: string, method: "POST" | "DELETE", body: Record<string, unknown>): Promise<boolean> {
    setBusy(key);
    setError(null);
    try {
      const res = await fetch("/api/admin/block", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      // A proxy error page is not JSON: fall back to the status.
      const json = (await res.json().catch(() => ({}))) as ApiError;
      if (!res.ok) {
        const issue = json.details?.issues?.[0];
        throw new Error(issue ? `${issue.path.join(".")}: ${issue.message}` : (json.message ?? `request failed (${res.status})`));
      }
      setConfirming(null);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed");
      return false;
    } finally {
      setBusy(null);
      // Also after a refusal: it usually means the list on screen is out of date.
      router.refresh();
    }
  }

  async function onBlock(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    if (await send("block", "POST", { pubkey: String(f.get("pubkey") ?? "").trim(), reason: f.get("reason") })) form.reset();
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
                {confirming === b.pubkey ? (
                  <div className="flex flex-wrap gap-2.5">
                    <Button
                      size="sm"
                      disabled={busy !== null}
                      busy={busy === `unblock:${b.pubkey}`}
                      busyLabel="Unblocking…"
                      onClick={() => send(`unblock:${b.pubkey}`, "DELETE", { pubkey: b.pubkey })}
                    >
                      Confirm unblock
                    </Button>
                    <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => setConfirming(null)}>
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => setConfirming(b.pubkey)}>
                    Unblock
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {cut !== null ? <p className="text-[12.5px] text-white/60">Showing the {cut} newest blocks. Older blocked wallets stay blocked and are not listed here.</p> : null}
      </section>
    </div>
  );
}
