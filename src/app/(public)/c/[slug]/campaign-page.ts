import "server-only";
import { cache } from "react";
import { pinnedDisputeResolver } from "@/config/env";
import { db } from "@/db/client";
import { campaignFacts, type CampaignFacts } from "@/services/public-directory";
import type { PublicCampaign } from "@/services/submission";
import { campaignFor } from "./campaign";

/**
 * The campaign with the facts around it, read once per request for the page,
 * its metadata and its share image. While its funder is blocked it is not
 * open: no new prize can be given there. Nor is it while it is being closed.
 */
export const campaignPage = cache(async (slug: string): Promise<{ c: PublicCampaign; facts: CampaignFacts } | null> => {
  const c = await campaignFor(slug);
  if (!c) return null;
  const facts = await campaignFacts(c.id, db, pinnedDisputeResolver());
  return { c: { ...c, open: c.open && !facts.funderBlocked && !facts.closing, barred: facts.barred }, facts };
});
