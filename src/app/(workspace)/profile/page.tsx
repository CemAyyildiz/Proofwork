import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { xNotice } from "@/components/contributor-state";
import { EmptyActivity, FundedGrid, ProfileSection, ReceiptGrid } from "@/components/profile/activity";
import { IdentityCard, IdentityHeader } from "@/components/profile/identity-card";
import { ProfileTabs } from "@/components/profile/profile-tabs";
import { SettingsNav } from "@/components/profile/settings-nav";
import { SetupChecklist } from "@/components/profile/setup-checklist";
import { ShareButton } from "@/components/profile/share-button";
import { SubmissionsList } from "@/components/profile/submissions-list";
import { ProfileForm, type CountryOption } from "@/components/profile-form";
import { SettingsSection } from "@/components/settings-section";
import { DataSection, SessionsSection, WalletSection } from "@/components/settings-panels";
import { SignedOut } from "@/components/signed-out";
import { BlockedAccount } from "@/components/workspace/blocked-wallet";
import { XAccountSection } from "@/components/x-account-section";
import { XNoticeText } from "@/components/x-notice";
import { xConfig } from "@/config/env";
import { db } from "@/db/client";
import { COUNTRY_CODES, profilePath, profileTabOf, profileTabPath, SETTINGS_TITLES, settingsSectionOf, type ProfileTab, type SettingsSection as Section } from "@/domain/profile";
import { xOutcomeSchema } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { formatDate } from "@/lib/format";
import { blockState, type BlockState } from "@/services/moderation";
import { mySubmissions, type MySubmissionRow } from "@/services/my-submissions";
import { getOwnProfile, profileHeader, profileView, xProfileUrl, type OwnProfile, type ProfileHeader, type ProfileView } from "@/services/profile";
import { xAccountFor } from "@/services/x-account";

export const dynamic = "force-dynamic";

type Search = { tab?: string | string[]; section?: string | string[]; x?: string | string[]; erased?: string | string[] };

const TITLES: Record<ProfileTab, string> = { overview: "Account", submissions: "My submissions", settings: "Account settings" };

export async function generateMetadata({ searchParams }: { searchParams: Promise<Search> }): Promise<Metadata> {
  return { title: TITLES[profileTabOf(await searchParams)] };
}

/** Country names come from the server's ICU, so the browser hydrates the same text the server sent. */
function countryOptions(): CountryOption[] {
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "code" });
  return COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/** How many approved posts and funded campaigns the overview shows before "see all". */
const RECENT = { work: 4, funded: 3 } as const;

/**
 * The session wallet's account: a one-line header and the tabs at the top of
 * every tab, so the tabs never move, then the tab itself, each its own URL.
 * Overview holds the identity card, or the setup checklist while the account
 * is not set up, and the latest activity; Submissions every post the wallet
 * submitted; Settings one section at a time (profile, connections, wallet,
 * privacy). Sign in with X comes back to Connections (`?x=`) and an erase
 * reloads to Privacy (`?erased=1`). The first sign-in goes to `/welcome`.
 */
export default async function ProfilePage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await currentUser();
  const params = await searchParams;
  if (!user) {
    const outcome = xOutcomeSchema.safeParse(params.x);
    const said = xNotice(outcome.success ? outcome.data : null, { signedIn: false, connected: false });
    return (
      <>
        {said ? <XNoticeText notice={said} className="mx-auto max-w-[460px] text-[14px]" /> : null}
        <SignedOut />
      </>
    );
  }
  const tab = profileTabOf(params);

  let header: ProfileHeader;
  let body: ReactNode;
  if (tab === "overview") {
    const [view, block] = await Promise.all([profileView(user.pubkey), blockState(user.pubkey, db)]);
    header = view;
    body = <Overview view={view} block={block} />;
  } else if (tab === "submissions") {
    const [h, rows] = await Promise.all([profileHeader(user.pubkey), mySubmissions(user.pubkey)]);
    header = h;
    body = <Submissions rows={rows} />;
  } else {
    // Settings reads the profile and the X account anyway: the header is built from those reads.
    const [profile, x, block] = await Promise.all([getOwnProfile(user.pubkey), xAccountFor(user.pubkey), blockState(user.pubkey, db)]);
    header = { pubkey: user.pubkey, displayName: profile?.displayName ?? null, xUrl: x ? xProfileUrl(x.xUserId) : null };
    body = settingsTab({ pubkey: user.pubkey, params, profile, x, block });
  }

  return (
    <div className="space-y-8">
      <IdentityHeader view={header} eyebrow="Your account" />
      <ProfileTabs current={tab} />
      {body}
    </div>
  );
}

