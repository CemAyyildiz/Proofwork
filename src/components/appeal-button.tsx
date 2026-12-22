"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { sendJson } from "@/lib/send-json";

export function AppealButton({ submissionId }: { submissionId: string }) {
  const router = useRouter();
  const [sending, setSending] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useState<string | null>(null);

  async function appeal() {
    setSending(true);
    setError(null);
    try {
      await sendJson(`/api/submissions/${submissionId}/appeal`, {});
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
      <p className="mt-2 text-[12.5px] text-muted">You can do this once while the campaign is open.</p>
      {error ? (
        <p role="alert" className="mt-2 text-[13px] text-fail">
          {error}
        </p>
      ) : null}
    </div>
  );
}
