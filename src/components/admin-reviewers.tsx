"use client";

import { useId } from "react";
import { publicEnv } from "@/config/public-env";
import { Button } from "@/components/ui/button";
import { HashChip } from "@/components/ui/hash-chip";
import { RowConfirm } from "./row-confirm";
import { useAdminAction } from "./use-admin-action";

export interface ReviewerAccessRow {
  pubkey: string;
  grantedAt: string;
  /** The ops wallet that granted the role; null when it came from the script. */
  grantedBy: string | null;
}

const field =
  "mt-2 w-full rounded-[16px] border border-white/15 bg-white/[0.04] px-4 py-3 font-mono text-[14.5px] text-text placeholder:text-white/50 focus-visible:border-white focus-visible:outline-white";

function Wallet({ pubkey }: { pubkey: string }) {
  return <HashChip value={pubkey} head={4} tail={4} href={publicEnv.explorerAccountUrl(pubkey)} />;
}

/** The wallets that hold the reviewer role for every campaign, and the operator's grant and revoke. */
export function AdminReviewers({ reviewers }: { reviewers: ReviewerAccessRow[] }) {
  const { busy, error, send } = useAdminAction("/api/admin/access", { pubkey: "Wallet" });
  const pubkeyId = useId();

  async function onGrant(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    if (await send("grant", { action: "grant_reviewer", pubkey: String(new FormData(form).get("pubkey") ?? "").trim() })) form.reset();
  }

  return (
    <div className="space-y-6">
      {error ? (
        <p role="alert" className="rounded-2xl border border-fail-line bg-fail-soft px-4 py-3 text-sm text-fail">
          {error}
        </p>
      ) : null}

      <form onSubmit={onGrant} className="max-w-2xl">
        <label htmlFor={pubkeyId} className="block font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">
          Wallet address
        </label>
        <input id={pubkeyId} name="pubkey" required minLength={56} maxLength={56} autoComplete="off" spellCheck={false} placeholder="G…" className={field} />
        <Button type="submit" className="mt-4" disabled={busy !== null} busy={busy === "grant"} busyLabel="Granting…">
          Grant reviewer role
        </Button>
      </form>

      {reviewers.length === 0 ? (
        <p className="rounded-[22px] border border-dashed border-white/12 px-5 py-7 text-sm text-white/60">No wallet has the reviewer role, so nobody can score a post.</p>
      ) : (
        <ul className="grid gap-3">
          {reviewers.map((r) => (
            <li key={r.pubkey} className="flex flex-wrap items-center justify-between gap-4 rounded-[24px] border border-white/[0.07] bg-[#0d0d0d] p-5">
              <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
                <Wallet pubkey={r.pubkey} />
                <p className="flex flex-wrap items-center gap-2 font-mono text-[11.5px] text-white/60">
                  {r.grantedBy ? (
                    <>
                      <span>Granted {r.grantedAt} by</span>
                      <Wallet pubkey={r.grantedBy} />
                    </>
                  ) : (
                    <span>{r.grantedAt} · granted with the script</span>
                  )}
                </p>
              </div>
              <RowConfirm
                label="Revoke"
                busyLabel="Revoking…"
                danger
                disabled={busy !== null}
                busy={busy === r.pubkey}
                onConfirm={() => send(r.pubkey, { action: "revoke_reviewer", pubkey: r.pubkey })}
              />
            </li>
          ))}
        </ul>
      )}
      <p className="text-[12.5px] leading-relaxed text-white/60">
        A revoked wallet can no longer open the review queue or record a decision. The decisions it already recorded stay.
      </p>
    </div>
  );
}
