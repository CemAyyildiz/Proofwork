import Link from "next/link";
import { HeaderAction } from "@/components/header-action";
import { SiteFooter } from "@/components/site/footer";
import { cx } from "@/components/ui/cx";
import { Logo } from "@/components/ui/logo";
import { NetworkBadge } from "@/components/ui/network-badge";
import { WorkspaceMenu, WorkspaceNav } from "@/components/workspace-nav";
import { db } from "@/db/client";
import { viewer, type CurrentUser } from "@/lib/current-user";
import { log } from "@/lib/logger";
import { within } from "@/lib/within";
import { adminNav, campaignsNav } from "@/services/access";

/**
 * The longest a page here may run. A page reads the database and, at most, Horizon
 * for a few seconds; when a database connection stalls (see DB_SILENCE_MS in
 * src/db/socket.ts), the visitor gets an error after this many seconds instead of
 * a blank tab for five minutes. Route handlers that sign and submit set their own.
 */
export const maxDuration = 15;

/** The longest a page waits for its menu. */
const MENU_TIMEOUT_MS = 3_000;

/** The workspace items that take a read of their own. Left out when the database cannot be read in time: the pages under this shell do not depend on them. */
async function workspaceItems(user: CurrentUser | null): Promise<{ campaigns: "manage" | "request" | null; admin: boolean }> {
  if (!user) return { campaigns: null, admin: false };
  try {
    const [campaigns, admin] = await within(Promise.all([campaignsNav(user, db), adminNav(user, db)]), MENU_TIMEOUT_MS);
    return { campaigns, admin };
  } catch (e) {
    log.warn("workspace menu not read", { err: e instanceof Error ? e.message : String(e) });
    return { campaigns: null, admin: false };
  }
}

/**
 * Public shell: a solid black pill nav floating over full-bleed pages. Each
 * page sets its own top space, so the home hero can run under the nav. A
 * signed-in wallet gets its workspace items inline from sm up, and behind a
 * Menu button on phones, so the pill stays one row.
 */
export default async function PublicLayout({ children }: { children: React.ReactNode }) {
  const user = await viewer();
  const { campaigns, admin } = await workspaceItems(user);
  const reviewer = user?.roles.has("reviewer") ?? false;
  const metrics = user?.roles.has("ops") ?? false;
  const workspace = campaigns !== null || reviewer || admin;
  return (
    <>
      <header className="pointer-events-none fixed inset-x-0 top-3 z-50 flex justify-center px-3 sm:top-4 sm:px-4">
        <div className="pointer-events-auto relative flex w-full max-w-4xl items-center gap-x-2 rounded-full border border-white/10 bg-[#0b0b0b] py-1.5 pl-4 pr-1.5 text-white shadow-[0_20px_60px_-30px_rgba(0,0,0,0.9)] sm:gap-x-3 sm:pl-5">
          <Link href="/" className="inline-flex min-h-11 min-w-11 shrink-0 items-center rounded-full" aria-label="Proofwork home">
            <span className="sm:hidden">
              <Logo wordmark={false} />
            </span>
            <span className="hidden sm:inline">
              <Logo />
            </span>
          </Link>
          <div className={cx("min-w-0 flex-1 justify-center text-white/60 [&_a]:rounded-full", workspace ? "hidden sm:flex" : "flex")}>
            <WorkspaceNav campaigns={campaigns} reviewer={reviewer} admin={admin} metrics={metrics} variant="top" showPublic={false} />
          </div>
          {/* Phones: the menu sits at the far right, after the wallet, as in the workspace header. */}
          {workspace ? <div className="flex-1 sm:hidden" /> : null}
          <div className="flex shrink-0 items-center gap-2">
            <span className="hidden sm:contents">
              <NetworkBadge />
            </span>
            <HeaderAction pubkey={user?.pubkey ?? null} />
            {workspace ? (
              <div className="sm:hidden">
                <WorkspaceMenu campaigns={campaigns} reviewer={reviewer} admin={admin} metrics={metrics} showPublic={false} />
              </div>
            ) : null}
          </div>
        </div>
      </header>
      <main className="min-h-screen">{children}</main>
      <SiteFooter />
    </>
  );
}
