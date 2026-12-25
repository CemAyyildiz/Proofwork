/** How often a close is repeated until the kit hears it. */
const CLOSE_AGAIN_MS = 100;

/**
 * Adds to the wallet kit's list what it lacks, and again whenever the kit
 * draws something new. The kit draws it for a pointer only: the rows are bare
 * list items that no key reaches, its buttons have no name, the keyboard stays
 * on the page behind the window, and Escape does nothing. Without a mouse
 * nobody could connect a wallet, and a screen reader found no list. And a
 * close went nowhere while the list said "Loading wallets...".
 *
 * `byKey`: the list was opened with the keyboard, so the first wallet takes
 * the focus once it is drawn. After a click or a tap only the window has it,
 * and no row is marked that nobody went to. Returns how to stop.
 */
export function completeList(kit: HTMLElement, byKey: boolean): () => void {
  // The kit draws the shade over the page, and the window after it.
  const shade = kit.firstElementChild;
  const list = kit.querySelector<HTMLElement>("section") ?? kit;
  list.setAttribute("role", "dialog");
  list.setAttribute("aria-modal", "true");
  list.setAttribute("aria-label", "Connect wallet");
  list.setAttribute("tabindex", "-1");
  list.style.outline = "none";

  const all = (tags: string) => [...list.querySelectorAll<HTMLElement>(tags)];
  const inHeader = () => [...(list.querySelector("header")?.querySelectorAll<HTMLElement>("button") ?? [])];

  function complete(): void {
    for (const ul of all("ul")) ul.setAttribute("role", "group");
    for (const row of all("li")) {
      row.setAttribute("role", "button");
      row.setAttribute("tabindex", "0");
    }
    // Each says "Varial icon" beside the name.
    for (const icon of all("img")) icon.setAttribute("aria-hidden", "true");
    const buttons = inHeader();
    buttons.at(-1)?.setAttribute("aria-label", "Close");
    // The first one is the help, and on the help page, the only one with these headings, the way back from it.
    if (buttons.length > 1) buttons[0]?.setAttribute("aria-label", all("h3").length > 0 ? "Back" : "What is a wallet?");
    if (byKey && document.activeElement === list) all("li")[0]?.focus();
  }

  const close = () => inHeader().at(-1)?.click();
  let closing: ReturnType<typeof setInterval> | undefined;

  /** The kit listens for a close only once every wallet has said whether it is there, up to a second after the list opens. */
  function onClick(e: Event): void {
    const at = e.target as Element;
    if (closing !== undefined || !(at === shade || inHeader().at(-1)?.contains(at))) return;
    // The kit's own classes are all "important".
    kit.style.setProperty("display", "none", "important");
    closing = setInterval(close, CLOSE_AGAIN_MS);
  }

  function onKeyDown(e: KeyboardEvent): void {
    const at = document.activeElement;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if ((e.key === "Enter" || e.key === " ") && at?.tagName === "LI") {
      e.preventDefault();
      // Held down since the button that opened the list, it is no choice of a wallet.
      if (!e.repeat) (at as HTMLElement).click();
    } else if (e.key === "Tab") {
      const stops = all("button, li, a");
      const [from, to] = e.shiftKey ? [stops[0], stops.at(-1)] : [stops.at(-1), stops[0]];
      // A wallet may open its own window after the list: Tab goes on to that.
      if (at !== from || (!e.shiftKey && kit.parentElement?.nextElementSibling)) return;
      e.preventDefault();
      to?.focus();
    }
  }

  kit.addEventListener("click", onClick);
  list.addEventListener("keydown", onKeyDown);
  const drawn = new MutationObserver(complete);
  drawn.observe(list, { childList: true, subtree: true });
  list.focus({ preventScroll: true });
  complete();
  return () => {
    clearInterval(closing);
    drawn.disconnect();
    kit.removeEventListener("click", onClick);
    list.removeEventListener("keydown", onKeyDown);
  };
}
