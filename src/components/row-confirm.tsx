"use client";

import { useId, useState } from "react";
import { Button, type ButtonVariant } from "@/components/ui/button";
import { useFocusNext } from "./use-focus-next";

/** An action on one row of an operator's list. It asks once more in its own place before it is sent. */
export function RowConfirm({
  label,
  busyLabel,
  danger = false,
  disabled,
  busy,
  onConfirm,
}: {
  /** The verb: "Revoke". The second button reads "Confirm revoke". */
  label: string;
  busyLabel: string;
  danger?: boolean;
  /** Another change is under way. */
  disabled: boolean;
  /** This one is. */
  busy: boolean;
  /** Sends it; true when it went through. */
  onConfirm: () => Promise<boolean>;
}) {
  const [confirming, setConfirming] = useState(false);
  const focusNext = useFocusNext();
  const id = useId();
  const variant = (otherwise: ButtonVariant): ButtonVariant => (danger ? "danger" : otherwise);

  if (!confirming) {
    return (
      <Button
        id={`${id}-first`}
        size="sm"
        variant={variant("secondary")}
        disabled={disabled}
        onClick={() => {
          focusNext(`${id}-cancel`);
          setConfirming(true);
        }}
      >
        {label}
      </Button>
    );
  }
  return (
    <div className="flex flex-wrap justify-end gap-2.5">
      <Button
        size="sm"
        variant={variant("primary")}
        disabled={disabled}
        busy={busy}
        busyLabel={busyLabel}
        onClick={async () => {
          if (await onConfirm()) setConfirming(false);
        }}
      >
        {`Confirm ${label.toLowerCase()}`}
      </Button>
      <Button
        id={`${id}-cancel`}
        size="sm"
        variant="secondary"
        disabled={disabled}
        onClick={() => {
          focusNext(`${id}-first`);
          setConfirming(false);
        }}
      >
        Cancel
      </Button>
    </div>
  );
}
