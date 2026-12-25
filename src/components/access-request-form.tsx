"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { useFormError } from "@/components/use-form-error";
import { sendJson } from "@/lib/send-json";

/** Set on paper: black ink, white wells. */
const field =
  "mt-2 w-full rounded-[16px] border border-black/15 bg-white px-4 py-3 text-[15px] text-paper-ink placeholder:text-black/35 focus-visible:border-black focus-visible:outline-black";
const label = "block font-mono text-[11px] font-medium uppercase tracking-[0.16em] text-black/65";

/**
 * Asks the operator for funder access: a team name and a note, nothing else.
 * The limits mirror `funderRequestSchema`; the server checks them again.
 */
export function AccessRequestForm() {
  const router = useRouter();
  const [sending, setSending] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [error, setError] = useFormError();
  const teamId = useId();
  const noteId = useId();

  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setSending(true);
    setError(null);
    const f = new FormData(e.currentTarget);
    try {
      await sendJson("/api/access/requests", { team: f.get("team"), note: f.get("note") }, { labels: { team: "Team or project name", note: "What you plan to run" } });
      startRefresh(() => router.refresh());
    } catch (err) {
      setError(err instanceof Error ? err.message : "failed");
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="text-paper-ink">
      <label htmlFor={teamId} className={label}>
        Team or project name
      </label>
      <input id={teamId} name="team" required minLength={2} maxLength={80} autoComplete="off" className={field} />
      <label htmlFor={noteId} className={`${label} mt-5`}>
        What do you plan to run?
      </label>
      <textarea
        id={noteId}
        name="note"
        required
        maxLength={500}
        rows={4}
        className={field}
        placeholder="The campaign you have in mind, roughly how many contributors and what budget."
      />
      <p className="mt-2 text-[12.5px] leading-relaxed text-black/65">
        The operator answers on this page and also sees the Telegram name in your settings, if you saved one. Leave other contact details out.
      </p>
      {error ? (
        <p role="alert" className="mt-2 text-[13px] font-medium text-[#b42318]">
          {error}
        </p>
      ) : null}
      <Button type="submit" busy={sending || refreshing} busyLabel="Sending…" className="mt-5">
        Request funder access
      </Button>
    </form>
  );
}
