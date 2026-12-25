"use client";

import { useRouter } from "next/navigation";
import { useId, useState } from "react";
import type { XNotice } from "@/components/contributor-state";
import { settingsCard } from "@/components/settings-section";
import { Button, buttonClasses } from "@/components/ui/button";
import { useFocusNext } from "@/components/use-focus-next";
import { useFormError } from "@/components/use-form-error";
import { XConnectLink } from "@/components/x-connect-link";
import { XDataLink, XNoticeText } from "@/components/x-notice";
import { connectPath, PROFILE_RETURN } from "@/domain/x-connect";
import { fetchOrSay, MAYBE_SAVED } from "@/lib/send-json";

/**
 * The wallet's X connection, the body of the settings page's X account
 * section (the page gives it its heading). Connected: since when, and a
 * disconnect that asks once more inline before it posts. The server refuses
 * while a submission is in flight and the reason is shown here. Not connected:
 * the link that starts Sign in with X and comes back to this page.
 */
export function XAccountSection({
  wallet,
  connectedSince,
  available,
  notice,
}: {
  wallet: string;
  /** When the binding was made, already formatted by the server. Null = not connected. */
  connectedSince: string | null;
  available: boolean;
  notice: XNotice | null;
}) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useFormError();
  const [said, setSaid] = useState("");
  const disconnectId = useId();
  const keepId = useId();
  const connectId = useId();
  const focusNext = useFocusNext();

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetchOrSay("/api/x/disconnect", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { message?: string } | null;
        setError(json?.message ?? `request failed (${res.status})`);
        return;
      }
      setSaid("X account disconnected.");
      // It comes with the refresh.
      focusNext(connectId);
      setConfirming(false);
      router.refresh();
    } catch {
      setError(MAYBE_SAVED);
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
      <XNoticeText notice={notice} className="text-[13px]" />
    ) : null;

  return (
    <div className={settingsCard}>
      <p role="status" className="sr-only">
        {said}
      </p>
      {connectedSince !== null ? (
        <>
          <p className="text-[14px] text-white/75">
            <span className="font-semibold text-white">Connected</span>{" "}
            since {connectedSince}. Proofwork keeps the account&apos;s ID and when it was connected, nothing else from X.
          </p>
          <p className="text-[13.5px] text-white/55">
            Disconnect it to move it to another wallet. Not possible while a campaign is still open in which your post is in review, has passed, or
            can still get its re-review. The account still counts as having entered the campaigns it already entered.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            {confirming ? (
              <>
                <Button variant="danger" size="sm" busy={busy} busyLabel="Disconnecting…" onClick={() => void disconnect()}>
                  Disconnect X
                </Button>
                <Button
                  id={keepId}
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    focusNext(disconnectId);
                    setConfirming(false);
                  }}
                >
                  Keep it
                </Button>
              </>
            ) : (
              <Button
                id={disconnectId}
                variant="secondary"
                size="sm"
                onClick={() => {
                  setError(null);
                  setSaid("");
                  focusNext(keepId);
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
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <XConnectLink id={connectId} href={connectPath(PROFILE_RETURN, wallet)} className={buttonClasses("secondary", "sm")}>
              Connect X
            </XConnectLink>
            <XDataLink />
          </div>
        </>
      ) : (
        <p className="text-[14px] text-white/60">Not connected. Connecting X is not available yet.</p>
      )}
      {message}
    </div>
  );
}
