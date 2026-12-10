import { NETWORKS, type StellarNetwork } from "./network";

/**
 * The Content-Security-Policy every page is served with. `src/proxy.ts` builds
 * it per request with a fresh nonce; Next.js reads the nonce back out of the
 * header and puts it on its own scripts.
 *
 * Scripts: only those carrying the nonce run, and whatever they load
 * ('strict-dynamic'). That covers the wallet kit, Reown AppKit and Vercel
 * Analytics, which all arrive as chunks or script elements added by trusted
 * code. Varial (Freighter) is a browser extension: its scripts are not under
 * the page's CSP, it talks to the page by postMessage. No 'unsafe-inline' for
 * scripts, so an injected <script> or on* handler does not run on the pages
 * that ask a wallet to sign. 'self' is ignored where 'strict-dynamic' is
 * understood and only matters to browsers that predate it.
 *
 * Development adds 'unsafe-eval': React uses eval there to rebuild server error
 * stacks. Production does not need it.
 */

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

/**
 * Hosts the browser talks to, for the network this build is for: Horizon for
 * wallet reads and trustlines, the Soroban RPC for sealed reviews. Friendbot
 * exists on testnet only. Trustless Work is called by the server alone, so it
 * is not here.
 */
function stellarHosts(network: StellarNetwork): string[] {
  const facts = NETWORKS[network];
  return network === "mainnet"
    ? [facts.horizonUrl, "https://mainnet.sorobanrpc.com"]
    : [facts.horizonUrl, "https://soroban-testnet.stellar.org", "https://friendbot.stellar.org"];
}

export interface CspOptions {
  /** Base64, fresh for every request. */
  nonce: string;
  network: StellarNetwork;
  dev: boolean;
}

export function contentSecurityPolicy({ nonce, network, dev }: CspOptions): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob: ${IMAGE_HOSTS.join(" ")}`,
    // Reown AppKit (WalletConnect, for the Varial mobile app) loads its font from fonts.reown.com.
    "font-src 'self' https://fonts.reown.com",
    // WalletConnect: the relay (wss), the wallet list and Verify API (web3modal / reown), and both relay domains.
    `connect-src 'self' ${stellarHosts(network).join(" ")} ${WALLETCONNECT_HOSTS.join(" ")}`,
    "frame-src 'self' https://*.walletconnect.com https://*.walletconnect.org https://*.reown.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "upgrade-insecure-requests",
  ].join("; ");
}

/** 128 random bits, base64: unguessable, and a valid CSP nonce. */
export function newNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64");
}
