import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contentSecurityPolicy } from "@/config/csp";
import { NETWORKS } from "@/config/network";

/** The static security headers next.config.ts sends on every response (CLAUDE.md §4). */
async function configHeaders(): Promise<{ source: string; headers: Map<string, string> }[]> {
  vi.resetModules();
  const { default: config } = await import("../../next.config");
  if (!config.headers) throw new Error("next.config has no headers()");
  const rules = await config.headers();
  return rules.map((r) => ({ source: r.source, headers: new Map(r.headers.map((h) => [h.key.toLowerCase(), h.value])) }));
}

/** src/proxy.ts as built for `network` and NODE_ENV `env`: both are read when the module loads. */
async function loadProxy(network: "testnet" | "mainnet", env: "production" | "development" = "production") {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  vi.stubEnv("NODE_ENV", env);
  return import("@/proxy");
}

function directive(csp: string | null | undefined, name: string): string[] {
  const d = (csp ?? "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name} `));
  return d ? d.split(/\s+/).slice(1) : [];
}

const NONCE = "bm9uY2Utbm9uY2Utbm9uY2U=";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("static security headers", () => {
  it("apply to every path with HSTS, nosniff, a referrer policy and no framing", async () => {
    const all = (await configHeaders()).find((r) => r.source === "/(.*)");
    if (!all) throw new Error("no catch-all header rule");
    expect(all.headers.get("strict-transport-security")).toMatch(/max-age=\d{8,}/);
    expect(all.headers.get("x-content-type-options")).toBe("nosniff");
    expect(all.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(all.headers.get("x-frame-options")).toBe("DENY");
  });

  it("let a wallet's window answer the page that opened it: xBull connects through window.opener", async () => {
    const all = (await configHeaders()).find((r) => r.source === "/(.*)");
    expect(all?.headers.get("cross-origin-opener-policy")).toBe("same-origin-allow-popups");
  });

  it("leave the CSP to the proxy, so the browser never enforces two policies", async () => {
    const all = (await configHeaders()).find((r) => r.source === "/(.*)");
    expect(all?.headers.has("content-security-policy")).toBe(false);
  });
});

describe("code the build leaves out", () => {
  it("is the AGPL relayer client the sealed-review SDK names but Proofwork never uses", async () => {
    vi.resetModules();
    const { default: config } = await import("../../next.config");
    const alias = config.turbopack?.resolveAlias?.["@openzeppelin/relayer-plugin-channels"];
    expect(alias).toBe("./src/config/no-relayer.ts");
    const { ChannelsClient } = await import("@/config/no-relayer");
    expect(() => new ChannelsClient()).toThrow("Proofwork ships no relayer");
  });
});

describe("content security policy", () => {
  it("in production runs only scripts that carry the nonce, and what they load", () => {
    const csp = contentSecurityPolicy({ nonce: NONCE, network: "mainnet", dev: false });
    expect(directive(csp, "script-src")).toEqual(["'self'", `'nonce-${NONCE}'`, "'strict-dynamic'"]);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
  });

  it("allows eval in development only, never inline script", () => {
    const dev = directive(contentSecurityPolicy({ nonce: NONCE, network: "testnet", dev: true }), "script-src");
    expect(dev).toContain("'unsafe-eval'");
    expect(dev).toContain(`'nonce-${NONCE}'`);
    for (const d of [true, false]) {
      expect(directive(contentSecurityPolicy({ nonce: NONCE, network: "testnet", dev: d }), "script-src")).not.toContain("'unsafe-inline'");
    }
  });

  it("lets the browser reach no Trustless Work host: only the server calls it", () => {
    for (const network of ["testnet", "mainnet"] as const) {
      const hosts = directive(contentSecurityPolicy({ nonce: NONCE, network, dev: false }), "connect-src");
      expect(hosts.some((h) => h.includes("trustlesswork"))).toBe(false);
    }
  });

  it("lets the WalletConnect relay and wallet list through, so the Varial mobile app can connect", () => {
    const csp = contentSecurityPolicy({ nonce: NONCE, network: "mainnet", dev: false });
    expect(directive(csp, "connect-src")).toEqual(
      expect.arrayContaining(["wss://*.walletconnect.org", "https://*.walletconnect.org", "https://*.web3modal.org"]),
    );
    expect(csp).toContain("font-src 'self' https://fonts.reown.com");
  });

  it("lets HOT Wallet's widget and relay through on mainnet only, where the app offers it", () => {
    const main = contentSecurityPolicy({ nonce: NONCE, network: "mainnet", dev: false });
    expect(directive(main, "frame-src")).toContain("https://hot-labs.org");
    expect(directive(main, "connect-src")).toContain("https://h4n.app");
    expect(directive(main, "img-src")).toContain("https://storage.herewallet.app");
    const test = contentSecurityPolicy({ nonce: NONCE, network: "testnet", dev: false });
    for (const name of ["frame-src", "connect-src", "img-src"]) {
      expect(directive(test, name).join(" ")).not.toMatch(/hot-labs|h4n\.app|herewallet/);
    }
  });

  it("on a mainnet build, lets the browser reach no Soroban RPC: only sealed reviews read one, and mainnet refuses them", () => {
    const hosts = directive(contentSecurityPolicy({ nonce: NONCE, network: "mainnet", dev: false }), "connect-src");
    expect(hosts.filter((h) => /soroban|rpc/i.test(h))).toEqual([]);
    expect(directive(contentSecurityPolicy({ nonce: NONCE, network: "testnet", dev: false }), "connect-src")).toContain(NETWORKS.testnet.sorobanRpcUrl);
  });

  it("on a mainnet build, lets the browser reach no testnet host", () => {
    const hosts = directive(contentSecurityPolicy({ nonce: NONCE, network: "mainnet", dev: false }), "connect-src");
    expect(hosts).toContain(NETWORKS.mainnet.horizonUrl);
    for (const h of hosts) {
      expect(h).not.toMatch(/testnet|friendbot/);
      expect(h).not.toBe(NETWORKS.testnet.horizonUrl);
    }
  });
});

describe("proxy", () => {
  function nonceOf(csp: string | null): string {
    const m = /'nonce-([^']+)'/.exec(csp ?? "");
    if (!m?.[1]) throw new Error(`no nonce in ${csp ?? "null"}`);
    return m[1];
  }

  it("sends a fresh nonce with every response and hands the same one to the renderer", async () => {
    const { proxy } = await loadProxy("mainnet");
    const a = proxy(new NextRequest("https://proofwork.online/c/some-campaign"));
    const b = proxy(new NextRequest("https://proofwork.online/c/some-campaign"));
    const csp = a.headers.get("content-security-policy");
    const nonce = nonceOf(csp);
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonceOf(b.headers.get("content-security-policy"))).not.toBe(nonce);
    // NextResponse.next({ request: { headers } }) passes rewritten request headers this way.
    expect(a.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(a.headers.get("x-middleware-request-content-security-policy")).toBe(csp);
    expect(directive(csp, "script-src")).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
    expect(directive(csp, "connect-src")).toContain(NETWORKS.mainnet.horizonUrl);
  });

  it("ignores a nonce or policy the client sends", async () => {
    const { proxy } = await loadProxy("testnet");
    const res = proxy(
      new NextRequest("https://testnet.proofwork.online/", {
        headers: { "x-nonce": NONCE, "content-security-policy": "script-src 'unsafe-inline'" },
      }),
    );
    const nonce = nonceOf(res.headers.get("content-security-policy"));
    expect(nonce).not.toBe(NONCE);
    expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
    expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(res.headers.get("content-security-policy"));
  });

  it("adds eval for the development server only", async () => {
    const dev = (await loadProxy("testnet", "development")).proxy(new NextRequest("http://localhost:3000/"));
    expect(directive(dev.headers.get("content-security-policy"), "script-src")).toContain("'unsafe-eval'");
    const prod = (await loadProxy("testnet")).proxy(new NextRequest("http://localhost:3000/"));
    expect(directive(prod.headers.get("content-security-policy"), "script-src")).not.toContain("'unsafe-eval'");
  });

  it("keeps a public profile, rendered per session, out of every shared cache", async () => {
    const { proxy } = await loadProxy("testnet");
    expect(proxy(new NextRequest("https://testnet.proofwork.online/u/GABC")).headers.get("cache-control")).toBe("private, no-store");
    expect(proxy(new NextRequest("https://testnet.proofwork.online/explore")).headers.get("cache-control")).toBeNull();
  });
});
