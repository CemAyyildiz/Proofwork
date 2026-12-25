"use client";

import { useState, useSyncExternalStore } from "react";
import { signedOut } from "@/lib/signed-out";

/** Whether the server has told this page that its sign-in is over (src/lib/signed-out.ts). */
export const useSignedOut = (): boolean => useSyncExternalStore(signedOut.subscribe, signedOut.get, () => false);

/**
 * What a form or a step has said. It stays on the page when the sign-in ends
 * under it, and the visitor connects again in the header: what was said about
 * that is over then, and goes.
 */
export function useSaid<T>(): [T | null, (value: T | null) => void] {
  const over = useSignedOut();
  const [said, setSaid] = useState<{ value: T; over: boolean } | null>(null);
  const shown = said === null || (said.over && !over) ? null : said.value;
  return [shown, (value) => setSaid(value === null ? null : { value, over: signedOut.get() })];
}

/** A form's error line. */
export const useFormError = () => useSaid<string>();
