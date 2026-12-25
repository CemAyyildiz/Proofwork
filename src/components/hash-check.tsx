"use client";

import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import { publicEnv } from "@/config/public-env";
import { checkOnChain, onchainWords, type OnchainResult } from "@/domain/onchain-check";
import { formatDate, truncateMiddle } from "@/lib/format";
import { readDecisionTx } from "@/components/onchain-read";
import { Button, buttonClasses } from "@/components/ui/button";
import { cx } from "@/components/ui/cx";
import { useReducedMotion } from "@/components/use-reduced-motion";

/** 0 idle · 1 reading the record · 2 hashing · 3 comparing · 4 reading Stellar · 5 done */
type Step = 0 | 1 | 2 | 3 | 4 | 5;

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What the seal says once the check is done; null while it is still running.
 * The expected value comes from this server, so a match alone says "recorded
 * hash". Only `chain`, what the browser read from Stellar itself, may turn
 * that into "on chain"; an answer that did not come leaves it as it was.
 */
export function sealFor(computed: string | null, expected: string, chain: OnchainResult | null = null): { tone: "pass" | "fail"; title: string } | null {
  if (computed === null) return null;
  if (computed !== expected) return { tone: "fail", title: "Does not match the recorded hash" };
  if (chain?.kind === "mismatch") return { tone: "fail", title: "Stellar does not carry this record" };
  if (chain?.kind === "match") return { tone: "pass", title: "On chain: Stellar carries this record" };
  return { tone: "pass", title: "Matches the recorded hash" };
}

/**
 * Recomputes SHA-256 of the canonical JSON in the browser with WebCrypto,
 * compares it with the recorded hash, and reads the transaction from Stellar
 * to compare that too, as a four-step proof with a seal. `accounts` are the
 * ones Proofwork sends decisions from.
 */
export function HashCheck({ canonicalJson, expectedHash, txHash, accounts }: { canonicalJson: string; expectedHash: string; txHash: string | null; accounts: readonly string[] }) {
  const reduce = useReducedMotion();
  const [step, setStep] = useState<Step>(0);
  const [computed, setComputed] = useState<string | null>(null);
  const [shown, setShown] = useState(0);
  const [chain, setChain] = useState<OnchainResult | null>(null);
  const [expanded, setExpanded] = useState(false);
  const runRef = useRef(0);
  const recordId = useId();

  /** Each run gets a token; a newer run or an unmount makes the older one stop. */
  async function run(mounted: () => boolean, instant: boolean) {
    const token = ++runRef.current;
    const live = () => mounted() && runRef.current === token;
    await wait(instant ? 0 : 400);
    if (!live()) return;
    setStep(1);
    await wait(instant ? 0 : 500);
    if (!live()) return;
    setStep(2);
    const hex = await sha256Hex(canonicalJson);
    if (!live()) return;
    setComputed(hex);
    if (instant) setShown(hex.length);
    else
      for (let i = 2; i <= hex.length; i += 2) {
        if (!live()) return;
        setShown(i);
        await wait(16);
      }
    if (!live()) return;
    setStep(3);
    await wait(instant ? 0 : 500);
    if (!live()) return;
    if (txHash) {
      setStep(4);
      const read = await readDecisionTx(publicEnv.horizonUrl, txHash);
      if (!live()) return;
      setChain(checkOnChain({ txHash, canonicalJson, hash: hex, accounts, networkPassphrase: publicEnv.networkPassphrase }, read));
    }
    setStep(5);
  }

  const start = useEffectEvent((mounted: () => boolean) => {
    void run(mounted, reduce);
  });

  // Runs on load, and again if the record or the motion setting changes.
  useEffect(() => {
    let mounted = true;
    const t = setTimeout(() => start(() => mounted), 0);
    return () => {
      mounted = false;
      clearTimeout(t);
    };
  }, [canonicalJson, reduce]);

  function again() {
    setStep(0);
    setComputed(null);
    setShown(0);
    setChain(null);
    void run(() => true, reduce);
  }

  const done = step === 5;
  const seal = sealFor(computed, expectedHash, chain);
  const match = computed === expectedHash;
  const bytes = new TextEncoder().encode(canonicalJson).length;
  const state = (n: 1 | 2 | 3): "idle" | "run" | "ok" | "fail" => (step > n ? (n === 3 && !match ? "fail" : "ok") : step === n ? "run" : "idle");
  // Only a real answer from Stellar colours the fourth step: with none it stays idle, neither confirmed nor refuted.
  const chainState = step === 4 ? "run" : chain?.kind === "mismatch" ? "fail" : chain?.kind === "match" || chain?.kind === "sender-unknown" ? "ok" : "idle";
  const chainText = chain ? onchainWords(chain) : null;

  return (
    <div>
      <ol className="mt-5 grid gap-2.5">
        <ProofStep n={1} state={state(1)} title="Take the canonical record">
          <p className="mt-1 text-[13px] text-white/55">The exact bytes that were hashed: {bytes} bytes.</p>
          <pre
            id={recordId}
            className={cx(
              "mt-2.5 overflow-hidden whitespace-pre-wrap break-all rounded-2xl bg-white/[0.05] p-3.5 font-mono text-xs leading-[1.65] text-white/60",
              !expanded && "max-h-[calc(4*1.65*12px+28px)]",
            )}
          >
            {canonicalJson}
          </pre>
          <button
            type="button"
            aria-expanded={expanded}
            aria-controls={recordId}
            onClick={() => setExpanded((v) => !v)}
            className="mt-2 rounded-sm text-[12.5px] text-white/55 underline decoration-white/25 underline-offset-4 hover:text-white"
          >
            {expanded ? "Collapse record" : "Show full record"}
          </button>
        </ProofStep>
        <ProofStep
          n={2}
          state={state(2)}
          title={
            <>
              Hash it with <span className="whitespace-nowrap">SHA-256</span>
            </>
          }
        >
          <p className="mt-1 text-[13px] text-white/55">WebCrypto, on your device.</p>
          <code className={cx("mt-2.5 block min-h-5 break-all font-mono text-[12.5px] leading-[1.6]", step > 3 ? (match ? "text-white" : "text-fail") : "text-white/70")}>
            {computed ? computed.slice(0, shown) : step >= 2 ? "computing…" : "—"}
          </code>
        </ProofStep>
        <ProofStep n={3} state={state(3)} title="Compare with the recorded hash">
          <p className="mt-1 text-[13px] text-white/55">The hash Proofwork stored with the decision.</p>
          <code className="mt-2.5 block break-all font-mono text-[12.5px] leading-[1.6] text-white">{expectedHash}</code>
        </ProofStep>
        <ProofStep n={4} state={chainState} title="Read the transaction from Stellar">
          <p className="mt-1 text-[13px] text-white/55">
            {txHash ? (
              <>
                Your browser asks Horizon, Stellar&apos;s public server, for tx <ExplorerLink txHash={txHash} /> and compares its result, memo, entry,
                sender and network with the record.
              </>
            ) : (
              "This decision has no transaction yet, so there is nothing to read."
            )}
          </p>
          {chain && chainText ? (
            <p className={cx("mt-2.5 text-[13px] leading-relaxed [overflow-wrap:anywhere]", chain.kind === "mismatch" ? "text-fail" : "text-white/80")}>
              <b className="font-semibold">{chainText.title}.</b> {chainText.detail}
              {chain.kind === "match" || chain.kind === "sender-unknown" ? ` In the ledger since ${formatDate(new Date(chain.at))}.` : null}
            </p>
          ) : null}
        </ProofStep>
      </ol>

      <div aria-live="polite">
        {done && seal ? (
          <Seal tone={seal.tone} title={seal.title}>
            {!match
              ? "The hash your browser computed differs from the recorded one. Compare both values above."
              : chain?.kind === "match"
                ? "Your browser read the transaction from Stellar itself, not from Proofwork."
                : chain?.kind === "mismatch"
                  ? "Step 4 says what differs. Open the transaction to see it yourself."
                  : txHash
                    ? "Checked on your device. Step 4 says why this is not called on chain."
                    : "Not yet committed to Stellar, so there is no transaction to compare it with."}
          </Seal>
        ) : null}
      </div>

      <div className="mt-4 flex flex-wrap gap-2.5">
        <Button variant="secondary" size="sm" onClick={again} busy={step > 0 && !done} busyLabel="Checking…">
          Run again
        </Button>
        {txHash ? (
          <a href={publicEnv.explorerTxUrl(txHash)} target="_blank" rel="noreferrer" className={buttonClasses("secondary", "sm")}>
            Open transaction ↗
          </a>
        ) : null}
      </div>
    </div>
  );
}

