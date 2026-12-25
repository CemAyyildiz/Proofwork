import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it, vi } from "vitest";

/**
 * A computer, WalletConnect's list, and a wallet from it that has a desktop
 * app: WalletConnect's directory gives one to Scopuly, Atomic Wallet, Bron and
 * MaxWallet. Its "Desktop" tab opens the app and shows one button, "Try
 * again". Unpatched (patches/@reown__appkit-scaffold-ui), that button started
 * a second pairing, which this page never heard of and which kept
 * WalletConnect from opening again in that browser.
 *
 * The list is the real AppKit with its real views and its real provider,
 * started with the options kit.ts gives it. The relay and the wallet are the
 * test's; the wallet approves what WalletConnect's own library lets a Stellar
 * wallet approve.
 */
const kitDir = realpathSync("node_modules/@creit.tech/stellar-wallets-kit");
const appkit = realpathSync(`${kitDir}/../../@reown/appkit`);
const reown = (name: string) => realpathSync(`${appkit}/../${name}`);
const provider = realpathSync(`${appkit}/../../@walletconnect/universal-provider`);
const load = (dir: string, file: string) => import(/* @vite-ignore */ pathToFileURL(`${dir}/${file}`).href);
const ui = `${reown("appkit-scaffold-ui")}/dist/esm/src`;

const ACCOUNT = "GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37";
const SCOPULY = { id: "9c78", name: "Scopuly", mobile_link: "scopuly://", desktop_link: "scopuly://", webapp_link: "https://app.scopuly.com/wc" };

type AppKit = { open(o: { uri: string }): Promise<void>; close(): Promise<void>; injectModalUi: () => Promise<void> };
const page = vi.hoisted(() => ({ start: null as null | ((appKitOptions: object) => object), pairings: new Map<string, () => void>(), count: 0, address: "" }));

