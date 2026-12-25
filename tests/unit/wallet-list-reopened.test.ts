import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { small } from "./small-dom";

/**
 * The real wallet kit, its real list and `connectWallet`; only the wallets are
 * the test's. The kit hears which wallet was tapped only once it has asked
 * every wallet whether it is there, which takes up to a second. The first time
 * the list says "Loading wallets..." until then. Opened again it would draw
 * the rows of the last time at once, and a tap on one of them went nowhere.
 */
const wallet = (productId: string, productName: string, there: () => Promise<boolean>, address = "G_FROM_" + productId) => ({
  productId,
  productName,
  productUrl: "https://example.test",
  productIcon: "",
  moduleType: "HOT_WALLET",
  isAvailable: there,
  getAddress: async () => ({ address }),
  signTransaction: async () => ({ signedTxXdr: "" }),
  signMessage: async () => ({ signedMessage: "" }),
  signAuthEntry: async () => ({ signedAuthEntry: "" }),
  getNetwork: async () => ({ network: "", networkPassphrase: "" }),
});
// The usual computer on proofwork.online: Varial is there and already lets this site in, so it answers at once. LOBSTR is not,
// and its library takes two seconds to say so; the kit waits one second for it each time the list opens.
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({ VARIAL_ID: "varial", VarialModule: function () { return wallet("varial", "Varial", async () => true); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/lobstr", () => ({ LobstrModule: function () { return wallet("lobstr", "LOBSTR", () => new Promise((r) => setTimeout(() => r(false), 2000))); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", () => ({ HanaModule: function () { return wallet("hana", "Hana", async () => false); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: function () { return wallet("xbull", "xBull", async () => true); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hotwallet", () => ({ HotWalletModule: function () { return wallet("hot-wallet", "HOT Wallet", async () => true); } }));
vi.mock("@/config/public-env", () => ({ publicEnv: { isMainnet: true, networkPassphrase: "Public Global Stellar Network ; September 2015", networkName: "Stellar mainnet", horizonUrl: "https://example.test", walletConnectProjectId: null } }));

beforeAll(() => small.install());
beforeEach(() => small.clear());

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const row = (name: string) => small.body.all().find((n) => n.localName === "li" && n.textContent.includes(name));
async function tapWhenDrawn(name: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const li = row(name);
    if (li) return li.click();
    await pause(10);
  }
  throw new Error(`${name} was never drawn: ${small.body.textContent}`);
}
const orStuck = (p: Promise<string>) => Promise.race([p, pause(2500).then(() => "still waiting, the list is open and nothing happens")]);

describe("a tap on a wallet as soon as the list shows it", () => {
  it("connects the first time, and the second time the list is opened", async () => {
    const { connectWallet } = await import("@/wallet/kit");
    const first = connectWallet();
    await tapWhenDrawn("Varial");
    expect(await orStuck(first)).toBe("G_FROM_varial");
    await pause(50);

    const second = connectWallet();
    await tapWhenDrawn("Varial");
    expect(await orStuck(second)).toBe("G_FROM_varial");
  });
});
