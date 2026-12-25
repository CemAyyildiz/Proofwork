"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { dangerCard, settingsCard } from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { HashChip } from "@/components/ui/hash-chip";
import { useFocusNext } from "@/components/use-focus-next";
import { useSaid } from "@/components/use-form-error";
import { publicEnv } from "@/config/public-env";
import { fetchOrSay, MAYBE_SAVED } from "@/lib/send-json";
import { logout } from "@/wallet/kit";
import { canTake, readAccount, usdcRoom, type AccountState } from "@/wallet/onboarding";

const horizon = { horizonUrl: publicEnv.horizonUrl, usdcIssuer: publicEnv.usdcIssuer };

type Check = { status: "checking" } | { status: "unreachable" } | { status: "read"; account: AccountState };

const TRUSTLINE_TEXT: Record<AccountState["kind"], string> = {
  "no-account": `Not activated: the account does not exist on ${publicEnv.networkName} yet, so it cannot hold USDC.`,
  "no-trustline": "No USDC trustline, so payouts cannot reach this wallet. Add it from the page of a campaign you are entering or waiting on.",
  ready: "USDC trustline open. Payouts can reach this wallet.",
};

/** Far above any prize, so a limit that leaves this much room is not worth a word. */
const PLENTY = "1000000";

/** What the wallet's USDC trustline means for its payouts. No amount is known here, so a low limit is said as it is. */
function trustlineText(account: AccountState): string {
  if (account.kind !== "ready" || canTake(account.line, PLENTY)) return TRUSTLINE_TEXT[account.kind];
  const room = usdcRoom(account.line);
  return room === "0"
    ? "USDC trustline open, but it is at its limit, so payouts cannot reach this wallet. Raise the limit from the page of a campaign you are entering or waiting on."
    : `USDC trustline open, with room for ${room} USDC. A larger payout cannot reach this wallet until its limit is raised.`;
}

/**
 * The session wallet: address, network and its USDC trustline, read from
 * Horizon in the browser as `WalletOnboarding` does. The server is not asked.
 */
export function WalletSection({ address }: { address: string }) {
  const [check, setCheck] = useState<Check>({ status: "checking" });
  const [fullShown, setFullShown] = useState(false);
  const fullId = useId();
  const seq = useRef(0);

  const recheck = useCallback(async () => {
    const mine = ++seq.current;
    let next: Check;
    try {
      next = { status: "read", account: await readAccount(address, horizon) };
    } catch {
      next = { status: "unreachable" };
    }
    if (mine === seq.current) setCheck(next);
  }, [address]);

  useEffect(() => {
    void recheck();
  }, [recheck]);

  return (
    <div className={settingsCard}>
      <dl className="grid gap-x-8 gap-y-6 text-[14px] md:grid-cols-[minmax(0,1.3fr)_minmax(0,0.7fr)]">
        <div className="min-w-0">
          <dt className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Address</dt>
          <dd className="mt-2 space-y-2">
            <span className="flex flex-wrap items-center gap-2">
              <HashChip value={address} head={6} tail={6} href={publicEnv.explorerAccountUrl(address)} className="h-11 md:h-9" />
              <button
                type="button"
                aria-expanded={fullShown}
                aria-controls={fullId}
                onClick={() => setFullShown((v) => !v)}
                className="inline-flex min-h-11 items-center rounded-full px-3 text-[13px] font-semibold text-white/60 hover:bg-white/[0.05] hover:text-white"
              >
                {fullShown ? "Hide full address" : "Show full address"}
              </button>
            </span>
            <code id={fullId} hidden={!fullShown} className="block rounded-[14px] bg-white/[0.04] px-3.5 py-2.5 font-mono text-[12.5px] text-white/85 [overflow-wrap:anywhere]">
              {address}
            </code>
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Network</dt>
          <dd className="mt-2 text-white/80">{publicEnv.networkName}</dd>
        </div>
        <div className="md:col-span-2">
          <dt className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">USDC trustline</dt>
          <dd className="mt-2 text-white/80" aria-live="polite">
            {check.status === "checking" ? (
              "Reading the wallet on Stellar…"
            ) : check.status === "unreachable" ? (
              <span className="flex flex-wrap items-center gap-3">
                Stellar did not answer.
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setCheck({ status: "checking" });
                    void recheck();
                  }}
                >
                  Check again
                </Button>
              </span>
            ) : (
              trustlineText(check.account)
            )}
          </dd>
        </div>
      </dl>
    </div>
  );
}

const OVER_HERE = "Your sign-in in this browser was already over, so your other devices were not signed out. Connect your wallet again and press this once more.";

