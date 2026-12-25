"use client";

import { useId } from "react";
import { cx } from "@/components/ui/cx";
import { ax } from "@/components/workspace/kit";

/**
 * One rubric question with its Yes/No switch. Neither side is chosen until
 * the reviewer answers.
 */
export function SignalRow({
  name,
  index,
  label,
  question,
  value,
  focused,
  disabled,
  onChange,
  onFocus,
}: {
  name: string;
  index: number;
  label: string;
  question: string;
  /** Null: not answered yet. */
  value: boolean | null;
  focused: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
  onFocus?: () => void;
}) {
  const labelId = useId();
  const questionId = useId();
  // A grid, so on a phone the question runs full width under the label and the Yes/No switch instead of squeezing beside it.
  return (
    <div
      role="radiogroup"
      aria-labelledby={`${labelId} ${questionId}`}
      onFocus={onFocus}
      className={cx(
        "grid min-w-0 grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 rounded-[20px] border py-2.5 pl-3 pr-2.5 transition-colors duration-200",
        value === false ? "border-fail-line bg-fail-soft" : focused ? "border-white/20 bg-white/[0.04]" : "border-white/[0.06] bg-white/[0.02]",
      )}
    >
      <span
        aria-hidden="true"
        className={cx("text-center font-display text-[26px] leading-none sm:row-span-2", value === false ? "text-fail/70" : "text-white/35")}
        style={{ fontVariationSettings: ax(70, 900) }}
      >
        {index}
      </span>
      <span id={labelId} className={cx("min-w-0 text-[15px] font-semibold leading-tight sm:self-end", value === false ? "text-fail" : "text-text")}>
        {label}
      </span>
      <span className="inline-flex shrink-0 rounded-full bg-black p-1 sm:row-span-2">
        <Option name={name} checked={value === true} tone="pass" disabled={disabled} onSelect={() => onChange(true)}>
          Yes
        </Option>
        <Option name={name} checked={value === false} tone="fail" disabled={disabled} onSelect={() => onChange(false)}>
          No
        </Option>
      </span>
      <span id={questionId} className="col-span-2 col-start-2 min-w-0 text-[12.5px] leading-snug text-white/60 first-letter:uppercase sm:col-span-1 sm:-mt-1 sm:self-start">
        {question}
      </span>
    </div>
  );
}

function Option({ name, checked, tone, disabled, onSelect, children }: { name: string; checked: boolean; tone: "pass" | "fail"; disabled: boolean; onSelect: () => void; children: string }) {
  return (
    <label
      className={cx(
        "relative inline-flex h-11 min-w-[3rem] cursor-pointer items-center justify-center rounded-full px-3 font-mono sm:min-w-[3.75rem] sm:px-4 text-[12px] font-bold uppercase tracking-[0.1em] transition-[background-color,color,transform] duration-200 active:scale-95",
        "has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent",
        checked ? (tone === "pass" ? "bg-paper text-paper-ink" : "bg-fail text-black") : "text-white/60 hover:text-text",
      )}
    >
      <input type="radio" name={name} value={tone} checked={checked} disabled={disabled} onChange={onSelect} className="sr-only" />
      {children}
    </label>
  );
}
