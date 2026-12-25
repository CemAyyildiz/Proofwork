import { cx } from "@/components/ui/cx";
import { HashChip } from "@/components/ui/hash-chip";
import { publicEnv } from "@/config/public-env";
import type { Campaign, EscrowOp } from "@/db/schema";
import { deadlinePassed, type CampaignStage, type NextStep } from "@/domain/campaign-status";
import { formatDateShort, formatRelative, formatTimestamp, shortKey } from "@/lib/format";
import { describeStep } from "./campaign-phase";
import { Pieces } from "./kit";

export interface LifecycleNode {
  label: string;
  done: boolean;
  /** The campaign ended here without having run: no tick. */
  stopped?: true;
  /** One line under the label: a date, or who the step waits on. */
  detail: string | null;
  txHash: string | null;
}

/** The tx hash of the kind's confirmed op, if any. */
export const confirmedTx = (ops: readonly EscrowOp[], kind: EscrowOp["kind"]) => ops.find((o) => o.kind === kind && o.status === "confirmed")?.txHash ?? null;

/** The campaign's life on chain, left to right. A node is done only from chain-confirmed columns and confirmed ops. */
export function lifecycleNodes(c: Campaign, stage: CampaignStage, step: NextStep, ops: readonly EscrowOp[], now: Date): LifecycleNode[] {
  const created: LifecycleNode = { label: "Created", done: true, detail: formatDateShort(c.createdAt), txHash: null };
  const deployed: LifecycleNode = { label: "Escrow deployed", done: c.escrowContractId !== null, detail: null, txHash: confirmedTx(ops, "deploy") };
  // It will never be funded, so none of the steps after this one can come.
  if (step.kind === "expired" || step.kind === "barred") {
    const end: LifecycleNode = { label: describeStep(step, c).title, done: true, stopped: true, detail: step.kind === "expired" ? formatDateShort(c.deadlineAt) : null, txHash: null };
    return c.escrowContractId ? [created, deployed, end] : [created, end];
  }
  const closedDetail = c.closedAt ? formatDateShort(c.closedAt) : null;
  if (stage === "abandoned") return [created, deployed, { label: "Abandoned", done: true, stopped: true, detail: closedDetail, txHash: confirmedTx(ops, "dispute") }];
  const closed: LifecycleNode = { label: "Closed", done: c.closedAt !== null, detail: closedDetail, txHash: confirmedTx(ops, "dispute") };
  const returned: LifecycleNode = {
    label: "Remainder returned",
    done: c.remainderTxHash !== null,
    detail: `by the resolver ${shortKey(c.disputeResolverPubkey)}`,
    txHash: c.remainderTxHash,
  };
  // Never funded, and closed on chain all the same because its escrow held somebody's money: it took no submissions.
  if (c.closedAt !== null && c.fundedAt === null) return [created, deployed, closed, returned];

  // Submissions are shut at the deadline, or earlier when the campaign was closed first.
  const shut = deadlinePassed(c, now) || c.closedAt !== null;
  const end = c.closedAt !== null && c.closedAt < c.deadlineAt ? c.closedAt : c.deadlineAt;
  return [
    created,
    deployed,
    { label: "Funded", done: c.fundedAt !== null, detail: c.fundedAt ? formatDateShort(c.fundedAt) : null, txHash: confirmedTx(ops, "fund") },
    {
      label: shut ? "Submissions closed" : "Submissions close",
      done: c.fundedAt !== null && shut,
      detail: `${formatDateShort(end)} · ${formatRelative(end, now)}`,
      txHash: null,
    },
    closed,
    // Settled without a return: nothing was left in the escrow, so nobody owes this step.
    stage === "settled" && c.remainderTxHash === null ? { label: "Nothing left to return", done: true, detail: null, txHash: null } : returned,
  ];
}

/** The steps side by side, by how many there are: six fit only a wide card, four or fewer sooner. */
const ACROSS: Record<number, string> = {
  2: "@min-[34rem]:grid-cols-[repeat(2,minmax(0,auto))]",
  3: "@min-[34rem]:grid-cols-[repeat(3,minmax(0,auto))]",
  4: "@min-[34rem]:grid-cols-2 @min-[52rem]:grid-cols-[repeat(4,minmax(0,auto))]",
  6: "@min-[34rem]:grid-cols-3 @min-[52rem]:grid-cols-[repeat(6,minmax(0,auto))]",
};

/** What a screen reader hears instead of the mark. */
const SPOKEN = { done: " (done)", stopped: " (the campaign stopped here)", current: " (current step)", upcoming: " (not yet)" };

