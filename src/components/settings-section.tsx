import type { ReactNode } from "react";

/** The card a settings section's body sits in. */
export const settingsCard = "space-y-4 rounded-[28px] border border-white/[0.07] bg-[#0d0d0d] p-5 sm:p-8";

/** The card for an action that cannot be undone: red-bordered, faintly red. */
export const dangerCard = "space-y-5 rounded-[28px] border border-fail-line bg-fail-soft/40 p-5 sm:p-8";

/** One settings section: an anchor, a heading the section is named by, an optional line under it, and its body, full width. */
export function SettingsSection({ id, title, lead, children }: { id: string; title: string; lead?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="min-w-0 scroll-mt-24 space-y-4 lg:scroll-mt-10">
      <h2 id={`${id}-heading`} className="font-display text-[1.9rem] leading-none" style={{ fontVariationSettings: '"wdth" 88, "wght" 800' }}>
        {title}
      </h2>
      {lead ? <div className="max-w-[72ch] text-[14px] leading-relaxed text-white/60">{lead}</div> : null}
      {children}
    </section>
  );
}
