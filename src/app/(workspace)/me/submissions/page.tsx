import type { Metadata } from "next";
import Link from "next/link";
import { SignedOut } from "@/components/signed-out";
import { Pill, type PillTone } from "@/components/ui/pill";
import { HashChip } from "@/components/ui/hash-chip";
import { PageHeader } from "@/components/workspace/page-header";
import { publicEnv } from "@/config/public-env";
import { submissionStateLabel, type SubmissionState } from "@/domain/submission-state";
import { postVersionUrl } from "@/domain/submission-url";
import { currentUser } from "@/lib/current-user";
import { formatDateShort, formatUsdc } from "@/lib/format";
import { mySubmissions } from "@/services/my-submissions";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "My submissions" };

const TONES: Record<SubmissionState["kind"], PillTone> = {
  paid: "chain",
  won: "pass",
  "payment-failed": "fail",
  "closed-unreviewed": "wait",
  passed: "pass",
  "in-review": "wait",
  "not-passed": "fail",
  "not-selected": "wait",
  removed: "fail",
};

/** The session wallet's submissions across campaigns, newest first, each with where it stands and a link to its campaign. */
export default async function MySubmissionsPage() {
  const user = await currentUser();
  if (!user) return <SignedOut />;
  const rows = await mySubmissions(user.pubkey);

  return (
    <div className="space-y-10">
      <PageHeader eyebrow="Account" title="My submissions" description="Every post this wallet submitted, in every campaign. The campaign page has the full timeline." />
      {rows.length === 0 ? (
        <div className="max-w-[720px] rounded-[30px] border border-white/[0.07] bg-[#0d0d0d] p-5 sm:p-8">
          <p className="text-[15px] text-white/75">No submissions yet.</p>
          <Link href="/explore" className="mt-3 inline-flex min-h-11 items-center rounded-sm text-[14px] font-semibold text-accent hover:underline">
            Browse open campaigns →
          </Link>
        </div>
      ) : (
        <ul aria-label="Submissions" className="max-w-[880px] divide-y divide-white/[0.07] rounded-[30px] border border-white/[0.07] bg-[#0d0d0d]">
          {rows.map((r) => {
            const label = submissionStateLabel(r.state);
            return (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-5 py-5 sm:px-8">
                <div className="min-w-0">
                  <Link href={`/c/${r.campaign.slug}`} className="text-[16px] font-semibold text-white [overflow-wrap:anywhere] hover:underline">
                    {r.campaign.title}
                  </Link>
                  <p className="mt-1 text-[13px] text-white/55">
                    Submitted <time dateTime={r.submittedAt.toISOString()}>{formatDateShort(r.submittedAt)}</time>
                    {r.postRemoved && r.state.kind !== "removed" ? " · Post removed from X" : null}
                    {r.postLatestId ? (
                      <>
                        {" · Edited after submission: "}
                        <a href={postVersionUrl(r.postLatestId)} target="_blank" rel="noreferrer" className="font-semibold text-accent hover:underline">
                          latest version <span aria-hidden="true">↗</span>
                        </a>
                      </>
                    ) : null}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Pill tone={TONES[r.state.kind]}>{label}</Pill>
                  {r.state.kind === "paid" ? (
                    <>
                      <span className="text-[13px] text-white/75">{formatUsdc(r.state.amount)}</span>
                      <HashChip value={r.state.releaseTxHash} href={publicEnv.explorerTxUrl(r.state.releaseTxHash)} />
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
