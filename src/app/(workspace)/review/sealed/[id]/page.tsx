import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SealedReviewWorkspace } from "@/components/sealed-review-workspace";
import { SignedOut } from "@/components/signed-out";
import { PageHeader } from "@/components/workspace/page-header";
import { sealedDualReviewEnabled } from "@/config/env";
import { currentUser } from "@/lib/current-user";
import { isAppError } from "@/lib/errors";
import { sealedReviewView } from "@/services/sealed-review";
import { publicEnv } from "@/config/public-env";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sealed review" };

export default async function SealedReviewDetailPage({ params }: { params: Promise<{ id: string }> }) {
  if (!sealedDualReviewEnabled()) notFound();
  const user = await currentUser();
  if (!user) return <SignedOut />;
  let view: Awaited<ReturnType<typeof sealedReviewView>>;
  try {
    view = await sealedReviewView((await params).id, user);
  } catch (e) {
    // Another wallet's round: the same page as a wrong URL.
    if (isAppError(e) && (e.code === "NOT_FOUND" || e.code === "FORBIDDEN")) notFound();
    throw e;
  }
  return (
    <div className="space-y-10 pb-24">
      <PageHeader eyebrow={`Sub Rosa · ${publicEnv.network}`} title="Sealed dual review" description="ReceiptOnly mode. Zero escrow. Reviewer wallets sign their own Soroban transactions." />
      <SealedReviewWorkspace view={view} address={user.pubkey} />
    </div>
  );
}
