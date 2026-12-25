import Link from "next/link";
import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { ax, Label } from "@/components/workspace/kit";
import { publicEnv } from "@/config/public-env";
import { holdNote, NO_RE_REVIEW_NOW, submissionStateLabel, UNRECORDED_PAYOUT, type SubmissionState } from "@/domain/submission-state";
import { postVersionUrl } from "@/domain/submission-url";
import { formatDateShort, formatDay } from "@/lib/format";
import type { MySubmissionRow } from "@/services/my-submissions";
import { EmptyActivity, NetAmount } from "./activity";

type Tone = "accent" | "fail" | "wait";

/** Passed, won and paid read in the accent, as on every receipt; a refusal in red; the rest quiet. */
const TONES: Record<SubmissionState["kind"], Tone> = {
  paid: "accent",
  won: "accent",
  unrecorded: "accent",
  passed: "accent",
  eligible: "accent",
  "closed-unpaid": "wait",
  "not-paid": "fail",
  "not-passed": "fail",
  removed: "fail",
  "closed-unreviewed": "wait",
  "in-review": "wait",
  "not-selected": "wait",
};

const DOT: Record<Tone, string> = { accent: "bg-accent", fail: "bg-fail", wait: "bg-white/40" };
const WORD: Record<Tone, string> = { accent: "text-accent", fail: "text-fail", wait: "text-white/60" };

/**
 * The session wallet's submissions across campaigns, newest first, each as a
 * receipt: when it was submitted and its campaign above the
 * tear line, where it stands under it, with the payout and its transaction
 * once paid.
 */
export function SubmissionsList({ rows }: { rows: MySubmissionRow[] }) {
  if (rows.length === 0) return <EmptyActivity text="No submissions yet. Pick a bounty, post on X, and your entries show up here with where each one stands." />;
  return (
    <ul aria-label="Submissions" className="space-y-3">
      {rows.map((r) => {
        const tone = TONES[r.state.kind];
        return (
          <li key={r.id} className="grid overflow-hidden rounded-[24px] border border-white/[0.07] bg-[#0e0e0e] md:grid-cols-[minmax(0,1fr)_minmax(260px,320px)]">
            <div className="min-w-0 px-5 py-5 sm:px-6">
              <Label>
                Submitted ·{" "}
                <time dateTime={r.submittedAt.toISOString()} title={formatDateShort(r.submittedAt)}>
                  {formatDay(r.submittedAt)}
                </time>
              </Label>
              <Link href={`/c/${r.campaign.slug}`} className="mt-2.5 inline-block rounded-sm font-display text-[1.35rem] leading-[1.05] [overflow-wrap:anywhere] hover:underline" style={{ fontVariationSettings: ax(90, 780) }}>
                {r.campaign.title}
              </Link>
              {r.hiddenNote ? <p className="mt-1.5 text-[13px] text-white/55">{r.hiddenNote}</p> : null}
              {(r.postRemoved && r.state.kind !== "removed") || r.postLatestId ? (
                <p className="mt-1.5 text-[13px] text-white/55">
                  {r.postRemoved && r.state.kind !== "removed" ? "Post removed from X" : null}
                  {r.postLatestId ? (
                    <>
                      {"Edited after submission: "}
                      <a href={postVersionUrl(r.postLatestId)} target="_blank" rel="noreferrer" className="font-semibold text-accent hover:underline">
                        latest version <span aria-hidden="true">↗</span>
                      </a>
                    </>
                  ) : null}
                </p>
              ) : null}
            </div>
            <div className="flex min-w-0 flex-col justify-center gap-2 border-t border-dashed border-white/15 px-5 py-4 sm:px-6 md:border-l md:border-t-0">
              <p className={cx("flex items-center gap-2 font-mono text-[11px] font-semibold uppercase tracking-[0.14em]", WORD[tone])}>
                <span aria-hidden="true" className={cx("size-1.5 rounded-full", DOT[tone])} />
                {submissionStateLabel(r.state)}
              </p>
              {r.state.kind === "paid" ? (
                <div className="flex flex-col items-start gap-2">
                  <NetAmount gross={r.state.amount} />
                  <HashChip value={r.state.releaseTxHash} href={publicEnv.explorerTxUrl(r.state.releaseTxHash)} />
                </div>
              ) : r.hold ? (
                <p className="text-[13px] text-white/55">{holdNote(r.hold, r.state.kind === "eligible")}</p>
              ) : r.state.kind === "won" || r.state.kind === "passed" ? (
                <p className="text-[13px] text-white/55">Payout not released yet</p>
              ) : r.state.kind === "unrecorded" ? (
                <p className="text-[13px] text-white/55">{UNRECORDED_PAYOUT}</p>
              ) : r.state.kind === "eligible" ? (
                <p className="text-[13px] text-white/55">Eligible for a prize. The funder picks the winners after the deadline.</p>
              ) : r.state.kind === "closed-unpaid" ? (
                <p className="text-[13px] text-white/55">The campaign closed without paying this post.</p>
              ) : r.state.kind === "not-paid" ? (
                <p className="text-[13px] text-white/55">Its payout was disputed on the escrow contract and settled without paying this wallet.</p>
              ) : r.canAskReReview ? (
                <p className="text-[13px] text-white/55">You can ask for one re-review on the campaign page.</p>
              ) : r.reReviewShut ? (
                <p className="text-[13px] text-white/55">{NO_RE_REVIEW_NOW}</p>
              ) : null}
            </div>
          </li>
        );
      })}
    </ul>
  );
}
