import Link from "next/link";
import { cx } from "@/components/ui/cx";
import { settingsPath, welcomePath } from "@/domain/profile";

/**
 * Shown on the account overview until the account is set up: what is done,
 * what is left, and one way to finish. Each open item links to the step that
 * finishes it; the welcome flow comes back here.
 */
export function SetupChecklist({ named, xConnected }: { named: boolean; xConnected: boolean }) {
  const items = [
    { done: named, title: "Choose a display name", detail: "Turns on your public page.", href: welcomePath("name", "/profile") },
    { done: xConnected, title: "Connect your X account", detail: "Needed to submit posts and get paid.", href: settingsPath("connections") },
  ];
  const left = items.filter((i) => !i.done).length;
  const first = items.find((i) => !i.done);
  return (
    <section aria-labelledby="setup-heading" className="overflow-hidden rounded-[28px] border border-accent-line bg-accent-soft">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-accent-line/60 px-6 py-5 sm:px-8">
        <div>
          <h2 id="setup-heading" className="font-display text-[1.6rem] leading-none" style={{ fontVariationSettings: '"wdth" 86, "wght" 840' }}>
            Finish setting up your account
          </h2>
          <p className="mt-2 text-[14px] text-white/65">
            {left === 1 ? "One step left." : `${left} steps left.`} Takes under a minute.
          </p>
        </div>
        <div className="flex items-center gap-3" aria-hidden="true">
          {items.map((i) => (
            <span key={i.title} className={cx("h-1.5 w-10 rounded-full", i.done ? "bg-accent" : "bg-white/15")} />
          ))}
        </div>
      </div>
      <ul className="divide-y divide-white/[0.06]">
        {items.map((i) => (
          <li key={i.title} className="flex items-center gap-4 px-6 py-4 sm:px-8">
            <span
              aria-hidden="true"
              className={cx("grid size-8 shrink-0 place-items-center rounded-full text-[13px] font-bold", i.done ? "bg-accent text-accent-ink" : "border border-dashed border-white/30 text-white/40")}
            >
              {i.done ? "✓" : ""}
            </span>
            <span className="min-w-0 flex-1">
              <span className={cx("block text-[15px] font-semibold", i.done ? "text-white/50 line-through decoration-white/30" : "text-white")}>
                {i.title}
                <span className="sr-only">{i.done ? " (done)" : ""}</span>
              </span>
              <span className="block text-[13px] text-white/50">{i.detail}</span>
            </span>
            {i.done ? null : (
              <Link
                href={i.href}
                className={cx(
                  "inline-flex min-h-11 shrink-0 items-center rounded-full px-4 text-[13.5px] font-semibold transition-colors",
                  i === first ? "bg-accent text-accent-ink hover:brightness-105" : "border border-white/20 text-white hover:border-white/50",
                )}
              >
                {i === first ? "Start" : "Set up"} <span aria-hidden="true">&nbsp;→</span>
              </Link>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
