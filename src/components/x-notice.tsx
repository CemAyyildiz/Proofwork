import Link from "next/link";
import type { XNotice } from "@/components/contributor-state";
import { cx } from "@/components/ui/cx";

/** What happened to the last connect attempt, wherever it came back to: an alert when it went wrong, a status otherwise. */
export function XNoticeText({ notice, className, muted = "text-white/60" }: { notice: XNotice; className?: string; muted?: string }) {
  const failed = notice.tone === "fail";
  return (
    <p role={failed ? "alert" : "status"} className={cx(className, failed ? "text-fail" : muted)}>
      {notice.text}
    </p>
  );
}

/** Beside every link that connects X: what is stored, readable before the person agrees to it. */
export function XDataLink() {
  return (
    <Link
      href="/data"
      className="inline-flex min-h-11 items-center rounded-sm text-[13px] font-semibold text-white/70 underline decoration-white/25 underline-offset-4 hover:text-white"
    >
      What Proofwork stores
    </Link>
  );
}
