"use client";

import { useEffect, useState } from "react";
import { cx } from "@/components/ui/cx";

/**
 * The settings page's section links: a sticky column from lg up, a row of
 * chips above the cards below it. The section on screen is marked (yellow bar,
 * `aria-current="location"`) as the page scrolls; without script every link
 * still jumps to its anchor.
 */
export function SectionNav({ sections }: { sections: ReadonlyArray<{ id: string; title: string }> }) {
  const [current, setCurrent] = useState<string | null>(null);

  useEffect(() => {
    const els = sections.map((s) => document.getElementById(s.id)).filter((el): el is HTMLElement => el !== null);
    const visible = new Map<string, boolean>();
    const last = sections.at(-1)?.id;
    // The first section, in page order, that crosses the band near the top of the screen. The last
    // section may be too short to reach the band: at the foot of the page it is the one on screen.
    const pick = () => {
      const atFoot = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const id = atFoot && last ? last : sections.find((s) => visible.get(s.id))?.id;
      setCurrent(id ?? null);
    };
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) visible.set(e.target.id, e.isIntersecting);
        pick();
      },
      { rootMargin: "-15% 0px -70% 0px" },
    );
    for (const el of els) io.observe(el);
    window.addEventListener("scroll", pick, { passive: true });
    return () => {
      io.disconnect();
      window.removeEventListener("scroll", pick);
    };
  }, [sections]);

  return (
    // Below lg the chips scroll sideways; the right edge fades out so a cut-off chip reads as "more this way".
    <nav
      aria-label="Settings sections"
      className="-mx-4 overflow-x-auto px-4 [mask-image:linear-gradient(to_right,#000_calc(100%-3rem),transparent)] [scrollbar-width:none] md:mx-0 md:px-0 lg:sticky lg:top-10 lg:self-start lg:overflow-visible lg:[mask-image:none]"
    >
      <ul className="flex min-w-max gap-2 pr-10 lg:min-w-0 lg:flex-col lg:gap-0.5 lg:pr-0">
        {sections.map((s, i) => {
          const active = current === s.id;
          return (
            <li key={s.id}>
              <a
                href={`#${s.id}`}
                aria-current={active ? "location" : undefined}
                className={cx(
                  "group relative flex min-h-11 items-center gap-3 rounded-full border px-4 text-[14px] font-medium transition-colors duration-200 lg:border-transparent lg:pl-5",
                  active ? "border-white/20 bg-white/[0.06] text-white" : "border-white/10 text-white/60 hover:text-white lg:hover:bg-white/[0.03]",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    "absolute left-1.5 top-1/2 hidden w-[3px] -translate-y-1/2 rounded-full transition-[height,opacity] duration-300 ease-expo lg:block",
                    "bg-accent",
                    active ? "h-5 opacity-100" : "h-0 opacity-0",
                  )}
                />
                <span aria-hidden="true" className={cx("hidden font-mono text-[10.5px] lg:inline", active ? "text-accent" : "text-white/30")}>
                  {String(i + 1).padStart(2, "0")}
                </span>
                {s.title}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
