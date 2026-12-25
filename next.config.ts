import type { NextConfig } from "next";
import { parseNetwork } from "./src/config/network";

// Fail the build, not the first request, when the network is misspelt.
parseNetwork(process.env.NEXT_PUBLIC_STELLAR_NETWORK);

/**
 * Static security headers on every response. The Content-Security-Policy is
 * not here: it carries a per-request nonce, so src/proxy.ts sets it (policy in
 * src/config/csp.ts). Sending it here too would make the browser enforce both.
 */
const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
  // Not plain "same-origin": xBull signs in a window the page opens, which answers through window.opener.
  { key: "Cross-Origin-Opener-Policy", value: "same-origin-allow-popups" },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  turbopack: { resolveAlias: { "@openzeppelin/relayer-plugin-channels": "./src/config/no-relayer.ts" } },
  async headers() {
    return [{ source: "/(.*)", headers: securityHeaders }];
  },
};

export default nextConfig;
