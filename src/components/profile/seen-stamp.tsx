"use client";

import { useSeen } from "@/components/e/motion";
import { Stamp } from "@/components/site/stamp";
import { cx } from "@/components/ui/cx";

/**
 * A receipt's PASS stamp. It lands once the receipt is on screen, not while
 * it is still below the fold, and the wait is set by the card's place in its
 * row, so a long list never builds up a long delay.
 */
export function SeenStamp({ index = 0, className }: { index?: number; className?: string }) {
  const [ref, seen] = useSeen<HTMLSpanElement>();
  return (
    <span ref={ref} className={cx("inline-block", !seen && "[&_*]:[animation-play-state:paused]", className)}>
      <Stamp outcome="PASS" size="sm" delay={120 + (index % 3) * 90} />
    </span>
  );
}
