"use client";

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { truncateMiddle } from "@/lib/format";
import { sealFor, sha256Hex } from "@/components/hash-check";
import { readDecisionTx } from "@/components/onchain-read";
import { publicEnv } from "@/config/public-env";
import { checkOnChain, onchainWords, type OnchainResult } from "@/domain/onchain-check";
import { Button } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { useReducedMotion } from "@/components/use-reduced-motion";
import { useSeen } from "@/components/e/motion";
import type { LandingEvidence } from "./evidence";

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** JSON with keys, strings and literals coloured. Display only: the hashed bytes are `record.canonicalJson`. */
function highlight(json: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?|\b(true|false|null|-?\d+(?:\.\d+)?)\b/g;
  let last = 0;
  for (const m of json.matchAll(re)) {
    const at = m.index;
    if (at > last) out.push(json.slice(last, at));
    if (m[1] !== undefined && m[2] !== undefined) out.push(<span key={at} className="text-white/55">{m[1]}</span>, m[2]);
    else if (m[1] !== undefined) out.push(<span key={at} className="text-white/85">{m[1]}</span>);
    else out.push(<span key={at} className="text-white">{m[0]}</span>);
    last = at + m[0].length;
  }
  if (last < json.length) out.push(json.slice(last));
  return out;
}

/**
 * Hashes a real decision record in the browser when the section enters view,
 * compares it with the recorded hash, then reads the transaction from Stellar
 * and says "on chain" only when that agrees: the recorded run on testnet, the
 * latest decision on mainnet.
 */
export function VerifyPlayground({ record }: { record: LandingEvidence["record"] }) {
  const reduce = useReducedMotion();
  const [ref, seen] = useSeen<HTMLDivElement>();
  const [hex, setHex] = useState<string | null>(null);
  const [shown, setShown] = useState(0);
  const [chain, setChain] = useState<OnchainResult | null>(null);
  const [busy, setBusy] = useState(false);
  const runRef = useRef(0);

  async function run(mounted: () => boolean) {
    const token = ++runRef.current;
    const live = () => mounted() && runRef.current === token;
    setBusy(true);
    setHex(null);
    setShown(0);
    setChain(null);
    const h = await sha256Hex(record.canonicalJson);
    if (!live()) return;
    setHex(h);
    if (reduce) setShown(h.length);
    else
      for (let i = 2; i <= h.length; i += 2) {
        await wait(14);
        if (!live()) return;
        setShown(i);
      }
    const read = await readDecisionTx(publicEnv.horizonUrl, record.txHash);
    if (!live()) return;
    setChain(checkOnChain({ txHash: record.txHash, canonicalJson: record.canonicalJson, hash: h, accounts: record.accounts, networkPassphrase: publicEnv.networkPassphrase }, read));
    setBusy(false);
  }

  const start = useEffectEvent((mounted: () => boolean) => void run(mounted));

  useEffect(() => {
    if (!seen) return;
    let mounted = true;
    const t = setTimeout(() => start(() => mounted), 0);
    return () => {
      mounted = false;
      clearTimeout(t);
    };
  }, [seen]);

  const done = hex !== null && shown >= hex.length;
  const seal = done ? sealFor(hex, record.memoHash, chain) : null;
  const match = seal?.tone === "pass";

  return (
    <div ref={ref}>
      <pre className="relative max-h-[150px] overflow-hidden whitespace-pre-wrap break-all rounded-2xl bg-white/[0.05] p-4 font-mono text-xs leading-[1.7] text-white/60 after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-14 after:bg-linear-180 after:from-transparent after:to-[#111]">
        {highlight(record.canonicalJson)}
      </pre>
      <div className="mt-4 grid gap-2.5">
        <HashRow label="Computed in your browser" state={done ? (hex === record.memoHash ? "match" : "mismatch") : "idle"}>
          {hex ? hex.slice(0, shown) : "—"}
        </HashRow>
        <HashRow
          label={
            <>
              Recorded hash <span className="normal-case tracking-normal">(tx {truncateMiddle(record.txHash, 6, 6)})</span>
            </>
          }
          state="idle"
        >
          {record.memoHash}
        </HashRow>
      </div>
      <div className="mt-[18px] flex flex-wrap items-center gap-x-4 gap-y-3">
        <Button onClick={() => void run(() => true)} busy={busy} busyLabel="Checking…">
          Check again
        </Button>
        <a
          href={record.href}
          target="_blank"
          rel="noreferrer"
          className="rounded-sm text-sm text-white/60 underline decoration-white/25 underline-offset-4 hover:text-white"
        >
          Open transaction ↗
        </a>
        <p aria-live="polite" className={cx("flex items-center gap-2 text-[15px] font-semibold", match ? "text-pass" : "text-fail")}>
          {done ? (
            <>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="animate-pop stroke-current" aria-hidden="true">
                {match ? <path d="M5 12l5 5L20 7" /> : <path d="M6 6l12 12M18 6 6 18" />}
              </svg>
              {seal?.title}
            </>
          ) : null}
        </p>
        <p className="w-full text-[13px] leading-relaxed text-white/60 [overflow-wrap:anywhere]">
          {done ? (chain ? onchainWords(chain).detail : "Reading the transaction from Stellar…") : null}
        </p>
      </div>
    </div>
  );
}

function HashRow({ label, state, children }: { label: ReactNode; state: "idle" | "match" | "mismatch"; children: ReactNode }) {
  return (
    <div
      className={cx(
        "rounded-2xl border px-4 py-3.5 transition-colors duration-500",
        state === "match" ? "border-pass-line bg-white/[0.05]" : state === "mismatch" ? "border-fail-line bg-fail-soft" : "border-white/10 bg-transparent",
      )}
    >
      <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.16em] text-white/60">{label}</p>
      <code
        className={cx(
          "mt-1.5 block min-h-5 break-all font-mono text-[13px]",
          state === "match" ? "text-white" : state === "mismatch" ? "text-fail" : "text-white/70",
        )}
      >
        {children}
      </code>
    </div>
  );
}
