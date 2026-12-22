import type { Metadata } from "next";

/** The image of the root `opengraph-image.tsx`. A page that sets its own `openGraph` no longer inherits it, so it is named here. */
const IMAGE = { url: "/opengraph-image", width: 1200, height: 630, alt: "Proofwork: bounties you can prove" };

/** What a shared link to a page previews as: the page's own title and description, with the site's image. */
export function shareMeta(title: string, description: string, type: "website" | "profile" = "website"): Pick<Metadata, "openGraph" | "twitter"> {
  return {
    openGraph: { title, description, type, siteName: "Proofwork", images: [IMAGE] },
    twitter: { card: "summary_large_image", site: "@proofworkapp", title, description, images: [IMAGE] },
  };
}
