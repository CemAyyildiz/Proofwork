import { StrKey } from "@stellar/stellar-sdk";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cache } from "react";
import { EmptyActivity, FundedGrid, ProfileSection, ReceiptGrid } from "@/components/profile/activity";
import { IdentityCard, stubPrimary, stubSecondary } from "@/components/profile/identity-card";
import { ShareButton } from "@/components/profile/share-button";
import { publicEnv } from "@/config/public-env";
import { profilePath, profileTabPath } from "@/domain/profile";
import { currentUser } from "@/lib/current-user";
import { profileView, publicProfile, type ProfileView } from "@/services/profile";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ pubkey: string }> };

/**
 * One read per request, shared by the metadata and the page. A named wallet
 * gets its public page; a wallet without a name gets one only for its own
 * session (`owner`), as a prompt to choose a name. Null for anyone else and
 * for a malformed key.
 */
const load = cache(async (pubkey: string): Promise<{ view: ProfileView; owner: boolean } | null> => {
  if (!StrKey.isValidEd25519PublicKey(pubkey)) return null;
  const named = await publicProfile(pubkey);
  if (named) return { view: named, owner: false };
  const user = await currentUser();
  if (user?.pubkey !== pubkey) return null;
  return { view: await profileView(pubkey), owner: true };
});

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const p = await load((await params).pubkey);
  if (!p) return { title: "Profile not found" };
  const name = p.view.displayName;
  if (!name) return { title: "Your public page", robots: { index: false } };
  return {
    title: name,
    description: p.view.bio ?? `${name} on Proofwork: approved work and USDC payouts on ${publicEnv.networkName}.`,
  };
}

/**
 * A wallet's public page: the identity card (name, X account, address, bio
 * and what it did), its approved work as receipts with their payouts, and the
 * campaigns it funded. Only exists once the wallet saved a display name; until
 * then its owner sees how to turn it on and everyone else a 404. Telegram,
 * city and country are never read here.
 */
export default async function PublicProfilePage({ params }: Params) {
  const { pubkey } = await params;
  const p = await load(pubkey);
  if (!p) notFound();
  const { view } = p;
  const now = new Date();
  const share = <ShareButton path={profilePath(pubkey)} label="Copy link" className={stubSecondary} />;

  return (
    <div className="bg-canvas text-white">
      <div className="mx-auto max-w-[1240px] space-y-14 px-4 pb-24 pt-28 md:px-10 md:pt-32 lg:px-12">
        {p.owner ? (
          <>
            <IdentityCard
              view={view}
              eyebrow="Your public page · not live yet"
              actions={
                <Link href={`${profileTabPath("settings")}#profile`} className={stubPrimary}>
                  Choose a display name <span aria-hidden="true">→</span>
                </Link>
              }
            />
            <EmptyActivity
              text="Only you can see this. Your page goes public, at this address, as soon as you save a display name."
              cta={{ href: `${profileTabPath("settings")}#profile`, label: "Set it up" }}
            />
          </>
        ) : (
          <>
            <IdentityCard view={view} eyebrow="Proofwork profile" actions={share} />
            {view.submissions.length === 0 && view.funded.length === 0 ? (
              <EmptyActivity text={`${view.displayName ?? "This wallet"} has no approved work or funded campaigns yet. The first ones will show up here, each with its transaction.`} />
            ) : (
              <>
                {view.submissions.length > 0 ? (
                  <ProfileSection id="work" title="Approved work" count={view.approvedCount}>
                    <ReceiptGrid items={view.submissions} label="Approved posts" />
                  </ProfileSection>
                ) : null}
                {view.funded.length > 0 ? (
                  <ProfileSection id="funded" title="Campaigns funded" count={view.fundedCount}>
                    <FundedGrid items={view.funded} now={now} className="sm:grid-cols-2 xl:grid-cols-3" />
                  </ProfileSection>
                ) : null}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