/** `block`: every step of the setup would be refused, and nobody else can open the public page, so its link is not offered to share. */
function Overview({ view, block }: { view: ProfileView; block: BlockState | null }) {
  const now = new Date();
  const named = view.displayName !== null;
  const work = view.submissions.slice(0, RECENT.work);
  const funded = view.funded.slice(0, RECENT.funded);
  const empty = work.length === 0 && funded.length === 0;
  const seeAll = (href: string, label: string) => (
    <Link href={href} className="inline-flex min-h-11 items-center rounded-sm text-[13.5px] font-semibold text-white/60 underline-offset-4 hover:text-white hover:underline">
      {label} <span aria-hidden="true">&nbsp;→</span>
    </Link>
  );

  return (
    <div className="space-y-10">
      {block ? <BlockedAccount reason={block.reason} /> : named && view.xUrl !== null ? null : <SetupChecklist named={named} xConnected={view.xUrl !== null} />}
      {named ? (
        <IdentityCard
          view={view}
          identity={false}
          actions={({ primary, secondary }) => (
            <>
              <Link href={profilePath(view.pubkey)} className={primary}>
                View public page <span aria-hidden="true">→</span>
              </Link>
              {block ? null : <ShareButton path={profilePath(view.pubkey)} className={secondary} />}
            </>
          )}
        />
      ) : (
        <IdentityCard view={view} identity={false} />
      )}
      {empty ? (
        named ? (
          <EmptyActivity text="Nothing here yet. Your approved posts, payouts and the campaigns you fund build up this page, one receipt at a time." />
        ) : null
      ) : (
        <div className={funded.length > 0 && work.length > 0 ? "grid grid-cols-1 gap-10 xl:grid-cols-[minmax(0,1fr)_minmax(300px,380px)] xl:gap-12" : "space-y-10"}>
          {work.length > 0 ? (
            <ProfileSection
              id="recent-work"
              title="Approved work"
              count={view.approvedCount}
              action={view.approvedCount > work.length ? seeAll(profileTabPath("submissions"), "All submissions") : undefined}
            >
              <ReceiptGrid items={work} label="Latest approved posts" columns={2} />
            </ProfileSection>
          ) : null}
          {funded.length > 0 ? (
            <ProfileSection id="recent-funded" title="Campaigns funded" small={work.length > 0} count={view.fundedCount} action={seeAll("/campaigns", "Your campaigns")}>
              <FundedGrid items={funded} now={now} className={work.length > 0 ? undefined : "sm:grid-cols-2 lg:grid-cols-3"} />
            </ProfileSection>
          ) : null}
        </div>
      )}
    </div>
  );
}

function Submissions({ rows }: { rows: MySubmissionRow[] }) {
  return (
    <div className="space-y-5">
      <p className="max-w-[72ch] text-[15px] leading-relaxed text-white/60">Every post this wallet submitted, in every campaign. The campaign page has the full timeline.</p>
      <SubmissionsList rows={rows} />
    </div>
  );
}

const SECTION_LEAD: Record<Section, string> = {
  profile:
    "Your name and bio go on a public page with your approved work, your payouts and the listed campaigns you funded. Telegram, city and country stay private.",
  connections: "Accounts linked to this wallet. Proofwork pays only for posts written by the connected X account.",
  wallet: "The Stellar wallet you signed in with, and where it is signed in.",
  privacy: "What Proofwork keeps about this wallet: download it, or erase your profile.",
};

/** The Settings tab, called rather than rendered, so the form and the sections are elements of the page itself. One section shows at a time. */
function settingsTab({ pubkey, params, profile, x, block }: { pubkey: string; params: Search; profile: OwnProfile | null; x: { xUserId: string; connectedAt: Date } | null; block: BlockState | null }) {
  const section = settingsSectionOf(params);
  const xOutcome = xOutcomeSchema.safeParse(params.x);
  const notice = xNotice(xOutcome.success ? xOutcome.data : null, { signedIn: true, connected: x !== null });
  let content: ReactNode;
  if (block && (section === "profile" || section === "connections")) {
    content = (
      <>
        {notice ? <XNoticeText notice={notice} className="text-[14px]" /> : null}
        <BlockedAccount reason={block.reason} />
      </>
    );
  } else if (section === "profile") {
    content = (
      // Another wallet signing in here starts with its own fields, not with what the last one had in them.
      <ProfileForm
        key={pubkey}
        pubkey={pubkey}
        saved={profile?.displayName != null}
        countries={countryOptions()}
        initial={{
          displayName: profile?.displayName ?? "",
          bio: profile?.bio ?? "",
          telegram: profile?.telegram ?? "",
          country: profile?.country ?? "",
          city: profile?.city ?? "",
        }}
      />
    );
  } else if (section === "connections") {
    content = <XAccountSection wallet={pubkey} connectedSince={x ? formatDate(x.connectedAt) : null} available={xConfig() !== null} notice={notice} />;
  } else if (section === "wallet") {
    content = (
      <div className="space-y-5">
        <WalletSection key={pubkey} address={pubkey} />
        <SessionsSection />
      </div>
    );
  } else {
    // Every saved profile has a name, so without one nothing is stored. The address alone can be an old one.
    content = <DataSection erased={params.erased === "1" && profile?.displayName == null} />;
  }

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-12">
      <SettingsNav current={section} />
      <SettingsSection id={section} title={SETTINGS_TITLES[section]} lead={SECTION_LEAD[section]}>
        {content}
      </SettingsSection>
    </div>
  );
}
