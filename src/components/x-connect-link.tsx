"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition, type ReactNode } from "react";
import { showOtherWay } from "@/domain/x-connect";

/**
 * The link that starts Sign in with X, to be placed in a wrapping flex row. A
 * plain link: the flow leaves the site by redirect, which a form post could
 * not do under the CSP's `form-action 'self'`.
 *
 * On a phone the X app can take the page over and never send the person back.
 * So when they return to this page after a tap it asks the server again, and
 * while the wallet is still not connected it names another way that works,
 * because the connection belongs to the wallet, not to the browser. Rendered
 * only while the wallet has no X account: once it has one, the page shows that
 * in its place.
 */
export function XConnectLink({ id, href, className, children }: { id?: string; href: string; className: string; children: ReactNode }) {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [tapped, setTapped] = useState(false);
  const [back, setBack] = useState(false);

  useEffect(() => {
    if (!tapped) return;
    function onReturn() {
      if (document.visibilityState !== "visible") return;
      setBack(true);
      startRefresh(() => router.refresh());
    }
    document.addEventListener("visibilitychange", onReturn);
    // The browser's Back button can restore the page as it was left, without a visibility change.
    window.addEventListener("pageshow", onReturn);
    return () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("pageshow", onReturn);
    };
  }, [router, tapped]);

  return (
    <>
      <a id={id} href={href} className={className} onClick={() => setTapped(true)}>
        {children}
      </a>
      {showOtherWay({ tapped, back, refreshing }) ? (
        <p role="status" className="basis-full text-[13px] text-white/70">
          X did not bring you back? Open Proofwork on a computer, connect this same wallet and connect X there once. This page will then show it.
        </p>
      ) : null}
    </>
  );
}
