import { axes, FONT } from "@/components/site/type";
import { HashChip } from "@/components/ui/hash-chip";
import { publicEnv } from "@/config/public-env";
import { ESCROW_DUST_STROOPS, toStroops } from "@/escrow/amount";
import { budgetMeter, formatUsdc } from "@/lib/format";

/** "95 USDC" → "95": the unit is set small beside the figure. */
function figure(amount: string): string {
  return formatUsdc(amount).replace(/ USDC$/, "");
}

const SEGMENTS = 24;

/**
 * The chain holds less than recorded, or at least a cent more. Less than a
 * cent more is not a mismatch: anyone can send that to the contract. An
 * amount we cannot parse is never called a mismatch or a match.
 */
function differs(live: string, recorded: string): boolean {
  try {
    const more = toStroops(live) - toStroops(recorded);
    return more < 0n || more >= ESCROW_DUST_STROOPS;
  } catch {
    return false;
  }
}

/** The escrow holds under a cent: nothing a return would send back. */
function empty(held: string): boolean {
  try {
    return toStroops(held) < ESCROW_DUST_STROOPS;
  } catch {
    return false;
  }
}

/** Live escrow balance, contract link and, once closed, the remainder return. A black card for paper sections. */
export function EscrowCard({
  contractId,
  late = false,
  balance,
  loading = false,
  budget,
  recorded = null,
  closed,
  remainderTxHash,
}: {
  contractId: string | null;
  /** The campaign can't be funded any more: one without an escrow gets none. */
  late?: boolean;
  balance: string | null;
  /** The live read is still in flight: a placeholder, not "unavailable". */
  loading?: boolean;
  budget: string;
  /** What the escrow should hold by Proofwork's records (budget less releases, 0 once the remainder is back); null before funding. */
  recorded?: string | null;
  closed: boolean;
  remainderTxHash: string | null;
}) {
  const meter = budgetMeter(balance, budget);
  const lit = meter ? Math.round((meter.pct / 100) * SEGMENTS) : 0;

  return (
    <div data-surface="dark" className="relative overflow-hidden rounded-[28px] bg-black p-6 text-white shadow-[0_24px_48px_-30px_rgba(0,0,0,0.5)] md:p-8 md:shadow-[0_40px_100px_-50px_rgba(0,0,0,0.7)]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="font-mono text-[11px] uppercase tracking-[0.18em] text-white/55">Escrow balance</span>
        {balance !== null ? (
          <span className="inline-flex items-center gap-2 font-mono text-[11px] font-medium uppercase tracking-[0.14em] text-accent">
            <span aria-hidden="true" className="h-[7px] w-[7px] animate-ping rounded-full bg-current" />
            Live from Stellar
          </span>
        ) : null}
      </div>

      {!contractId ? (
        <>
          <p className={`mt-4 text-[clamp(2.6rem,6vw,4rem)] leading-[0.9] text-white/70 ${FONT}`} style={{ fontVariationSettings: axes(80, 850) }}>
            {late ? "Never funded" : "Not funded yet"}
          </p>
          <p className="mt-3 text-sm text-white/55">
            {late ? "No escrow was ever deployed for this campaign." : "The funder has not deployed the escrow for this campaign."}
          </p>
        </>
      ) : loading ? (
        <div aria-busy="true" className="mt-4 animate-pulse">
          <span className="sr-only">Reading escrow balance from Stellar…</span>
          <div className="h-20 w-44 rounded-2xl bg-white/[0.06] md:h-24" />
          <div className="mt-5 flex gap-[3px]">
            {Array.from({ length: SEGMENTS }, (_, i) => (
              <span key={i} className="h-5 flex-1 rounded-[3px] bg-white/[0.06]" />
            ))}
          </div>
        </div>
      ) : balance === null ? (
        // A failed read is not a problem with the money: show the recorded figure as recorded, and where to check it.
        <>
          {recorded !== null ? (
            <p className={`mt-3 flex items-end gap-3 text-[clamp(4.5rem,10vw,7rem)] leading-[0.8] ${FONT}`} style={{ fontVariationSettings: axes(62, 900) }}>
              {figure(recorded)}
              <small className="mb-[0.1em] font-sans text-base font-semibold leading-none text-white/60" style={{ fontVariationSettings: "normal" }}>
                USDC by our records
              </small>
            </p>
          ) : null}
          <p className="mt-4 text-[13px] leading-relaxed text-white/60">
            The live read from Stellar didn&apos;t answer just now{recorded !== null ? ", so this is the last recorded figure, not the balance" : ""}.{" "}
            <a href={publicEnv.explorerContractUrl(contractId)} target="_blank" rel="noreferrer" className="inline-flex min-h-11 items-center rounded-sm font-semibold text-white underline decoration-white/30 underline-offset-4 hover:decoration-white">
              Check the balance on the explorer ↗
            </a>
          </p>
        </>
      ) : (
        <>
          <p className={`mt-3 flex items-end gap-3 text-[clamp(4.5rem,10vw,7rem)] leading-[0.8] ${FONT}`} style={{ fontVariationSettings: axes(62, 900) }}>
            {figure(balance)}
            <small className="mb-[0.1em] font-sans text-base font-semibold leading-none text-white/55" style={{ fontVariationSettings: "normal" }}>
              USDC held
            </small>
          </p>
          {meter ? (
            <>
              <div
                role="meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(meter.pct)}
                aria-valuetext={meter.label}
                aria-label="Budget left in escrow"
                className="mt-6 flex gap-[3px]"
              >
                {Array.from({ length: SEGMENTS }, (_, i) => (
                  <span
                    key={i}
                    className={`h-5 flex-1 animate-pop rounded-[3px] ${i < lit ? "bg-accent" : "bg-white/10"}`}
                    style={{ animationDelay: `${200 + i * 30}ms` }}
                  />
                ))}
              </div>
              <p className="mt-2.5 font-mono text-[11px] uppercase tracking-[0.14em] text-white/55">{meter.label}</p>
            </>
          ) : null}
          {recorded !== null && differs(balance, recorded) ? (
            <p role="status" className="mt-4 rounded-2xl border border-fail-line bg-fail-soft px-4 py-3 text-[13px] leading-relaxed text-fail">
              Differs from Proofwork&apos;s records, which expect {formatUsdc(recorded)} here. The chain is the source of truth.
            </p>
          ) : null}
        </>
      )}

      <p className="mt-6 flex items-start gap-3 border-t border-white/10 pt-5 text-[14px] leading-relaxed text-white/70">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" strokeWidth="2" className="mt-0.5 shrink-0 stroke-accent" aria-hidden="true">
          <rect x="4" y="10" width="16" height="11" rx="2.5" />
          <path d="M8 10V7a4 4 0 0 1 8 0v3" />
        </svg>
        Proofwork&apos;s server can&apos;t move this money. Only the funder releases payouts. After a close, Proofwork&apos;s resolver key, kept off the server, signs the return of what&apos;s left.
      </p>
      {contractId ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <span className="text-[13px] text-white/55">Escrow contract</span>
          <HashChip value={contractId} href={publicEnv.explorerContractUrl(contractId)} />
        </div>
      ) : null}
      {closed ? <RemainderReturn txHash={remainderTxHash} held={balance ?? recorded} /> : null}
    </div>
  );
}

/**
 * The hash is recorded only after the resolver's withdraw confirms, so until
 * then the return is pending, never shown as done. An escrow that closed
 * empty has nothing to return and gets no hash. `held` is the live balance or,
 * without one, the recorded figure; with neither there is nothing to say.
 */
function RemainderReturn({ txHash, held }: { txHash: string | null; held: string | null }) {
  if (txHash === null && held === null) return null;
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
      {txHash ? (
        <>
          <span className="text-[13px] text-white/55">Remainder returned to funder</span>
          <HashChip value={txHash} href={publicEnv.explorerTxUrl(txHash)} />
        </>
      ) : (
        <span className="text-[13px] text-white/55">{held !== null && empty(held) ? "Nothing left to return" : "Remainder return pending"}</span>
      )}
    </div>
  );
}
