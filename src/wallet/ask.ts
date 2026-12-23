"use client";

import { buttonClasses } from "@/components/ui/button";

/** One question to the visitor about their wallet, with one way forward and a way out. */
export interface Ask {
  title: string;
  text: string;
  /** The forward button's label; without it the dialog only informs, beside its Cancel. */
  action?: string;
  /** Makes the forward button a link to a wallet app. The dialog then stays until `close()`. */
  href?: string;
}

/**
 * A modal dialog outside React: the wallet layer asks from inside a signature that any
 * page may have started. A tap on the forward button is what lets a browser open a window
 * or an app, so the answer resolves within that tap.
 */
export function ask({ title, text, action, href }: Ask): { answer: Promise<"go" | "cancel">; close: () => void } {
  const dialog = document.createElement("dialog");
  dialog.className =
    "m-auto w-[calc(100%-2rem)] max-w-[400px] rounded-[24px] border border-white/10 bg-[#111] p-6 text-text shadow-[0_30px_80px_-20px_rgba(0,0,0,0.9)] backdrop:bg-black/60";
  const heading = document.createElement("h2");
  heading.id = "wallet-ask-title";
  heading.className = "text-lg font-semibold";
  heading.textContent = title;
  dialog.setAttribute("aria-labelledby", heading.id);
  const body = document.createElement("p");
  body.className = "mt-2 text-sm leading-relaxed text-white/70";
  body.textContent = text;
  const row = document.createElement("div");
  row.className = "mt-5 flex flex-wrap gap-3";
  dialog.append(heading, body, row);

  const close = () => {
    dialog.close();
    dialog.remove();
  };
  const answer = new Promise<"go" | "cancel">((resolve) => {
    if (action) {
      const forward = document.createElement(href ? "a" : "button");
      forward.className = buttonClasses("primary");
      forward.textContent = action;
      if (forward instanceof HTMLAnchorElement) {
        forward.href = href!;
        forward.rel = "noreferrer";
      } else {
        forward.type = "button";
        forward.addEventListener("click", () => {
          resolve("go");
          close();
        });
      }
      row.append(forward);
    }
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = buttonClasses("secondary");
    cancel.textContent = "Cancel";
    const refuse = () => {
      resolve("cancel");
      close();
    };
    cancel.addEventListener("click", refuse);
    // Escape, or Android's back gesture.
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      refuse();
    });
    row.append(cancel);
  });
  document.body.append(dialog);
  dialog.showModal();
  return { answer, close };
}
