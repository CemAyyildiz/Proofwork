"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { settingsCard } from "@/components/settings-section";
import { Button } from "@/components/ui/button";
import { publicEnv } from "@/config/public-env";
import { logout } from "@/wallet/kit";
import { readAccount, type AccountState } from "@/wallet/onboarding";

const horizon = { horizonUrl: publicEnv.horizonUrl, usdcIssuer: publicEnv.usdcIssuer };

type Check = { status: "checking" } | { status: "unreachable" } | { status: "read"; account: AccountState };

const TRUSTLINE_TEXT: Record<AccountState["kind"], string> = {
  "no-account": `Not activated: the account does not exist on ${publicEnv.networkName} yet, so it cannot hold USDC.`,
  "no-trustline": "No USDC trustline. Add it from a campaign page before you submit, or payouts cannot reach this wallet.",
  ready: "USDC trustline open. Payouts can reach this wallet.",
};

/**
 * The session wallet: address, network and its USDC trustline, read from
 * Horizon in the browser as `WalletOnboarding` does. The server is not asked.
 */
export function WalletSection({ address }: { address: string }) {
  const [check, setCheck] = useState<Check>({ status: "checking" });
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
      <dl className="grid gap-4 text-[14px]">
        <div>
          <dt className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Address</dt>
          <dd className="mt-1.5 font-mono text-[13px] text-white [overflow-wrap:anywhere]">
            {address}{" "}
            <a href={publicEnv.explorerAccountUrl(address)} target="_blank" rel="noreferrer" className="whitespace-nowrap font-sans text-[13px] font-semibold text-accent hover:underline">
              View on explorer ↗
            </a>
          </dd>
        </div>
        <div>
          <dt className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">Network</dt>
          <dd className="mt-1.5 text-white/80">{publicEnv.networkName}</dd>
        </div>
        <div>
          <dt className="font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-white/60">USDC trustline</dt>
          <dd className="mt-1.5 text-white/80" aria-live="polite">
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
              TRUSTLINE_TEXT[check.account.kind]
            )}
          </dd>
        </div>
      </dl>
    </div>
  );
}

/** Signing out revokes every session of the wallet (the existing logout), then leaves the workspace. */
export function SessionsSection() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function signOut() {
    setBusy(true);
    setError(null);
    try {
      await logout();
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

/**
 * Download the wallet's data as JSON, and erase the profile fields after an
 * inline second confirm. What is stored is on `/data`.
 */
export function DataSection({
  erased,
}: {
  /** The page was loaded right after an erase (`?erased=1`). */
  erased: boolean;
}) {
  const [busy, setBusy] = useState<"download" | "erase" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function download() {
    setBusy("download");
    setError(null);
    try {
      const res = await fetch("/api/me/export", { credentials: "same-origin", cache: "no-store" });
      if (!res.ok) {
        setError(await failure(res));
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
      setError("The request did not reach Proofwork. Try again.");
    } finally {
      setBusy(null);
    }
  }

  async function erase() {
    setBusy("erase");
    setError(null);
    try {
      const res = await fetch("/api/profile/erase", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!res.ok) {
        setError(await failure(res));
        setBusy(null);
        return;
      }
      // A full load, not a refresh: the profile form's fields keep what was typed until the page is rebuilt.
      // The buttons stay busy until the new page replaces this one, which says the fields were erased.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load is the point, see above
      window.location.assign("/profile?erased=1#data");
    } catch {
      setError("The request did not reach Proofwork. Try again.");
      setBusy(null);
    }
  }


  return (
    <div className={settingsCard}>
      <p className="text-[14px] text-white/75">
        Download everything Proofwork stores about this wallet as a JSON file: profile, X connection history, submissions with their decisions and
        payouts, funder requests and roles.
      </p>
      <Button variant="secondary" size="sm" busy={busy === "download"} busyLabel="Preparing…" disabled={busy !== null} onClick={() => void download()}>
        Download your data
      </Button>
      <hr className="border-white/[0.07]" />
      <p className="text-[14px] text-white/75">
        Erasing clears your name, bio, Telegram, city and country, and takes down your public page. Submissions, review decisions and payouts stay:
        they are records other people rely on, and decisions and payouts are on Stellar.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        {confirming ? (
          <>
            <Button variant="danger" size="sm" busy={busy === "erase"} busyLabel="Erasing…" disabled={busy !== null} onClick={() => void erase()}>
              Erase profile fields
            </Button>
            <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => setConfirming(false)}>
              Keep them
            </Button>
          </>
        ) : (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy !== null}
            onClick={() => {
              setError(null);
              setConfirming(true);
            }}
          >
            Erase profile
          </Button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-[13px] font-medium text-fail">
          {error}
        </p>
      ) : erased && !confirming ? (
        <p role="status" className="text-[13px] text-white/75">
          Profile fields erased.
        </p>
      ) : null}
      <p className="text-[13px] text-white/55">
        <Link href="/data" className="font-semibold text-accent underline-offset-4 hover:underline">
          What Proofwork stores, and who sees it →
        </Link>
      </p>
    </div>
  );
}
