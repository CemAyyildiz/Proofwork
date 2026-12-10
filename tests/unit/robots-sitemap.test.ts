import { afterEach, describe, expect, it, vi } from "vitest";

const campaigns = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("@/services/submission", () => ({ listPublicCampaigns: campaigns.list }));

/** robots.ts and sitemap.ts as built for `network`: the network is read when the module loads. */
async function load(network: "testnet" | "mainnet") {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_STELLAR_NETWORK", network);
  const { default: robots } = await import("@/app/robots");
  const { default: sitemap } = await import("@/app/sitemap");
  return { robots, sitemap };
}

afterEach(() => {
  vi.unstubAllEnvs();
  campaigns.list.mockReset();
});

describe("robots.txt", () => {
  it("closes the API and every signed-in area, and points at the sitemap on the network's host", async () => {
    const { robots } = await load("mainnet");
    const r = robots();
    expect(r.sitemap).toBe("https://proofwork.online/sitemap.xml");
    const rules = Array.isArray(r.rules) ? r.rules : [r.rules];
    expect(rules).toHaveLength(1);
    expect(rules[0]?.userAgent).toBe("*");
    expect(rules[0]?.allow).toBe("/");
    expect(rules[0]?.disallow).toEqual(expect.arrayContaining(["/api/", "/admin", "/me", "/profile", "/review", "/campaigns"]));
    // Public pages, including campaign pages under /c/, stay open.
    for (const open of ["/c/launch-week", "/explore", "/verify/d_1", "/u/GABC"]) {
      expect([rules[0]?.disallow ?? []].flat().some((p) => open.startsWith(p))).toBe(false);
    }
  });

  it("names the testnet host on testnet", async () => {
    const { robots } = await load("testnet");
    expect(robots().sitemap).toBe("https://testnet.proofwork.online/sitemap.xml");
  });
});

describe("sitemap.xml", () => {
  it("lists the public pages and every listed campaign as absolute links on the network's host", async () => {
    campaigns.list.mockResolvedValue([{ slug: "launch-week" }, { slug: "builder-day" }]);
    const { sitemap } = await load("mainnet");
    expect((await sitemap()).map((e) => e.url)).toEqual([
      "https://proofwork.online",
      "https://proofwork.online/explore",
      "https://proofwork.online/custody",
      "https://proofwork.online/data",
      "https://proofwork.online/c/launch-week",
      "https://proofwork.online/c/builder-day",
    ]);
  });

  it("uses the testnet host on testnet", async () => {
    campaigns.list.mockResolvedValue([{ slug: "try-proofwork" }]);
    const { sitemap } = await load("testnet");
    const urls = (await sitemap()).map((e) => e.url);
    expect(urls).toContain("https://testnet.proofwork.online/c/try-proofwork");
    for (const u of urls) expect(u.startsWith("https://testnet.proofwork.online")).toBe(true);
  });

  it("still lists the public pages when the database cannot be read", async () => {
    campaigns.list.mockRejectedValue(new Error("connection refused"));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { sitemap } = await load("mainnet");
    expect((await sitemap()).map((e) => e.url)).toEqual([
      "https://proofwork.online",
      "https://proofwork.online/explore",
      "https://proofwork.online/custody",
      "https://proofwork.online/data",
    ]);
    stderr.mockRestore();
  });
});
