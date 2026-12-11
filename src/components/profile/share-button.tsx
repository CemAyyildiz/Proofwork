"use client";

import { useEffect, useState } from "react";
import { cx } from "@/components/ui/cx";

const SHOWN_MS = 1800;

type State = "idle" | "copied" | "failed";

/**
 * Shares a page of this site by its link: the phone's share sheet on a touch
 * screen, the clipboard everywhere else. The link is built from the address
 * the page was opened on, so it is right on every deployment.
 */
export function ShareButton({ path, label = "Share", className }: { path: string; label?: string; className?: string }) {
  const [state, setState] = useState<State>("idle");

  useEffect(() => {
    if (state === "idle") return;
    const t = setTimeout(() => setState("idle"), SHOWN_MS);
    return () => clearTimeout(t);
  }, [state]);

  async function onShare() {
    const url = new URL(path, window.location.origin).toString();
    if (typeof navigator.share === "function" && window.matchMedia("(pointer: coarse)").matches) {
      try {
        await navigator.share({ url });
        return;
      } catch (e) {
        // Closing the sheet is not a failure; anything else falls back to the clipboard.
        if (e instanceof DOMException && e.name === "AbortError") return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      setState("copied");
    } catch {
      // Clipboard access denied or unavailable: say so instead of pretending.
      setState("failed");
    }
  }

  return (
    <button type="button" onClick={() => void onShare()} className={cx("inline-flex min-h-11 items-center gap-2", className)}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M10 14a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5" />
        <path d="M14 10a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5" />
      </svg>
      <span>{state === "copied" ? "Link copied" : state === "failed" ? "Copy failed" : label}</span>
      <span className="sr-only" aria-live="polite">
        {state === "copied" ? "Link copied" : state === "failed" ? "Copy failed" : ""}
      </span>
    </button>
  );
}
