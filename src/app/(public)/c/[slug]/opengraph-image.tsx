import { ImageResponse } from "next/og";
import { OgCard } from "@/components/og/card";
import { stageOf } from "@/components/contributor-state";
import { shareFooter } from "@/components/site/campaign-texts";
import { campaignPage } from "./campaign-page";

export const alt = "Proofwork bounty campaign";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default async function Image({ params }: { params: Promise<{ slug: string }> }) {
  const c = (await campaignPage((await params).slug))?.c;
  return new ImageResponse(
    <OgCard
      eyebrow="Bounty campaign"
      title={c?.title ?? "Campaign not found"}
      footer={c ? shareFooter(c, stageOf(c)) : "proofwork.online"}
    />,
    size,
  );
}
