import { StrKey } from "@stellar/stellar-sdk";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { EmptyActivity, FundedGrid, PayoutLedger, ProfileSection, ReceiptGrid } from "@/components/profile/activity";
import { IdentityCard } from "@/components/profile/identity-card";
import { ShareButton } from "@/components/profile/share-button";
import { shareMeta } from "@/lib/share-meta";
import { publicEnv } from "@/config/public-env";
import { db } from "@/db/client";
import { profilePath, settingsPath } from "@/domain/profile";
import { currentUser } from "@/lib/current-user";
import { blockState } from "@/services/moderation";
import { profileView, publicProfile, type ProfileView } from "@/services/profile";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ pubkey: string }> };

/**
 * One read per request, shared by the metadata and the page. A named wallet
 * gets its public page. A wallet without a name, or a blocked one, gets a page
 * only for its own session (`owner`), which says why nobody else sees it.
 * Null for anyone else and for a malformed key.
 */
const load = cache(async (pubkey: string): Promise<{ view: ProfileView; owner: "unnamed" | "blocked" | null } | null> => {
  if (!StrKey.isValidEd25519PublicKey(pubkey)) return null;
  const named = await publicProfile(pubkey);
  if (named) return { view: named, owner: null };
  const user = await currentUser();
  if (user?.pubkey !== pubkey) return null;
  return { view: await profileView(pubkey), owner: (await blockState(pubkey, db)) ? "blocked" : "unnamed" };
});

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const p = await load((await params).pubkey);
  if (!p) return { title: "Profile not found" };
  const name = p.view.displayName;
  if (p.owner || !name) return { title: "Your public page", robots: { index: false } };
  const description = p.view.bio ?? `${name} on Proofwork: approved work and USDC payouts on ${publicEnv.networkName}.`;
  return {
    title: name,
    description,
    ...shareMeta(`${name} on Proofwork`, description, "profile"),
  };
}

/**
 * A wallet's public page: the identity card (name, X account, address, bio,
 * what it did and, once paid, what it earned), its approved work as receipts
 * with their payouts, every payout with its transaction (a post later removed
 * from X leaves the receipts, its payout stays here) and the campaigns it
 * funded. Only exists once the wallet saved a display name; until then its
 * owner sees how to turn it on and everyone else a 404, and a blocked wallet's
 * page is a 404 for everyone but its owner. Telegram, city and
 * country are never read here. The response depends on the session (the
 * owner's preview), so `proxy.ts` marks it private and never stored.
 */
export default async function PublicProfilePage({ params }: Params) {
  const { pubkey } = await params;
  const p = await load(pubkey);
  if (!p) notFound();
  const { view } = p;
  const now = new Date();
  const hasWork = view.submissions.length > 0;
  const hasPayouts = view.payouts.length > 0;
  const hasFunded = view.funded.length > 0;

  return (
    <div className="bg-canvas px-5 pb-24 pt-28 text-white sm:px-6 md:pt-36">
      <div className="mx-auto max-w-6xl space-y-14">
        {p.owner ? (
          <>
            <IdentityCard view={view} eyebrow={p.owner === "blocked" ? "Your page · not public" : "Your public page · not live yet"} />
            {p.owner === "blocked" ? (
              <EmptyActivity text="Only you can see this. This wallet is blocked, so its page is not public." />
            ) : (
              <EmptyActivity
                text="Only you can see this. Your page goes public, at this address, as soon as you save a display name."
                cta={{ href: settingsPath("profile"), label: "Choose a display name" }}
              />
            )}
          </>
        ) : (
          <>
            <IdentityCard view={view} eyebrow="Proofwork profile" actions={({ secondary }) => <ShareButton path={profilePath(pubkey)} className={secondary} />} />
            {!hasWork && !hasPayouts && !hasFunded ? (
              <EmptyActivity text={`${view.displayName ?? "This wallet"} has no approved work or funded campaigns yet. The first ones show up here, each with its transaction.`} />
            ) : (
              <>
                {hasWork ? (
                  <ProfileSection id="work" title="Approved work" count={view.approvedCount}>
                    <ReceiptGrid items={view.submissions} label="Approved posts" columns={3} />
                  </ProfileSection>
                ) : null}
                {hasPayouts || hasFunded ? (
                  <div className={hasPayouts && hasFunded ? "grid grid-cols-1 gap-14 lg:grid-cols-2 lg:gap-10" : undefined}>
                    {hasPayouts ? (
                      <ProfileSection id="payouts" title="Payouts" count={view.payoutCount}>
                        <PayoutLedger payouts={view.payouts} />
                      </ProfileSection>
                    ) : null}
                    {hasFunded ? (
                      <ProfileSection id="funded" title="Campaigns funded" count={view.fundedCount}>
                        <FundedGrid items={view.funded} now={now} className={hasPayouts ? undefined : "sm:grid-cols-2 lg:grid-cols-3"} />
                      </ProfileSection>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
