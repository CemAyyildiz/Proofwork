"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

/** The panel's title, where focus goes when the button that was pressed is gone. */
export const PANEL_TITLE_ID = "submission-title";

const Say = createContext<(text: string) => void>(() => undefined);

/** For a button that replaces the panel's content: tells `PanelLive` what happened, before the page is refreshed. */
export const useSay = () => useContext(Say);

/**
 * Submitting or asking for a re-review replaces the form or the button that
 * did it. This wrapper stays: it reads out what happened, and once the new
 * content is here (`step` changed) moves the focus to the panel's title.
 */
export function PanelLive({ step, children }: { step: string; children: ReactNode }) {
  const [said, setSaid] = useState("");
  const focusNext = useRef(false);
  const say = useCallback((text: string) => {
    focusNext.current = true;
    setSaid(text);
  }, []);

  useEffect(() => {
    if (!focusNext.current) return;
    focusNext.current = false;
    document.getElementById(PANEL_TITLE_ID)?.focus();
  }, [step]);

  return (
    <Say value={say}>
      <p role="status" className="sr-only">
        {said}
      </p>
      {children}
    </Say>
  );
}
