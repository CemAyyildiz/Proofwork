import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { El, small } from "./small-dom";

/**
 * Connecting a wallet without a mouse. The kit draws its list for a pointer:
 * rows that no key reaches, buttons without a name, a window the keyboard does
 * not enter and Escape does not close. These tests use the real kit and its
 * real list, so a new version that draws something else shows here.
 */
const world = vi.hoisted(() => ({ connected: 0, signed: 0 }));
const wallet = (productId: string, productName: string, there: boolean) => ({
  productId,
  productName,
  productUrl: `https://${productId}.test`,
  productIcon: "",
  moduleType: "HOT_WALLET",
  // Not at once: the list says "Loading wallets..." first, as it does in a browser.
  isAvailable: () => new Promise<boolean>((r) => setTimeout(() => r(there), 30)),
  getAddress: async () => (world.connected++, { address: "G_FROM_" + productId }),
  signTransaction: async () => ({ signedTxXdr: "" }),
  signMessage: async () => (world.signed++, { signedMessage: "" }),
  signAuthEntry: async () => ({ signedAuthEntry: "" }),
  getNetwork: async () => ({ network: "", networkPassphrase: "" }),
});
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({ VARIAL_ID: "varial", VarialModule: function () { return wallet("varial", "Varial", true); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: function () { return wallet("xbull", "xBull", true); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", () => ({ HanaModule: function () { return wallet("hana", "Hana", false); } }));
vi.mock("@/config/public-env", () => ({ publicEnv: { isMainnet: false, networkPassphrase: "Test SDF Network ; September 2015", networkName: "Stellar testnet", horizonUrl: "https://example.test", walletConnectProjectId: null } }));

const { connectWallet, login, WalletCancelled } = await import("@/wallet/kit");

/** What the element with the focus is called. */
const at = () => (small.active() === small.body ? "(page)" : nameOf(small.active()));
const nameOf = (el: El) => el.attributes["aria-label"] ?? el.textContent.replace(/\s+/g, " ").trim();
const rows = () => small.body.querySelectorAll("li");
const drawn = () => vi.waitFor(() => expect(rows()).toHaveLength(3));
const opened: Array<[string, string]> = [];

/** The button of the page that opens the list, pressed with a key or with a mouse. */
function open(how: "key" | "mouse") {
  const button = new El(1, "button");
  button.setAttribute("aria-label", "Connect wallet");
  small.body.appendChild(button);
  button.focus();
  small.byKey = how === "key";
  const asked = connectWallet();
  // The page turns the button off while it waits for the wallet, so the browser takes the focus away from it.
  button.setAttribute("disabled", "");
  const end = asked.then((address) => ({ address }), (e: unknown) => ({ cancelled: e instanceof WalletCancelled }));
  return { end };
}

beforeAll(() => small.install());
beforeEach(() => {
  small.clear();
  opened.length = 0;
  vi.stubGlobal("open", (url: string, where: string) => void opened.push([url, where]));
});
afterEach(async () => {
  // Closes a list that a test left open, so that the next one starts from none.
  small.body.querySelectorAll("header")[0]?.querySelectorAll("button").at(-1)?.click();
  await vi.waitFor(() => expect(rows()).toHaveLength(0));
});

describe("the list of wallets", () => {
  it("is a dialog with a name, and the keyboard is in it as soon as it opens", async () => {
    open("key");
    await vi.waitFor(() => expect(small.active().attributes["role"]).toBe("dialog"));
    expect(small.active().attributes).toMatchObject({ "aria-modal": "true", "aria-label": "Connect wallet" });
    await drawn();
    await vi.waitFor(() => expect(at()).toBe("Varial"));
    expect(small.active().attributes["role"]).toBe("button");
  });

  it("connects the wallet that was reached with Tab and pressed with Enter, or with the space bar", async () => {
    for (const [key, wanted, address] of [["Enter", "Varial", "G_FROM_varial"], [" ", "xBull", "G_FROM_xbull"]] as const) {
      const { end } = open("key");
      await drawn();
      for (let i = 0; i < 12 && at() !== wanted; i++) small.press("Tab");
      expect(at()).toBe(wanted);
      small.press(key);
      expect(await end).toEqual({ address });
      small.clear();
    }
  });

  it("opens the site of a wallet that is not installed, as a click does", async () => {
    open("key");
    await drawn();
    for (let i = 0; i < 12 && !at().startsWith("Hana"); i++) small.press("Tab");
    small.press("Enter");
    expect(opened).toEqual([["https://hana.test", "_blank"]]);
  });

  it("keeps Tab inside, in both directions", async () => {
    open("mouse");
    await drawn();
    const seen = [];
    for (let i = 0; i < 7; i++) seen.push((small.press("Tab"), at()));
    expect(seen).toEqual(["What is a wallet?", "Close", "Varial", "xBull", expect.stringMatching(/^Hana/), "Stellar Wallets Kit", "What is a wallet?"]);
    small.press("Tab", { shift: true });
    expect(at()).toBe("Stellar Wallets Kit");
  });

  it("lets Tab go on to a window that the chosen wallet opened after it", async () => {
    open("key");
    await drawn();
    const frame = new El(1, "button");
    frame.setAttribute("aria-label", "in the wallet's own window");
    small.body.appendChild(frame);
    for (let i = 0; i < 12 && at() !== "Stellar Wallets Kit"; i++) small.press("Tab");
    small.press("Tab");
    expect(at()).toBe("in the wallet's own window");
  });

  it("is closed by Escape, which cancels the sign-in as its close button does", async () => {
    const { end } = open("key");
    await drawn();
    small.press("Escape");
    expect(await end).toEqual({ cancelled: true });
    expect(small.body.querySelectorAll("section")).toHaveLength(0);
  });

  it.each([
    ["Escape", () => small.press("Escape")],
    ["its close button", () => small.body.querySelectorAll("header")[0]!.querySelectorAll("button").at(-1)!.click()],
    ["a click beside it", () => small.body.querySelector(".stellar-wallets-kit")!.firstElementChild!.click()],
  ])("closed by %s while it still looks for the wallets, is gone at once and cancels the sign-in", async (_, close) => {
    const { end } = open("key");
    const list = await vi.waitFor(() => small.body.querySelector(".stellar-wallets-kit") ?? expect.fail("not drawn yet"), { interval: 1 });
    expect(small.body.textContent).toContain("Loading wallets...");
    close();
    // The kit takes its window away only once it knows its wallets, up to a second later. Its own classes are all "important".
    expect(list.style["display"]).toBe("none !important");
    expect(await Promise.race([end, new Promise((r) => setTimeout(() => r("still open"), 1000))])).toEqual({ cancelled: true });
    expect(small.body.querySelectorAll("section")).toHaveLength(0);
  });

  it("names the way back from the help page", async () => {
    open("key");
    await drawn();
    for (let i = 0; i < 12 && at() !== "What is a wallet?"; i++) small.press("Tab");
    small.press("Enter");
    await vi.waitFor(() => expect(at()).toBe("Back"));
    small.press("Enter");
    await vi.waitFor(() => expect(at()).toBe("What is a wallet?"));
  });

  it("chooses nothing by a key that is still held down from the button before it", async () => {
    const { end } = open("key");
    await drawn();
    await vi.waitFor(() => expect(at()).toBe("Varial"));
    small.press("Enter", { repeat: true });
    small.press(" ", { repeat: true });
    expect(await Promise.race([end, new Promise((r) => setTimeout(() => r("still open"), 60))])).toBe("still open");
  });

  it("opened with a mouse, puts no ring on a row nobody went to", async () => {
    open("mouse");
    await drawn();
    await new Promise((r) => setTimeout(r, 60));
    expect(small.active().attributes["role"]).toBe("dialog");
  });
});

describe("the two connect buttons of a page, the header's and its own, both pressed before the list is there", () => {
  const lists = () => small.body.querySelectorAll(".stellar-wallets-kit").map((l) => l.querySelector("section")!.attributes["role"]);
  beforeEach(() => {
    Object.assign(world, { connected: 0, signed: 0 });
    vi.stubGlobal("fetch", async (path: string) => Response.json(path === "/api/auth/challenge" ? { nonce: "n", message: "m", transaction: "t" } : { pubkey: "G_FROM_varial", roles: [], needsProfile: false }));
  });

  it("open one list, which the keyboard reaches, and ask the wallet for one signature", async () => {
    const button = new El(1, "button");
    small.body.appendChild(button);
    button.focus();
    small.byKey = true;
    const both = Promise.all([login(), login()]);
    await drawn();
    expect(lists()).toEqual(["dialog"]);
    await vi.waitFor(() => expect(at()).toBe("Varial"));
    small.press("Enter");
    expect(await both).toEqual([1, 2].map(() => ({ pubkey: "G_FROM_varial", roles: [], needsProfile: false })));
    expect(world).toEqual({ connected: 1, signed: 1 });
  });

  it("are both free again once the list is closed, and the next press opens it anew", async () => {
    const both = Promise.allSettled([login(), login()]);
    await drawn();
    small.press("Escape");
    expect((await both).map((end) => end.status === "rejected" && end.reason instanceof WalletCancelled)).toEqual([true, true]);
    const again = login();
    await drawn();
    small.body.querySelectorAll("li")[0]!.click();
    expect(await again).toMatchObject({ pubkey: "G_FROM_varial" });
  });
});
