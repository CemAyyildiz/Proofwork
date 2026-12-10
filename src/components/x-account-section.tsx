"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import type { XNotice } from "@/components/contributor-state";
import { Button, buttonClasses } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { PROFILE_RETURN } from "@/domain/x-connect";

/**
 * The wallet's X connection on the profile page. Connected: since when, and a
 * disconnect that asks once more inline before it posts. The server refuses
 * while a submission is in flight and the reason is shown here. Not connected:
 * a plain link that starts Sign in with X and comes back to this page (a link,
 * because the flow leaves the site by redirect, which a form post could not do
 * under the CSP's `form-action 'self'`).
 */
export function XAccountSection({
  connectedSince,
  available,
  notice,
}: {
  /** When the binding was made, already formatted by the server. Null = not connected. */
  connectedSince: string | null;
  available: boolean;
  notice: XNotice | null;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/x/disconnect", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        setError(json?.message ?? `request failed (${res.status})`);
        return;
      }
      setConfirming(false);
      router.refresh();
    } catch {
      setError("The request did not reach Proofwork. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const message =
    error !== null ? (
      <p role="alert" className="text-[13px] font-medium text-fail">
        {error}
      </p>
    ) : notice ? (
      <p role={notice.tone === "fail" ? "alert" : "status"} className={cx("text-[13px]", notice.tone === "fail" ? "text-fail" : "text-white/60")}>
        {notice.text}
      </p>
    ) : null;

  return (
    <section aria-labelledby="x-account" className="max-w-[720px] space-y-4 rounded-[30px] border border-white/[0.07] bg-[#0d0d0d] p-5 sm:p-8">
      <h2 id="x-account" className="font-display text-[1.6rem] leading-none" style={{ fontVariationSettings: '"wdth" 88, "wght" 800' }}>
        X account
      </h2>
      {connectedSince !== null ? (
        <>
          <p className="text-[14px] text-white/75">
            <span className="font-semibold text-white">Connected</span>{" "}
            since {connectedSince}. Proofwork keeps only the account&apos;s ID.
          </p>
          <p className="text-[13.5px] text-white/55">
            Disconnect it to move it to another wallet. Not possible while one of your submissions is in review or awaiting payout. The account
            still counts as having entered the campaigns it already entered.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {confirming ? (
              <>
                <Button variant="danger" size="sm" busy={busy} busyLabel="Disconnecting…" onClick={() => void disconnect()}>
                  Disconnect X
                </Button>
                <Button variant="secondary" size="sm" disabled={busy} onClick={() => setConfirming(false)}>
                  Keep it
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setError(null);
                  setConfirming(true);
                }}
              >
                Disconnect
              </Button>
            )}
          </div>
        </>
      ) : available ? (
        <>
          <p className="text-[14px] text-white/75">Not connected. You need it to submit, and only a post written by that account is accepted.</p>
          <a href={`/api/x/connect?slug=${PROFILE_RETURN}`} className={buttonClasses("secondary", "sm")}>
            Connect X
          </a>
        </>
      ) : (
        <p className="text-[14px] text-white/60">Not connected. Connecting X is not available yet.</p>
      )}
      {message}
    </section>
  );
}
