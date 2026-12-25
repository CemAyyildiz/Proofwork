"use client";

import Script from "next/script";

type View = { type: "pageview" | "event"; url: string };

declare global {
  interface Window {
    /** Vercel's counting script: a queue until it has loaded. */
    va?: (...call: ["beforeSend", (view: View) => View]) => void;
    vaq?: unknown[];
  }
}

/** A wallet's address anywhere in a link: in the path of its public page, or in the page to go on to after the welcome steps. */
const WALLET_ADDRESS = /G[A-Z2-7]{55}/gi;

// Queued while this file loads, so before the script is on the page: it reads the queue first and passes every view through this.
if (typeof window !== "undefined") {
  window.va ??= (...call) => void (window.vaq ??= []).push(call);
  window.va("beforeSend", (view) => ({ ...view, url: view.url.replace(WALLET_ADDRESS, "wallet") }));
}

/** Vercel Web Analytics, served same-origin by Vercel: page views without a cookie, and without a wallet's address. */
export function PageViews({ nonce }: { nonce: string | undefined }) {
  return <Script src="/_vercel/insights/script.js" strategy="afterInteractive" nonce={nonce} />;
}
