import type { Metadata } from "next";
import Link from "next/link";
import { xNotice } from "@/components/contributor-state";
import { EmptyActivity, FundedGrid, PayoutLedger, ProfileSection, ReceiptGrid } from "@/components/profile/activity";
import { IdentityCard, stubPrimary, stubSecondary } from "@/components/profile/identity-card";
import { ProfileTabs } from "@/components/profile/profile-tabs";
import { SectionNav } from "@/components/profile/section-nav";
import { ShareButton } from "@/components/profile/share-button";
import { SubmissionsList } from "@/components/profile/submissions-list";
import { ProfileForm, type CountryOption } from "@/components/profile-form";
import { SettingsSection } from "@/components/settings-section";
import { DataSection, SessionsSection, WalletSection } from "@/components/settings-panels";
import { SignedOut } from "@/components/signed-out";
import { XAccountSection } from "@/components/x-account-section";
import { xConfig } from "@/config/env";
import { COUNTRY_CODES, profilePath, profileTabOf, profileTabPath, safeNext, type ProfileTab } from "@/domain/profile";
import { xOutcomeSchema } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { formatDate } from "@/lib/format";
import { mySubmissions, type MySubmissionRow } from "@/services/my-submissions";
import { getOwnProfile, profileView, type ProfileView } from "@/services/profile";
import { xAccountFor } from "@/services/x-account";

export const dynamic = "force-dynamic";

type Search = { tab?: string | string[]; next?: string | string[]; x?: string | string[]; erased?: string | string[] };

const TITLES: Record<ProfileTab, string> = { overview: "Profile", submissions: "My submissions", settings: "Settings" };

export async function generateMetadata({ searchParams }: { searchParams: Promise<Search> }): Promise<Metadata> {
  return { title: TITLES[profileTabOf(await searchParams)] };
}

/** Country names come from the server's ICU, so the browser hydrates the same text the server sent. */
function countryOptions(): CountryOption[] {
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "code" });
  return COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/** In-page links to the settings sections, in page order. */
const SECTIONS = [
  { id: "profile", title: "Profile" },
  { id: "x", title: "X account" },
  { id: "wallet", title: "Wallet" },
  { id: "sessions", title: "Sessions" },
  { id: "data", title: "Your data" },
] as const;

/** How many approved posts, payouts and funded campaigns the overview shows before "see all". */
const RECENT = { work: 4, payouts: 5, funded: 3 } as const;

/**
 * The session wallet's hub: its identity card over three tabs, each its own
 * URL. Overview shows the card in full and the latest activity; Submissions
 * every post it submitted; Settings the profile, X, wallet, sessions and data
 * sections. Settings is also where the first sign-in's prompt lands
 * (`?next=`), Sign in with X comes back to (`?x=`) and an erase reloads to
 * (`?erased=1`).
 */
export default async function ProfilePage({ searchParams }: { searchParams: Promise<Search> }) {
  const user = await currentUser();
  if (!user) return <SignedOut />;
  const params = await searchParams;
  const tab = profileTabOf(params);
  const view = await profileView(user.pubkey);
  const named = view.displayName !== null;

  return (
    <div className="space-y-8">
      {tab === "overview" ? (
        <IdentityCard
          view={view}
          eyebrow="Your profile"
          actions={
            <>
              {named ? (
                <Link href={profilePath(user.pubkey)} className={stubPrimary}>
                  View public page <span aria-hidden="true">→</span>
                </Link>
              ) : (
                <Link href={`${profileTabPath("settings")}#profile`} className={stubPrimary}>
                  Set a display name <span aria-hidden="true">→</span>
                </Link>
              )}
              {named ? <ShareButton path={profilePath(user.pubkey)} label="Copy link" className={stubSecondary} /> : null}
            </>
          }
        />
      ) : (
        <IdentityCard view={view} eyebrow="Your profile" variant="compact" />
      )}
      <ProfileTabs current={tab} />
      {tab === "overview" ? <Overview view={view} named={named} /> : tab === "submissions" ? <Submissions rows={await mySubmissions(user.pubkey)} /> : await settings(user.pubkey, params)}
    </div>
  );
}

