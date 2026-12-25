import Link from "next/link";
import type { ReactNode } from "react";
import { SETTINGS_TITLES, settingsPath } from "@/domain/profile";
import { Panel } from "./kit";

/**
 * For a wallet the operator blocked, on the pages of its role and of its
 * account: what stops, what still works, and the reason. They say what
 * `services/moderation.ts` enforces.
 */
export function BlockedFunder({ reason }: { reason: string }) {
  return (
    <Blocked reason={reason}>
      While this lasts, its campaigns take no new posts, it can give no new prizes and it cannot start a campaign. It can still release the prizes it
      already approved and close a campaign. The dispute resolver then returns the rest of the budget to it.
    </Blocked>
  );
}

export function BlockedReviewer({ reason }: { reason: string }) {
  return <Blocked reason={reason}>While this lasts, it can record no decision, so the queue is not shown. Its past decisions stay as they are.</Blocked>;
}

/** In place of the account's forms and first steps, which would all be refused. */
export function BlockedAccount({ reason }: { reason: string }) {
  return (
    <Blocked reason={reason}>
      While this lasts, it cannot submit posts, be given a prize, change its profile, connect or disconnect X, or request a re-review, and its public
      page is not shown. Anything it was already given is still paid. You can still download your data and erase your profile under{" "}
      <Link href={settingsPath("privacy")} className="font-semibold text-white underline decoration-white/30 underline-offset-4 hover:decoration-white">
        {SETTINGS_TITLES.privacy}
      </Link>
      .
    </Blocked>
  );
}

function Blocked({ reason, children }: { reason: string; children: ReactNode }) {
  return (
    <Panel className="max-w-[720px] p-6 md:p-8">
      <div role="status" className="space-y-3 text-[15px] leading-relaxed text-white/75">
        <p className="text-[17px] font-semibold text-text">Proofwork blocked this wallet.</p>
        <p>{children}</p>
        <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
          <span className="text-white/55">Reason: </span>
          {reason}
        </p>
        <p>If you think this is a mistake, write to @proofworkapp on X.</p>
      </div>
    </Panel>
  );
}
