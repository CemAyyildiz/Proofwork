"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState, useTransition, type KeyboardEvent } from "react";
import { publicEnv } from "@/config/public-env";
import { profileTabPath, promptTarget } from "@/domain/profile";
import { Avatar } from "@/components/profile/avatar";
import { shortKey } from "@/lib/format";
import { pageWallet } from "@/lib/page-wallet";
import { signedOut } from "@/lib/signed-out";
import { isSignatureRejection, walletErrorMessage } from "@/wallet/errors";
import { login, logout, WalletCancelled } from "@/wallet/kit";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { useFocusNext } from "@/components/use-focus-next";
import { useSignedOut } from "@/components/use-form-error";

const COPIED_MS = 1500;

const itemClass =
  "flex w-full items-center justify-between gap-3 rounded-full px-3.5 py-2.5 text-left text-sm font-medium text-text-2 hover:bg-white/5 hover:text-text focus-visible:bg-white/5 focus-visible:text-text";

export function WalletButton({
  pubkey: rendered,
  className,
  menuPlacement = "down",
  variant = "primary",
  inlineError = false,
}: {
  pubkey: string | null;
  className?: string;
  /** "secondary" for the nav, where the page's own yellow button is the one to press. */
  variant?: "primary" | "secondary";
  /** "up" opens the account menu above the button, for the sidebar foot. */
  menuPlacement?: "down" | "up";
  /** Show an error in the flow, above the button, where the page has room; in a header it floats beside it. */
  inlineError?: boolean;
}) {
  const router = useRouter();
  // The page was rendered for this wallet, but its sign-in may have ended since: then it is offered again, in place.
  const over = useSignedOut();
  const pubkey = over ? null : rendered;
  const [leaving, setLeaving] = useState(false);
  const [working, setWorking] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  // Busy until the next page is here, so a second press never opens the wallet list again.
  const busy = working || refreshing;
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const focusNext = useFocusNext();
  const [connectId, walletId] = [`${menuId}-connect`, `${menuId}-wallet`];

  /** The refresh after a press is still part of it. */
  const busyLabel = leaving ? "Disconnecting…" : working ? "Waiting for wallet…" : "Signing in…";

  /** Runs a wallet action; when it names a path, goes there. The refresh re-reads the session on every layout, the shared ones included. */
  async function run(what: "sign-in" | "disconnect", action: () => Promise<string | null>) {
    setLeaving(what === "disconnect");
    setWorking(true);
    setError(null);
    // Off while it runs, the button loses the focus: it goes to the one that is there afterwards.
    const [before, after] = what === "sign-in" ? [connectId, walletId] : [walletId, connectId];
    try {
      const to = await action();
      focusNext(after);
      startRefresh(() => {
        if (to) router.push(to);
        router.refresh();
      });
    } catch (e) {
      focusNext(before);
      if (!(e instanceof WalletCancelled)) setError(isSignatureRejection(e) ? "Signature cancelled in your wallet." : walletErrorMessage(e));
    } finally {
      setWorking(false);
    }
  }

  /** A wallet that was never asked for a profile goes to the prompt once, which brings it back here. Signing in on the prompt itself just shows it. */
  async function signIn(): Promise<string | null> {
    const { needsProfile } = await login();
    const { pathname, search, hash } = window.location;
    return promptTarget(needsProfile, pathname, search, hash);
  }

  // A menu link keeps the header, so a page may come back for a visitor who is not signed in under a header that still shows a wallet.
  useEffect(() => {
    // A connect button inside the page does not say which wallet the header above it shows.
    if (!inlineError) pageWallet.set(rendered);
    signedOut.set(rendered === null);
  }, [rendered, inlineError]);

  useEffect(() => {
    if (!open) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    function onPointerDown(e: PointerEvent) {
      if (e.target instanceof Node && !rootRef.current?.contains(e.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  useEffect(() => {
    if (copied === "idle") return;
    const t = setTimeout(() => setCopied("idle"), COPIED_MS);
    return () => clearTimeout(t);
  }, [copied]);

  function close() {
    setOpen(false);
    triggerRef.current?.focus();
  }

  function onMenuKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const i = items.findIndex((el) => el === document.activeElement);
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
      items[next]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      items[e.key === "Home" ? 0 : items.length - 1]?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  }

  async function onCopy(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      setCopied("copied");
    } catch {
      // Clipboard access denied or unavailable: say so inline instead of pretending.
      setCopied("failed");
    }
  }

  return (
    <div ref={rootRef} className={cx("relative flex items-center gap-3", className)}>
      {error ? (
        <span
          role="alert"
          className={cx(
            "flex items-start gap-2 text-[13px] leading-snug text-fail [overflow-wrap:anywhere]",
            inlineError
              ? "w-full"
              : cx(
                  "absolute z-50 w-64 rounded-[16px] border border-white/10 bg-[#111] py-2 pl-3.5 pr-1 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.9)]",
                  menuPlacement === "up" ? "bottom-full left-0 mb-2" : "right-0 top-full mt-2",
                ),
          )}
        >
          <span className="min-w-0 flex-1 py-1">{error}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setError(null)} className="grid size-8 shrink-0 place-items-center rounded-full text-white/60 hover:bg-white/10 hover:text-white">
            <span aria-hidden="true">×</span>
          </button>
        </span>
      ) : null}
      {pubkey ? (
        <>
          <button
            ref={triggerRef}
            id={walletId}
            type="button"
            disabled={busy}
            aria-haspopup="menu"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            aria-label={`Wallet ${pubkey}`}
            title={pubkey}
            onClick={() => setOpen((o) => !o)}
            className="flex h-11 items-center gap-2.5 rounded-full border border-white/10 bg-white/[0.06] pl-[5px] pr-3.5 font-mono text-[12.5px] font-medium text-text transition-colors duration-200 hover:bg-white/[0.12] disabled:opacity-50 md:h-[38px]"
          >
            <Avatar pubkey={pubkey} className="size-7 rounded-full" />
            <span aria-hidden="true">{busy ? busyLabel : shortKey(pubkey)}</span>
          </button>
          {open ? (
            <div
              ref={menuRef}
              id={menuId}
              role="menu"
              aria-label="Wallet"
              onKeyDown={onMenuKeyDown}
              className={cx(
                "absolute z-50 w-56 rounded-[20px] border border-white/10 bg-[#111] p-1.5 shadow-[0_30px_80px_-20px_rgba(0,0,0,0.9)]",
                menuPlacement === "up" ? "bottom-full left-0 mb-2" : "right-0 top-full mt-2",
              )}
            >
              <WalletMenuItems
                pubkey={pubkey}
                copied={copied}
                onCopy={() => void onCopy(pubkey)}
                onNavigate={() => setOpen(false)}
                onDisconnect={() => {
                  close();
                  void run("disconnect", async () => {
                    await logout();
                    return null;
                  });
                }}
              />
            </div>
          ) : null}
        </>
      ) : (
        <Button id={connectId} size="sm" variant={variant} busy={busy} busyLabel={busyLabel} onClick={() => run("sign-in", signIn)}>
          Connect wallet
        </Button>
      )}
    </div>
  );
}

/**
 * The wallet menu's items, in order: the wallet's own pages first (Account,
 * My submissions, Settings), then what acts on the address (copy, explorer),
 * then Disconnect.
 */
export function WalletMenuItems({
  pubkey,
  copied,
  onCopy,
  onNavigate,
  onDisconnect,
}: {
  pubkey: string;
  copied: "idle" | "copied" | "failed";
  onCopy: () => void;
  onNavigate: () => void;
  onDisconnect: () => void;
}) {
  return (
    <>
      <Link role="menuitem" tabIndex={-1} href={profileTabPath("overview")} className={cx(itemClass, "font-semibold text-text")} onClick={onNavigate}>
        Account
        <Avatar pubkey={pubkey} className="size-5 rounded-[6px]" />
      </Link>
      <Link role="menuitem" tabIndex={-1} href={profileTabPath("submissions")} className={itemClass} onClick={onNavigate}>
        My submissions
      </Link>
      <Link role="menuitem" tabIndex={-1} href={profileTabPath("settings")} className={itemClass} onClick={onNavigate}>
        Settings
      </Link>
      <span role="separator" className="mx-3 my-1 block h-px bg-white/[0.08]" />
      <button type="button" role="menuitem" tabIndex={-1} className={itemClass} onClick={onCopy}>
        Copy address
        <span className="font-mono text-[11px] text-muted" aria-live="polite">
          {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : ""}
        </span>
      </button>
      <a role="menuitem" tabIndex={-1} href={publicEnv.explorerAccountUrl(pubkey)} target="_blank" rel="noreferrer" className={itemClass} onClick={onNavigate}>
        View on explorer
        <span aria-hidden="true" className="text-muted">
          ↗
        </span>
      </a>
      <button type="button" role="menuitem" tabIndex={-1} className={cx(itemClass, "text-fail hover:text-fail focus-visible:text-fail")} onClick={onDisconnect}>
        Disconnect
      </button>
    </>
  );
}