export function Lifecycle({ nodes }: { nodes: LifecycleNode[] }) {
  const current = nodes.findIndex((n) => !n.done);
  return (
    // A container: the steps run across only when the card itself is wide enough for six columns of dates and keys, whatever the
    // viewport (at 1024 the sidebar leaves the card too narrow); narrower, six steps sit three to a row, and on a phone they are a list.
    <div className="@container rounded-[28px] border border-white/[0.07] bg-[#0d0d0d] p-5 md:p-7">
      <ol
        // Across, one column per node, each as wide as its own text needs while the row has room, so a date or a key stays on one line; the slack is shared out.
        className={cx(
          "relative grid grid-cols-[minmax(0,1fr)] gap-x-3 gap-y-5",
          ACROSS[nodes.length],
        )}
        aria-label="Campaign lifecycle"
      >
        {nodes.map((n, i) => {
          const state = n.stopped ? "stopped" : n.done ? "done" : i === current ? "current" : "upcoming";
          return (
            <li
              key={n.label}
              className={cx(
                "relative flex min-w-0 gap-3.5",
                nodes.length > 3 ? "@min-[52rem]:flex-col @min-[52rem]:items-start @min-[52rem]:gap-3" : "@min-[34rem]:flex-col @min-[34rem]:items-start @min-[34rem]:gap-3",
              )}
            >
              {/* The rail to the next node, once the steps run across: yellow once this node is done. */}
              {i < nodes.length - 1 ? (
                <span
                  aria-hidden="true"
                  className={cx("absolute -right-3 left-9 top-[13px] hidden h-[2px] bg-white/10", nodes.length > 3 ? "@min-[52rem]:block" : "@min-[34rem]:block")}
                >
                  {n.done ? <span className="block h-full origin-left animate-grow bg-accent" style={{ animationDelay: `${i * 140}ms` }} /> : null}
                </span>
              ) : null}
              <span
                aria-hidden="true"
                className={cx(
                  "grid size-7 shrink-0 place-items-center rounded-full font-mono text-[11px] font-semibold",
                  state === "done" && "bg-accent text-accent-ink",
                  state === "stopped" && "bg-white/15 text-text",
                  state === "current" && "bg-canvas text-text shadow-[inset_0_0_0_2px_var(--color-accent)]",
                  state === "upcoming" && "bg-[#0d0d0d] text-white/60 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.15)]",
                )}
              >
                {state === "done" ? "✓" : state === "stopped" ? "×" : i + 1}
              </span>
              <div className="min-w-0">
                <p className={cx("text-[14px] font-semibold leading-snug", state === "upcoming" ? "text-white/55" : "text-text")}>
                  {n.label}
                  <span className="sr-only">{SPOKEN[state]}</span>
                </p>
                {n.detail ? (
                  <p className="mt-1 font-mono text-[11px] leading-snug text-white/55">
                    <Pieces text={n.detail} />
                  </p>
                ) : null}
                {n.txHash ? <HashChip className="mt-2" value={n.txHash} head={4} tail={4} href={publicEnv.explorerTxUrl(n.txHash)} /> : null}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

const OP_LABEL: Record<EscrowOp["kind"], string> = {
  deploy: "Escrow deployed",
  fund: "Budget funded",
  append_milestones: "Payout milestones added",
  mark_delivered: "Payout marked delivered",
  approve: "Payout approved",
  release: "Payout released",
  dispute: "Campaign closed",
  resolve: "Dispute resolved",
  withdraw_remaining: "Remainder returned",
};

const OP_STATUS: Record<EscrowOp["status"], { label: string; className: string }> = {
  intent: { label: "Prepared", className: "text-muted" },
  submitted: { label: "Sent", className: "text-text-2" },
  confirmed: { label: "Confirmed", className: "text-pass" },
  failed: { label: "Failed", className: "text-fail" },
};

/** Signed by Proofwork within an approval. The next approval goes on from what the escrow shows, and can leave the row of one that stopped as it is. */
const PLATFORM_STEPS: ReadonlySet<EscrowOp["kind"]> = new Set(["append_milestones", "mark_delivered", "approve"]);

/** What became of a step, out of its note: without what the note goes on to tell its signer to do, which ends in "press again". */
function outcomeOf(note: string): string {
  const told = note.search(/(?<=\. )[^.]*\bpress again\b/i);
  return told < 0 ? note : note.slice(0, told).replace(/\. $/, "");
}

/**
 * Every escrow transaction this campaign prepared, newest first, with the
 * reason beside one that is not confirmed. The reason tells its signer to
 * press again: that part is shown only while this page has a button on for the
 * step (`pressable`). After the close no reason is shown.
 */
export function ActivityLog({ ops, closed, pressable }: { ops: readonly EscrowOp[]; closed: boolean; pressable: (op: EscrowOp) => boolean }) {
  if (ops.length === 0) return <p className="rounded-[22px] border border-dashed border-white/10 px-5 py-6 text-sm text-white/60">No on-chain activity yet.</p>;
  const rows = [...ops].reverse();
  return (
    <ul className="divide-y divide-white/[0.06] overflow-hidden rounded-[22px] border border-white/[0.07] bg-[#0d0d0d]">
      {rows.map((o) => {
        const s = OP_STATUS[o.status];
        const note = closed || (o.status === "submitted" && PLATFORM_STEPS.has(o.kind)) ? null : o.error;
        const reason = note === null || pressable(o) ? note : outcomeOf(note);
        return (
          <li key={o.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3.5 text-sm">
            <span className="min-w-0 font-medium sm:min-w-[180px]">{OP_LABEL[o.kind]}</span>
            <span className={cx("font-mono text-[12px]", s.className)}>{s.label}</span>
            {/* The short form every other date on the page uses; the second is in the tooltip and the datetime. */}
            <time dateTime={o.updatedAt.toISOString()} title={formatTimestamp(o.updatedAt)} className="whitespace-nowrap font-mono text-[12px] text-white/60">
              {formatDateShort(o.updatedAt)}
            </time>
            <span className="min-w-0 sm:ml-auto">
              {o.txHash ? (
                <HashChip value={o.txHash} href={publicEnv.explorerTxUrl(o.txHash)} />
              ) : reason ? (
                <span className="line-clamp-2 max-w-[420px] text-[12px] text-fail [overflow-wrap:anywhere]" title={reason}>
                  {reason}
                </span>
              ) : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
