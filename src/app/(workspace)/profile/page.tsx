import type { Metadata } from "next";
import { xNotice } from "@/components/contributor-state";
import { ProfileForm, type CountryOption } from "@/components/profile-form";
import { SettingsSection } from "@/components/settings-section";
import { DataSection, SessionsSection, WalletSection } from "@/components/settings-panels";
import { SignedOut } from "@/components/signed-out";
import { PageHeader } from "@/components/workspace/page-header";
import { XAccountSection } from "@/components/x-account-section";
import { xConfig } from "@/config/env";
import { COUNTRY_CODES, safeNext } from "@/domain/profile";
import { xOutcomeSchema } from "@/domain/x-connect";
import { currentUser } from "@/lib/current-user";
import { formatDate } from "@/lib/format";
import { getOwnProfile } from "@/services/profile";
import { xAccountFor } from "@/services/x-account";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Settings" };

/** Country names come from the server's ICU, so the browser hydrates the same text the server sent. */
function countryOptions(): CountryOption[] {
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "code" });
  return COUNTRY_CODES.map((code) => ({ code, name: names.of(code) ?? code })).sort((a, b) => a.name.localeCompare(b.name, "en"));
}

/** In-page links to the sections, in page order. */
const SECTIONS = [
  { id: "profile", title: "Profile" },
  { id: "x", title: "X account" },
  { id: "wallet", title: "Wallet" },
  { id: "sessions", title: "Sessions" },
  { id: "data", title: "Your data" },
] as const;

/**
 * The session wallet's settings: profile, X connection, wallet, sessions and
 * its data, each a section with a heading and an anchor. Reached from the
 * wallet menu, once after a first sign-in with `?next=` naming the page to go
 * back to, back from Sign in with X with `?x=` naming the outcome, or after
 * an erase with `?erased=1`.
 */
export default async function ProfilePage({ searchParams }: { searchParams: Promise<{ next?: string | string[]; x?: string | string[]; erased?: string | string[] }> }) {
  const user = await currentUser();
  if (!user) return <SignedOut />;
  const params = await searchParams;
  const raw = params.next;
  const next = typeof raw === "string" ? safeNext(raw) : null;
  const profile = await getOwnProfile(user.pubkey);
  const saved = profile?.displayName != null;
  const x = await xAccountFor(user.pubkey);
  const xOutcome = xOutcomeSchema.safeParse(params.x);
  const notice = xNotice(xOutcome.success ? xOutcome.data : null, { signedIn: true, connected: x !== null });

  return (
    <div className="space-y-10">
      <PageHeader eyebrow="Account" title="Settings" description="Your profile, X account, wallet, sessions and data, in one place." />
      <nav aria-label="Settings sections" className="-mt-4 flex flex-wrap gap-x-5 gap-y-1 text-[13.5px] font-medium text-white/60">
        {SECTIONS.map((sct) => (
          <a key={sct.id} href={`#${sct.id}`} className="inline-flex min-h-11 items-center rounded-sm hover:text-white">
            {sct.title}
          </a>
        ))}
      </nav>
      <SettingsSection id="profile" title={saved ? "Profile" : "Who is behind this wallet?"}>
        <p className="max-w-[640px] text-[14px] leading-relaxed text-white/60">
          Your name and bio go on a public page with your approved work and payouts. Telegram, city and country are only seen by you and the
          Proofwork operator, to reach you about your bounties. All of it is optional: nothing here is needed to submit, review or fund.
        </p>
        <ProfileForm
          pubkey={user.pubkey}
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
        <WalletSection key={user.pubkey} address={user.pubkey} />
      </SettingsSection>
      <SettingsSection id="sessions" title="Sessions">
        <SessionsSection />
      </SettingsSection>
      <SettingsSection id="data" title="Your data">
        <DataSection erased={params.erased === "1"} />
      </SettingsSection>
    </div>
  );
}
