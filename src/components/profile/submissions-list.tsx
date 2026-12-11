import Link from "next/link";
import { Pill, type PillTone } from "@/components/ui/pill";
import { HashChip } from "@/components/ui/hash-chip";
import { publicEnv } from "@/config/public-env";
import { submissionStateLabel, type SubmissionState } from "@/domain/submission-state";
import { postVersionUrl } from "@/domain/submission-url";
import { formatDateShort, formatUsdc } from "@/lib/format";
import type { MySubmissionRow } from "@/services/my-submissions";
import { EmptyActivity } from "./activity";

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
export function SubmissionsList({ rows }: { rows: MySubmissionRow[] }) {
  if (rows.length === 0) return <EmptyActivity text="No submissions yet. Pick a bounty, post on X, and your entries show up here with where each one stands." />;
  return (
    <ul aria-label="Submissions" className="divide-y divide-white/[0.07] overflow-hidden rounded-[28px] border border-white/[0.07] bg-[#0d0d0d]">
      {rows.map((r) => {
        const label = submissionStateLabel(r.state);
        return (
          <li key={r.id} className="grid gap-x-6 gap-y-3 px-5 py-5 sm:px-8 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
            <div className="min-w-0">
              <Link href={`/c/${r.campaign.slug}`} className="rounded-sm font-display text-[1.3rem] leading-[1.05] [overflow-wrap:anywhere] hover:underline" style={{ fontVariationSettings: '"wdth" 90, "wght" 760' }}>
                {r.campaign.title}
              </Link>
              <p className="mt-1.5 text-[13px] text-white/55">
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
            <div className="flex flex-wrap items-center gap-3 md:justify-end">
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
  );
}
