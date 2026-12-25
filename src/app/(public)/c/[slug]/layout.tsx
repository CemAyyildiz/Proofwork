import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { testnetFallback } from "@/config/network";
import { publicEnv } from "@/config/public-env";
import { campaignFor } from "./campaign";

/**
 * Resolves the campaign above this segment's loading boundary, so an unknown
 * slug still answers with a real 404 while known ones show the skeleton at
 * once. A link from before the mainnet launch goes on to the testnet
 * deployment here: this layout answers for an unknown slug before the page can.
 */
export default async function CampaignLayout({ children, params }: { children: ReactNode; params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (!(await campaignFor(slug))) {
    const elsewhere = testnetFallback(publicEnv.network, "c", slug);
    if (elsewhere) redirect(elsewhere);
    notFound();
  }
  return children;
}
