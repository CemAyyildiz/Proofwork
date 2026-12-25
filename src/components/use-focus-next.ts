"use client";

import { useEffect, useRef } from "react";

/**
 * For a button that is gone once it is pressed, as the first button of a step
 * that asks once more. The browser then drops the focus to the page: a
 * keyboard starts at the top again, and a screen reader says nothing about
 * what replaced the button. The returned function names the element that takes
 * the focus instead, by its id, as soon as it is drawn. Of a question that is
 * the safe answer, so a second Enter changes nothing.
 */
export function useFocusNext(): (id: string) => void {
  const next = useRef<string | null>(null);

  useEffect(() => {
    const el = next.current === null ? null : document.getElementById(next.current);
    // Not drawn yet, or still off: then it could not take the focus.
    if (el === null || (el as HTMLButtonElement).disabled) return;
    next.current = null;
    // Whoever went on to another control while this was on its way stays there.
    if (document.activeElement === null || document.activeElement === document.body) el.focus();
  });

  return (id) => {
    next.current = id;
  };
}