function ExplorerLink({ txHash }: { txHash: string }) {
  return (
    <a
      href={publicEnv.explorerTxUrl(txHash)}
      target="_blank"
      rel="noreferrer"
      title={txHash}
      className="rounded-sm font-mono text-white/80 underline decoration-white/25 underline-offset-4 hover:text-white"
    >
      {truncateMiddle(txHash, 6, 6)} ↗
    </a>
  );
}

function ProofStep({ n, state, title, children }: { n: number; state: "idle" | "run" | "ok" | "fail"; title: ReactNode; children: ReactNode }) {
  return (
    <li
      className={cx(
        "grid grid-cols-[36px_minmax(0,1fr)] gap-3.5 rounded-[22px] border p-4 transition-colors duration-300",
        state === "ok" ? "border-white/15 bg-white/[0.03]" : state === "fail" ? "border-fail-line" : state === "run" ? "border-accent/60" : "border-white/10",
      )}
    >
      <span
        aria-hidden="true"
        className={cx(
          "grid h-9 w-9 place-items-center rounded-full font-display text-[15px] transition-colors duration-300",
          state === "ok" && "bg-white text-black",
          state === "fail" && "bg-fail text-black",
          state === "run" && "bg-accent text-black shadow-[0_0_0_5px_rgba(253,218,36,0.15)]",
          state === "idle" && "border border-white/15 text-white/40",
        )}
      >
        {n}
      </span>
      <div className="min-w-0">
        <p className="mt-0.5 text-[15px] font-semibold">{title}</p>
        {children}
      </div>
    </li>
  );
}

function Seal({ tone, title, children }: { tone: "pass" | "fail"; title: string; children: ReactNode }) {
  const ok = tone === "pass";
  return (
    <div
      className={cx(
        "mt-4 flex animate-reveal items-center gap-4 rounded-[22px] px-5 py-[18px]",
        ok ? "border border-pass-line bg-pass-soft" : "border border-fail-line bg-fail-soft",
      )}
    >
      <span aria-hidden="true" className={cx("grid h-12 w-12 shrink-0 animate-pop place-items-center rounded-full", ok ? "bg-pass" : "bg-fail")}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" className="stroke-black">
          {ok ? <path d="M5 12l5 5L20 7" /> : <path d="M6 6l12 12M18 6 6 18" />}
        </svg>
      </span>
      <div>
        <p className={cx("font-display text-[21px] leading-tight", ok ? "text-white" : "text-fail")} style={{ fontVariationSettings: '"wdth" 90, "wght" 800' }}>{title}</p>
        <p className="mt-0.5 text-[13.5px] text-white/70 [&_a]:text-inherit">{children}</p>
      </div>
    </div>
  );
}
