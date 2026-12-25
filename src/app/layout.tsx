import type { Metadata } from "next";
import { Anybody, Geist, Geist_Mono } from "next/font/google";
import { headers } from "next/headers";
import { PageViews } from "@/components/page-views";
import { publicEnv } from "@/config/public-env";
import "./globals.css";

const geist = Geist({ subsets: ["latin"], variable: "--font-geist" });
const geistMono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });
// Display face: variable width and weight, animated on scroll and pointer (components/e/motion).
const anybody = Anybody({ subsets: ["latin"], axes: ["wdth"], variable: "--font-anybody" });

const SITE_URL = process.env.VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  : "http://localhost:3000";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "Proofwork: bounties you can prove", template: "%s · Proofwork" },
  description: "Human-verified bounties, settled on Stellar.",
  openGraph: {
    siteName: "Proofwork",
    type: "website",
    title: "Proofwork: bounties you can prove",
    description: "Escrow-funded, reviewed by a person, settled on-chain.",
  },
  twitter: { card: "summary_large_image", site: "@proofworkapp" },
  // "./" is the page being rendered, on metadataBase: every page names its own address.
  alternates: { canonical: "./" },
  // The testnet site looks like the real one to a search engine, and its USDC is worth nothing.
  ...(publicEnv.isMainnet ? {} : { robots: { index: false } }),
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The per-request CSP nonce from src/proxy.ts. Reading a header also renders every page
  // per request: a page built ahead of time would carry no nonce and its scripts would not run.
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en" className={`${geist.variable} ${geistMono.variable} ${anybody.variable}`}>
      <body className="min-h-screen bg-canvas font-sans text-text antialiased">
        {children}
        {/* Vercel serves the counting script; anywhere else there is none to load. */}
        {process.env.VERCEL ? <PageViews nonce={nonce} /> : null}
      </body>
    </html>
  );
}
