import Link from "next/link";
import { cx } from "@/components/ui/cx";
import { PROFILE_TABS, profileTabPath, type ProfileTab } from "@/domain/profile";

const LABELS: Record<ProfileTab, string> = { overview: "Overview", submissions: "Submissions", settings: "Settings" };

/**
 * The hub's tabs. Each is a link to its own server-rendered URL, so a tab can
 * be bookmarked, shared and opened in a new tab; the current one is marked
 * `aria-current="page"` and carries the yellow bar.
 */
export function ProfileTabs({ current, counts }: { current: ProfileTab; counts?: Partial<Record<ProfileTab, number>> }) {
  return (
    <nav aria-label="Profile" className="-mx-4 overflow-x-auto px-4 md:mx-0 md:px-0">
      <ul className="flex min-w-max gap-1 border-b border-white/[0.08]">
        {PROFILE_TABS.map((tab) => {
          const active = tab === current;
          const n = counts?.[tab];
          return (
            <li key={tab}>
              <Link
                href={profileTabPath(tab)}
                scroll={false}
                aria-current={active ? "page" : undefined}
                className={cx(
                  "relative flex min-h-12 items-center gap-2 rounded-t-[14px] px-4 text-[15px] font-semibold transition-colors duration-200",
                  active ? "text-white" : "text-white/55 hover:bg-white/[0.03] hover:text-white",
                )}
              >
                {LABELS[tab]}
                {n !== undefined && n > 0 ? <span className={cx("font-mono text-[11px] font-medium", active ? "text-accent" : "text-white/40")}>{n}</span> : null}
                <span
                  aria-hidden="true"
                  className={cx("absolute inset-x-3 -bottom-px h-[3px] origin-left rounded-full bg-accent transition-transform duration-500 ease-expo", active ? "scale-x-100" : "scale-x-0")}
                />
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
