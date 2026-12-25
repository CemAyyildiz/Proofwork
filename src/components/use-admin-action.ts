"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { useFormError } from "@/components/use-form-error";
import { makesStale, sendJson } from "@/lib/send-json";

/**
 * One operator change at a time: sends it to an admin route, which checks the
 * `ops` role again, and reloads the page's data. `busy` holds the key of the
 * change under way, so its own button can say so while the others are off.
 */
export function useAdminAction(path: string, labels: Record<string, string> = {}) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useFormError();

  /** True when the change went through. */
  async function send(key: string, body: Record<string, unknown>, method: "POST" | "DELETE" = "POST"): Promise<boolean> {
    setBusy(key);
    setError(null);
    let stale = true;
    try {
      await sendJson(path, body, { method, labels });
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "failed");
      stale = makesStale(e);
      return false;
    } finally {
      setBusy(null);
      // Also after a refusal: it usually means the list on screen is out of date. Not always (see `makesStale`).
      if (stale) router.refresh();
    }
  }

  return { busy, error, send };
}
