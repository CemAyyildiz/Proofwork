import type { NextConfig } from "next";
import { NETWORKS, parseNetwork } from "./src/config/network";

/**
 * Hosts the browser talks to, for the network this build is for: Horizon for
 * wallet reads and trustlines, the Soroban RPC for sealed reviews. Friendbot
 * exists on testnet only. Trustless Work is called by the server alone, so it
 * is not here.
 */
const facts = NETWORKS[parseNetwork(process.env.NEXT_PUBLIC_STELLAR_NETWORK)];
const STELLAR_HOSTS =
  facts.network === "mainnet"
    ? [facts.horizonUrl, "https://mainnet.sorobanrpc.com"]
    : [facts.horizonUrl, "https://soroban-testnet.stellar.org", "https://friendbot.stellar.org"];

const WALLETCONNECT_HOSTS = [
  "wss://*.walletconnect.com",
  "https://*.walletconnect.com",
  "wss://*.walletconnect.org",
  "https://*.walletconnect.org",
  "https://*.reown.com",
  "wss://*.reown.com",
  "https://*.web3modal.org",
  "https://*.web3modal.com",
];

/**
 * Where the page loads images from besides itself. The app shows no remote
 * image of its own (no avatars, nothing from X). The wallet picker shows the
 * Varial and WalletConnect icons from the Stellar Wallets Kit host, and Reown
 * AppKit fetches wallet images from its API and shows them as blob: URLs.
 */
const IMAGE_HOSTS = [
  "https://stellar.creit.tech",
  "https://*.walletconnect.com",
  "https://*.walletconnect.org",
  "https://*.reown.com",
  "https://*.web3modal.org",
  "https://*.web3modal.com",
];

const csp = [
  "default-src 'self'",
  // Next.js dev needs inline/eval; production build strips them via nonces later if needed.
  process.env.NODE_ENV === "development"
    ? "script-src 'self' 'unsafe-inline' 'unsafe-eval'"
    : "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${IMAGE_HOSTS.join(" ")}`,
  // Reown AppKit (WalletConnect, for the Varial mobile app) loads its font from fonts.reown.com.
  "font-src 'self' https://fonts.reown.com",
  // WalletConnect: the relay (wss), the wallet list and Verify API (web3modal / reown), and both relay domains.
  `connect-src 'self' ${STELLAR_HOSTS.join(" ")} ${WALLETCONNECT_HOSTS.join(" ")}`,
  "frame-src 'self' https://*.walletconnect.com https://*.walletconnect.org https://*.reown.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  async headers() {
    return [{ source: "/(.*)", headers: securityHeaders }];
  },
};

export default nextConfig;
