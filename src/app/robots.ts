import type { MetadataRoute } from "next";
import { publicEnv } from "@/config/public-env";

/** Signed-in areas and the API: nothing there is meant for a search index. */
const PRIVATE_PATHS = ["/api/", "/admin", "/campaigns", "/me", "/profile", "/review"] as const;

/** robots.txt: public pages open to crawlers, signed-in areas closed, the sitemap on this network's own host. */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: [...PRIVATE_PATHS] },
    sitemap: `${publicEnv.siteOrigin}/sitemap.xml`,
  };
}