/** Signing out revokes every session of the wallet (the existing logout), then leaves the workspace. It stays when it could not, and says so. */
export function SessionsSection() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      if (!(await logout())) throw new Error(OVER_HERE);
      router.push("/");
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sign-out failed. Try again.");
      setBusy(false);
    }
  }

  return (
    <div className={settingsCard}>
      <p className="text-[14px] text-white/75">
        A sign-in lasts 24 hours in the browser that made it. Signing out ends every session of this wallet, on every device, at once.
      </p>
      <Button variant="secondary" size="sm" busy={busy} busyLabel="Signing out…" onClick={() => void signOut()}>
        Sign out on all devices
      </Button>
      {error ? (
        <p role="alert" className="text-[13px] font-medium text-fail">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The file name the server sent, or the same shape built here if it is missing. */
function filenameOf(res: Response): string {
  const match = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "");
  return match?.[1] ?? `proofwork-${publicEnv.network}.json`;
}

async function failure(res: Response): Promise<string> {
  if (res.status === 429) return "Too many requests. Try again in a minute.";
  const json = (await res.json().catch(() => null)) as { message?: string } | null;
  return json?.message ?? `request failed (${res.status})`;
}

type DataAction = "download" | "erase";

/**
 * Download the wallet's data as JSON, and, in a red-bordered danger zone after
 * it, erase the profile fields after an inline second confirm. One action runs
 * at a time. What is stored is on `/data`.
 */
export function DataSection({
  erased,
}: {
  /** The page was loaded after an erase (`?erased=1`), and nothing was saved since. */
  erased: boolean;
}) {
  const [busy, setBusy] = useState<DataAction | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useSaid<{ on: DataAction; text: string }>();
  const eraseId = useId();
  const keepId = useId();
  const focusNext = useFocusNext();

  async function download() {
    setBusy("download");
    setError(null);
    try {
      const res = await fetchOrSay("/api/me/export", { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) {
        setError({ on: "download", text: await failure(res) });
        return;
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = filenameOf(res);
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Revoked well after the click: some browsers cancel a download whose URL is revoked at once.
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    } catch {
      setError({ on: "download", text: "The download did not finish. Check your connection and try again." });
    } finally {
      setBusy(null);
    }
  }

  async function erase() {
    setBusy("erase");
    setError(null);
    try {
      const res = await fetchOrSay("/api/profile/erase", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) {
        setError({ on: "erase", text: await failure(res) });
        setBusy(null);
        return;
      }
      // A full load, not a refresh: the profile form's fields keep what was typed until the page is rebuilt.
      // The buttons stay busy until the new page replaces this one, which says the fields were erased.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load is the point, see above
      window.location.assign("/profile?tab=settings&section=privacy&erased=1");
    } catch {
      setError({ on: "erase", text: MAYBE_SAVED });
      setBusy(null);
    }
  }

  const alert = (on: DataAction) =>
    error?.on === on ? (
      <p role="alert" className="text-[13px] font-medium text-fail">
        {error.text}
      </p>
    ) : null;

  return (
    <>
      <div className={settingsCard}>
        <p className="max-w-[68ch] text-[14px] text-white/75">
          Download the records Proofwork keeps about this wallet as a JSON file: profile, X connection history, submissions with their decisions and
          payouts, funder requests and roles. Of your sign-ins, only the first and the last time are in the file.
        </p>
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <Button variant="secondary" size="sm" busy={busy === "download"} busyLabel="Preparing…" disabled={busy !== null} onClick={() => void download()}>
            Download your data
          </Button>
          <Link href="/data" className="inline-flex min-h-11 items-center rounded-sm text-[13px] font-semibold text-accent underline-offset-4 hover:underline">
            What Proofwork stores, and who sees it →
          </Link>
        </div>
        {alert("download")}
      </div>

      <div className={dangerCard}>
        <h3 className="flex items-center gap-2.5 font-mono text-[11px] font-semibold uppercase tracking-[0.18em] text-fail">
          <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M12 3l10 18H2z" />
            <path d="M12 10v5M12 18h.01" />
          </svg>
          Danger zone
        </h3>
        <div className="grid gap-5 md:grid-cols-[minmax(0,1fr)_auto] md:items-center md:gap-10">
          <div>
            <p className="font-display text-[1.35rem] leading-tight text-white" style={{ fontVariationSettings: '"wdth" 90, "wght" 780' }}>
              Erase your profile
            </p>
            <p className="mt-2 max-w-[68ch] text-[14px] text-white/70">
              Clears your name, bio, Telegram, city and country, and takes down your public page. Submissions, review decisions and payouts stay: they
              are records other people rely on, and decisions and payouts are on Stellar.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3 md:justify-end">
            {confirming ? (
              <>
                <Button variant="danger" size="sm" busy={busy === "erase"} busyLabel="Erasing…" disabled={busy !== null} onClick={() => void erase()}>
                  Erase profile fields
                </Button>
                <Button
                  id={keepId}
                  variant="secondary"
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => {
                    focusNext(eraseId);
                    setConfirming(false);
                  }}
                >
                  Keep them
                </Button>
              </>
            ) : (
              <Button
                id={eraseId}
                variant="danger"
                size="sm"
                disabled={busy !== null}
                onClick={() => {
                  setError(null);
                  focusNext(keepId);
                  setConfirming(true);
                }}
              >
                Erase profile
              </Button>
            )}
          </div>
        </div>
        {error?.on === "erase" ? (
          alert("erase")
        ) : erased && !confirming ? (
          <p role="status" className="text-[13px] text-white/75">
            Profile fields erased.
          </p>
        ) : null}
      </div>
    </>
  );
}
