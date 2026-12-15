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
import { XAccountSection } from "@/components/x-account-section";
import { xConfig } from "@/config/env";
import { COUNTRY_CODES, profilePath, profileTabOf, profileTabPath, settingsSectionOf, type ProfileTab, type SettingsSection as Section } from "@/domain/profile";
import { xOutcomeSchema } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { formatDate } from "@/lib/format";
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
  if (!user) return <SignedOut />;
  const params = await searchParams;
  const tab = profileTabOf(params);

  let header: ProfileHeader;
  let body: ReactNode;
  if (tab === "overview") {
    const view = await profileView(user.pubkey);
    header = view;
    body = <Overview view={view} />;
  } else if (tab === "submissions") {
    const [h, rows] = await Promise.all([profileHeader(user.pubkey), mySubmissions(user.pubkey)]);
    header = h;
    body = <Submissions rows={rows} />;
  } else {
    // Settings reads the profile and the X account anyway: the header is built from those reads.
    const [profile, x] = await Promise.all([getOwnProfile(user.pubkey), xAccountFor(user.pubkey)]);
    header = { pubkey: user.pubkey, displayName: profile?.displayName ?? null, xUrl: x ? xProfileUrl(x.xUserId) : null };
    body = settingsTab({ pubkey: user.pubkey, params, profile, x });
  }

  return (
    <div className="space-y-8">
      <IdentityHeader view={header} eyebrow="Your account" />
      <ProfileTabs current={tab} />
      {body}
    </div>
  );
}

function Overview({ view }: { view: ProfileView }) {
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
      {named && view.xUrl !== null ? null : <SetupChecklist named={named} xConnected={view.xUrl !== null} />}
      {named ? (
        <IdentityCard
          view={view}
          identity={false}
          actions={({ primary, secondary }) => (
            <>
              <Link href={profilePath(view.pubkey)} className={primary}>
                View public page <span aria-hidden="true">→</span>
              </Link>
              <ShareButton path={profilePath(view.pubkey)} className={secondary} />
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

const SECTION_INTRO: Record<Section, { title: string; lead: string }> = {
  profile: {
    title: "Profile",
    lead: "Your name and bio go on a public page with your approved work, your payouts and the listed campaigns you funded. Telegram, city and country stay private.",
  },
  connections: { title: "Connections", lead: "Accounts linked to this wallet. Proofwork pays only for posts written by the connected X account." },
  wallet: { title: "Wallet and sessions", lead: "The Stellar wallet you signed in with, and where it is signed in." },
  privacy: { title: "Privacy and data", lead: "What Proofwork keeps about this wallet: download it, or erase your profile." },
};

/** The Settings tab, called rather than rendered, so the form and the sections are elements of the page itself. One section shows at a time. */
function settingsTab({ pubkey, params, profile, x }: { pubkey: string; params: Search; profile: OwnProfile | null; x: { xUserId: string; connectedAt: Date } | null }) {
  const section = settingsSectionOf(params);
  const intro = SECTION_INTRO[section];
  let content: ReactNode;
  if (section === "profile") {
    content = (
      <ProfileForm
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
    const xOutcome = xOutcomeSchema.safeParse(params.x);
    const notice = xNotice(xOutcome.success ? xOutcome.data : null, { signedIn: true, connected: x !== null });
    content = <XAccountSection connectedSince={x ? formatDate(x.connectedAt) : null} available={xConfig() !== null} notice={notice} />;
  } else if (section === "wallet") {
    content = (
      <div className="space-y-5">
        <WalletSection key={pubkey} address={pubkey} />
        <SessionsSection />
      </div>
    );
  } else {
    content = <DataSection erased={params.erased === "1"} />;
  }

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-12">
      <SettingsNav current={section} />
      <SettingsSection id={section} title={intro.title} lead={intro.lead}>
        {content}
      </SettingsSection>
    </div>
  );
}
