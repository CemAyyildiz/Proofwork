import Link from "next/link";
import { cx } from "@/components/ui/cx";
import { SETTINGS_SECTIONS, settingsPath, type SettingsSection } from "@/domain/profile";

const ITEMS: Record<SettingsSection, { title: string; hint: string }> = {
  profile: { title: "Profile", hint: "Name, bio, contact" },
  connections: { title: "Connections", hint: "X account" },
  wallet: { title: "Wallet and sessions", hint: "Address, USDC, sign-out" },
  privacy: { title: "Privacy and data", hint: "Export, erase" },
};

/**
 * The settings sections, each its own URL: a sticky column from lg up, a row
 * of chips that scrolls sideways below it. The current one is marked with
 * the yellow bar and `aria-current="page"`.
 */
export function SettingsNav({ current }: { current: SettingsSection }) {
  return (
    <nav
      aria-label="Settings sections"
      className="-mx-4 overflow-x-auto px-4 [mask-image:linear-gradient(to_right,#000_calc(100%-3rem),transparent)] [scrollbar-width:none] md:mx-0 md:px-0 lg:sticky lg:top-10 lg:self-start lg:overflow-visible lg:[mask-image:none]"
    >
      <ul className="flex min-w-max gap-2 pr-10 lg:min-w-0 lg:flex-col lg:gap-1 lg:pr-0">
        {SETTINGS_SECTIONS.map((s) => {
          const active = s === current;
          return (
            <li key={s}>
              <Link
                href={settingsPath(s)}
                scroll={false}
                aria-current={active ? "page" : undefined}
                className={cx(
                  "relative flex min-h-11 flex-col justify-center rounded-full border px-4 transition-colors duration-200 lg:rounded-[16px] lg:border-transparent lg:py-2.5 lg:pl-5",
                  active ? "border-white/20 bg-white/[0.06] text-white" : "border-white/10 text-white/60 hover:text-white lg:hover:bg-white/[0.03]",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx("absolute left-1.5 top-1/2 hidden w-[3px] -translate-y-1/2 rounded-full bg-accent transition-[height,opacity] duration-300 ease-expo lg:block", active ? "h-6 opacity-100" : "h-0 opacity-0")}
                />
                <span className="text-[14px] font-semibold">{ITEMS[s].title}</span>
                <span className={cx("hidden text-[12px] lg:block", active ? "text-white/65" : "text-white/55")}>{ITEMS[s].hint}</span>
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