/** The kit's module as far as the list goes: its own pairing, AppKit only to show the link, and the wait for the approval. */
vi.mock("@creit.tech/stellar-wallets-kit/modules/wallet-connect", () => ({
  WalletConnectTargetChain: { PUBLIC: "stellar:pubnet", TESTNET: "stellar:testnet" },
  WalletConnectModule: class {
    productId = "wallet_connect";
    productName = "WalletConnect";
    signClient = { connect: async () => ({ uri: "" }), session: { values: [] as object[] }, disconnect: async () => undefined };
    modal: AppKit;
    constructor(params: { appKitOptions: object }) {
      this.modal = page.start!(params.appKitOptions) as AppKit;
    }
    isAvailable = async () => true;
    signTransaction = vi.fn();
    signMessage = vi.fn();
    signAuthEntry = vi.fn();
    closeSession = vi.fn();
    async getAddress() {
      const uri = `wc:page${++page.count}@2?relay-protocol=irn&symKey=0`;
      const approval = new Promise<void>((resolve) => page.pairings.set(uri, resolve));
      await this.modal.open({ uri });
      await approval;
      await this.modal.close();
      return { address: page.address };
    }
  },
}));
const other = (productId: string) => ({ productId, productName: productId, isAvailable: async () => false, getAddress: vi.fn(), signTransaction: vi.fn(), signMessage: vi.fn(), signAuthEntry: vi.fn() });
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({ VARIAL_ID: "varial", VarialModule: function () { return other("varial"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/lobstr", () => ({ LobstrModule: function () { return other("lobstr"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", () => ({ HanaModule: function () { return other("hana"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: function () { return other("xbull"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hotwallet", () => ({ HotWalletModule: function () { return other("hot-wallet"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/state", () => ({ wcSessionPaths: { value: [] }, selectedModuleId: { value: undefined }, allowedWallets: { value: [] } }));
vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => {
  let modules: { productId: string; getAddress(): Promise<{ address: string }> }[] = [];
  return {
    StellarWalletsKit: {
      init: (o: { modules: typeof modules }) => void (modules = o.modules),
      refreshSupportedWallets: async () => [],
      // The visitor picks WalletConnect in the kit's list.
      authModal: () => modules.find((m) => m.productId === "wallet_connect")!.getAddress(),
    },
  };
});
vi.mock("@/config/public-env", () => ({
  publicEnv: { isMainnet: true, networkPassphrase: "Public Global Stellar Network ; September 2015", networkName: "Stellar mainnet", horizonUrl: "https://example.test", walletConnectProjectId: "0123456789abcdef0123456789abcdef" },
}));

const settle = () => new Promise((r) => setTimeout(r, 300));
/** The links that opened the desktop app, as the pairing each one carries. */
const opened: string[] = [];
let listOpen: () => boolean;
let connectWallet: () => Promise<string>;
let openDesktopTab: () => { tryAgain(): void };

beforeAll(async () => {
  page.address = ACCOUNT;
  const kept = new Map<string, string>();
  const storage = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  const el = () => ({ style: {}, setAttribute: () => undefined, appendChild: () => undefined, insertAdjacentElement: () => undefined, remove: () => undefined });
  const document = { title: "", getElementsByTagName: () => [], createElement: el, createTextNode: el, querySelector: () => null, querySelectorAll: () => [], head: el(), body: el(), documentElement: el(), addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36", maxTouchPoints: 0, onLine: true });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("sessionStorage", storage);
  // Nothing leaves this machine.
  vi.stubGlobal("fetch", async () => Response.json({ data: [], count: 0, features: [], allowedOrigins: [] }));
  vi.stubGlobal("WebSocket", class { constructor() { throw new Error("offline"); } });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);

  const [{ createAppKit }, { mainnet }, controllers, { UniversalProvider }, { buildApprovedNamespaces }] = await Promise.all([
    load(appkit, "dist/esm/exports/core.js"),
    load(appkit, "dist/esm/exports/networks.js"),
    load(reown("appkit-controllers"), "dist/esm/exports/index.js"),
    load(provider, "dist/index.cjs"),
    load(realpathSync(`${provider}/../utils`), "dist/index.cjs"),
  ]);
  await load(ui, "views/w3m-connecting-wc-view/index.js");
  await load(ui, "partials/w3m-connecting-wc-desktop/index.js");

  vi.stubGlobal("document", document);
  vi.stubGlobal("window", {
    location: { origin: "https://proofwork.online", hostname: "proofwork.online", href: "https://proofwork.online/" },
    navigator, document, localStorage: storage, matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
    addEventListener: () => undefined, removeEventListener: () => undefined, dispatchEvent: () => true,
    open: (url: string) => void opened.push(new URL(url).searchParams.get("uri")!),
  });

  // AppKit's own provider. Behind it, the relay, and the wallet that approves the last link it was opened with.
  const stellar = { chains: ["stellar:pubnet"], methods: ["stellar_signXDR", "stellar_signMessage"], events: [], accounts: [`stellar:pubnet:${ACCOUNT}`] };
  const signClient = {
    core: { storage: { getItem: async () => undefined, setItem: async () => undefined, removeItem: async () => undefined }, crypto: { getClientId: async () => "client" }, pairing: { pairings: { getAll: () => [] } } },
    session: { getAll: () => [] }, pairing: { getAll: () => [] }, proposal: { getAll: () => [] }, on: () => undefined,
    connect: async ({ optionalNamespaces }: { optionalNamespaces: object }) => {
      const uri = "wc:appkit@2?relay-protocol=irn&symKey=1";
      const approved = new Promise<void>((resolve) => page.pairings.set(uri, resolve));
      const approval = async () => {
        await approved;
        const namespaces = buildApprovedNamespaces({ proposal: { requiredNamespaces: {}, optionalNamespaces }, supportedNamespaces: { stellar } });
        return { topic: "own", expiry: Date.now() / 1000 + 604_800, namespaces, peer: { metadata: { name: "Scopuly", icons: [] } } };
      };
      return { uri, approval };
    },
  };
  const universalProvider = await UniversalProvider.init({ projectId: "0123456789abcdef0123456789abcdef", metadata: {}, client: signClient });
  page.start = (appKitOptions) => {
    // As the kit's module calls it (modules/wallet-connect.module.js), plus the provider above, which would otherwise go to the relay.
    const modal = createAppKit({ projectId: "0123456789abcdef0123456789abcdef", manualWCControl: true, enableReconnect: true, networks: [mainnet], ...appKitOptions, universalProvider });
    modal.injectModalUi = async () => undefined; // draws <w3m-modal>, which needs a browser
    return modal;
  };
  listOpen = () => controllers.ModalController.state.open;
  openDesktopTab = () => {
    controllers.RouterController.push("ConnectingWalletConnect", { wallet: SCOPULY });
    const elements = (globalThis as unknown as { customElements: { get(n: string): new () => Record<string, unknown> } }).customElements;
    const view = new (elements.get("w3m-connecting-wc-view"))() as { platforms: string[]; platform: string; platformTemplate(): { values: unknown[] } };
    expect(view.platforms).toContain("desktop");
    view.platform = "desktop";
    const tab = new (elements.get("w3m-connecting-wc-desktop"))() as { onRetry?: unknown; onRender(): void; onTryAgain(): void };
    // What the view hands the tab, as the browser would set it on the element.
    tab.onRetry = view.platformTemplate().values.find((v) => typeof v === "function");
    tab.onRender();
    return { tryAgain: () => tab.onTryAgain() };
  };
  ({ connectWallet } = await import("@/wallet/kit"));
}, 60_000);

it("'Try again' for a wallet's desktop app keeps to the pairing the page is waiting for, and WalletConnect still opens afterwards", async () => {
  let address: string | null = null;
  void connectWallet().then((a) => (address = a), () => undefined);
  await vi.waitFor(() => expect(listOpen()).toBe(true), { timeout: 8000 });

  // The app was closed and lost the first link. "Try again", and this time the visitor approves in the app.
  const tab = openDesktopTab();
  expect(opened).toEqual([expect.stringMatching(/^wc:page1@/)]);
  tab.tryAgain();
  await settle();
  expect(opened).toHaveLength(2);
  page.pairings.get(opened.at(-1)!)!();
  await settle();
  const heard = address;

  // They press WalletConnect once more, now or on a later visit: the list has to open.
  void connectWallet().catch(() => undefined);
  await settle();
  expect({ "the page heard of the approval": heard, "the list opens again": listOpen() }).toEqual({
    "the page heard of the approval": ACCOUNT,
    "the list opens again": true,
  });
});

it("has the keyboard as soon as it is drawn, gets it back on Tab, and returns it to the list when it closes", async () => {
  // Unpatched, it asked for the focus before there was anything to give it to: the keyboard stayed on the list below.
  const { W3mModal } = await load(ui, "modal/w3m-modal/index.js");
  const card = { focus: vi.fn() };
  const row = { focus: vi.fn() };
  Object.assign(document, { activeElement: row });
  let onScreen: typeof card | null = null;
  const modal = Object.create(W3mModal.prototype, {
    shadowRoot: { value: { querySelector: () => onScreen } },
    updateComplete: { get: () => Promise.resolve().then(() => (onScreen = card)) },
  }) as { onAddKeyboardListener(): void; onRemoveKeyboardListener(): void };
  const heard: ((e: object) => void)[] = [];
  vi.spyOn(window, "addEventListener").mockImplementation(((_: string, f: (e: object) => void) => void heard.push(f)) as never);

  modal.onAddKeyboardListener();
  await settle();
  expect(card.focus).toHaveBeenCalledTimes(1);
  heard[0]!({ key: "Tab", target: { tagName: "A" } });
  expect(card.focus).toHaveBeenCalledTimes(2);
  heard[0]!({ key: "Tab", target: { tagName: "W3M-MODAL" } });
  expect(card.focus).toHaveBeenCalledTimes(2);

  // The kit's list stays open below it when the visitor closes it without a wallet.
  expect(row.focus).not.toHaveBeenCalled();
  modal.onRemoveKeyboardListener();
  expect(row.focus).toHaveBeenCalledTimes(1);
});