function Overview({ view, named }: { view: ProfileView; named: boolean }) {
  const now = new Date();
  const work = view.submissions.slice(0, RECENT.work);
  const payouts = view.payouts.slice(0, RECENT.payouts);
  const funded = view.funded.slice(0, RECENT.funded);
  const side = payouts.length > 0 || funded.length > 0;
  const seeAll = (href: string, label: string) => (
    <Link href={href} className="inline-flex min-h-11 items-center rounded-sm text-[13.5px] font-semibold text-white/60 underline-offset-4 hover:text-white hover:underline">
      {label} <span aria-hidden="true">&nbsp;→</span>
    </Link>
  );

  return (
    <div className="space-y-10">
      {named ? null : (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[22px] border border-accent-line bg-accent-soft px-5 py-4 text-[14px] text-white/80">
          <span aria-hidden="true" className="size-2 rounded-full bg-accent" />
          Your public page is off until you choose a display name. Your activity already counts; the name puts it on a page you can share.
        </p>
      )}
      {work.length === 0 && !side ? (
        <EmptyActivity text="Nothing here yet. Your approved posts, payouts and the campaigns you fund will build up this page, one receipt at a time." />
      ) : (
        <div className={side ? "grid grid-cols-1 gap-10 xl:grid-cols-[minmax(0,1fr)_minmax(320px,400px)] xl:gap-12" : undefined}>
          {work.length > 0 ? (
            <ProfileSection
              id="recent-work"
              title="Approved work"
              count={view.approvedCount}
              action={view.approvedCount > work.length ? seeAll(profileTabPath("submissions"), "All submissions") : undefined}
            >
              <ReceiptGrid items={work} label="Latest approved posts" />
            </ProfileSection>
          ) : (
            <ProfileSection id="recent-work" title="Approved work">
              <EmptyActivity text="No approved posts yet. Each one shows up here as a receipt, with its payout." />
            </ProfileSection>
          )}
          {side ? (
            <div className="space-y-10">
              {payouts.length > 0 ? (
                <ProfileSection id="recent-payouts" title="Payouts" count={view.payoutCount}>
                  <PayoutLedger payouts={payouts} />
                </ProfileSection>
              ) : null}
              {funded.length > 0 ? (
                <ProfileSection id="recent-funded" title="Campaigns funded" count={view.fundedCount} action={seeAll("/campaigns", "Your campaigns")}>
                  <FundedGrid items={funded} now={now} />
                </ProfileSection>
              ) : null}
            </div>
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

/** The Settings tab, built inline so the form and the sections are elements of the page itself. */
async function settings(pubkey: string, params: Search) {
  const raw = params.next;
  const next = typeof raw === "string" ? safeNext(raw) : null;
  const profile = await getOwnProfile(pubkey);
  const saved = profile?.displayName != null;
  const x = await xAccountFor(pubkey);
  const xOutcome = xOutcomeSchema.safeParse(params.x);
  const notice = xNotice(xOutcome.success ? xOutcome.data : null, { signedIn: true, connected: x !== null });

  return (
    <div className="grid grid-cols-1 gap-8 lg:grid-cols-[200px_minmax(0,1fr)] lg:gap-12">
      <SectionNav sections={SECTIONS} />
      <div className="min-w-0 space-y-14">
        <SettingsSection
          id="profile"
          title={saved ? "Profile" : "Who is behind this wallet?"}
          lead="Your name and bio go on a public page with your approved work and payouts. Telegram, city and country are only seen by you and the Proofwork operator, to reach you about your bounties. All of it is optional: nothing here is needed to submit, review or fund."
        >
          <ProfileForm
            pubkey={pubkey}
            next={next}
            saved={saved}
            countries={countryOptions()}
            initial={{
              displayName: profile?.displayName ?? "",
              bio: profile?.bio ?? "",
              telegram: profile?.telegram ?? "",
              country: profile?.country ?? "",
              city: profile?.city ?? "",
            }}
          />
        </SettingsSection>
        <SettingsSection id="x" title="X account">
          <XAccountSection connectedSince={x ? formatDate(x.connectedAt) : null} available={xConfig() !== null} notice={notice} />
        </SettingsSection>
        <SettingsSection id="wallet" title="Wallet">
          <WalletSection key={pubkey} address={pubkey} />
        </SettingsSection>
        <SettingsSection id="sessions" title="Sessions">
          <SessionsSection />
        </SettingsSection>
        <SettingsSection id="data" title="Your data">
          <DataSection erased={params.erased === "1"} />
        </SettingsSection>
      </div>
    </div>
  );
}
