import type { MetadataRoute } from "next";
import { publicEnv } from "@/config/public-env";
import { log } from "@/lib/logger";
import { listPublicCampaigns } from "@/services/submission";

// Campaigns are read per request: the list changes as campaigns are funded and unlisted, and the build has no database.
export const dynamic = "force-dynamic";

/** Pages anyone can open without a wallet. */
const PUBLIC_PAGES = ["/", "/explore", "/custody", "/data"] as const;

/**
 * sitemap.xml: the public pages and every listed, funded campaign, as
 * absolute links on this network's own host. When the database cannot be
 * read the public pages are still listed. Empty on testnet, which stays out
 * of search results.
 */
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  if (!publicEnv.isMainnet) return [];
  const origin = publicEnv.siteOrigin;
  const pages: MetadataRoute.Sitemap = PUBLIC_PAGES.map((path) => ({ url: path === "/" ? origin : `${origin}${path}` }));
  try {
    const campaigns = await listPublicCampaigns();
    return [...pages, ...campaigns.map((c) => ({ url: `${origin}/c/${encodeURIComponent(c.slug)}` }))];
  } catch (e) {
    log.warn("sitemap campaigns not read", { err: e instanceof Error ? e.message : String(e) });
    return pages;
  }
}
