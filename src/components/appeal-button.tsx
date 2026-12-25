"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { useSay } from "@/components/site/panel-live";
import { Button } from "@/components/ui/button";
import { useFormError } from "@/components/use-form-error";
import { sendJson } from "@/lib/send-json";

/** `prizesGone`: every place is given, so a pass can win nothing any more and the contributor should know before asking. */
export function AppealButton({ submissionId, prizesGone = false }: { submissionId: string; prizesGone?: boolean }) {
  const router = useRouter();
  const say = useSay();
  const [sending, setSending] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useFormError();

  async function appeal() {
    setSending(true);
    setError(null);
    try {
      await sendJson(`/api/submissions/${submissionId}/appeal`, {});
      say("Re-review requested. A person will look at your post again.");
      startRefresh(() => router.refresh());
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="mt-3">
      <Button variant="secondary" size="sm" busy={sending || refreshing} busyLabel="Requesting…" onClick={appeal}>
        Request a re-review
      </Button>
      <p className="mt-2 text-[12.5px] text-muted">
        You can ask once, until the funder closes the campaign.
        {prizesGone ? " Every prize is already given, so a pass would count on your profile only." : null}
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-[13px] text-fail">
          {error}
        </p>
      ) : null}
    </div>
  );
}
