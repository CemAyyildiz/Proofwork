import type { ReactNode } from "react";

/** The card a settings section's body sits in. */
export const settingsCard = "space-y-4 rounded-[30px] border border-white/[0.07] bg-[#0d0d0d] p-5 sm:p-8";

/** One settings section: an anchor, a heading the section is named by, and its body. */
export function SettingsSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="max-w-[720px] scroll-mt-24 space-y-4">
      <h2 id={`${id}-heading`} className="font-display text-[1.9rem] leading-none" style={{ fontVariationSettings: '"wdth" 88, "wght" 800' }}>
        {title}
      </h2>
      {children}
    </section>
  );
}
