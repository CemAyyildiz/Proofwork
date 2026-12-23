"use client";

import type { StellarWalletsKit as Kit } from "@creit.tech/stellar-wallets-kit/sdk";
import { Networks, type ModuleInterface, type SwkAppTheme } from "@creit.tech/stellar-wallets-kit/types";
import type { WalletConnectModule } from "@creit.tech/stellar-wallets-kit/modules/wallet-connect";
import { fetchOrSay } from "@/lib/send-json";
import { publicEnv } from "@/config/public-env";
import { guardHot, guardWalletConnect, guardXBull, WalletCancelled } from "./guards";

export { WalletCancelled };

/**
 * Browser-only wallet layer. The kit is a static singleton; we initialise it
 * once, on the network the app was built for, with Varial (formerly Freighter) first and the other
 * Stellar wallets that can sign a message after it.
 * Secret keys never exist in this process.
 *
 * The kit is loaded on the first wallet action, never with the page: on
 * import it writes its theme variables onto <html>, and a page that loads it
 * before hydration no longer matches the server's <html>.
 */
let loaded: Promise<typeof Kit> | null = null;

/** The WalletConnect module, when one was configured. */
let bridge: ModuleInterface | null = null;

/** How long the wallet list waits for WalletConnect before it opens without it. */
export const BRIDGE_WAIT_MS = 6000;

/**
 * WalletConnect's relay by its .com name. The client's default, relay.walletconnect.org,
 * is cut by some networks (seen in Turkey, with reown.com and web3modal.org): tapping
 * WalletConnect then opened nothing. Both names lead to the same relay, so a wallet that
 * uses the other one still meets the page there. The phone's wallet list has the same
 * problem and no option for it: see patches/@reown__appkit-common.
 */
const RELAY_URL = "wss://relay.walletconnect.com";

/** How long a tap on WalletConnect waits for the relay before it says it cannot be reached. */
export const RELAY_WAIT_MS = 15_000;

/** The kit's modal in Proofwork's dark tokens, so it doesn't flash a white sheet over the page. */
const THEME: SwkAppTheme = {
  background: "#181818",
  "background-secondary": "#0c0c0c",
  "foreground-strong": "#f2f1ec",
  foreground: "#f2f1ec",
  "foreground-secondary": "#c9c7be",
  primary: "#fdda24",
  "primary-foreground": "#0f0f0f",
  transparent: "rgba(0, 0, 0, 0)",
  lighter: "#1f1f1f",
  light: "#181818",
  "light-gray": "#5a5a57",
  gray: "#8a8a86",
  danger: "#f87171",
  border: "rgba(255, 255, 255, 0.12)",
  shadow: "0 24px 48px -12px rgba(0, 0, 0, 0.6)",
  "border-radius": "0.75rem",
  "font-family": "inherit",
};

/**
 * WalletConnect explorer IDs of the Stellar wallets the phone list offers, for the
 * build's network: every one listed there for that network with an iPhone and an Android
 * app (2026-12-23), except custody platforms (Dfns, GK8, Anchorage, MPCVault) and Trezor,
 * whose link does not take a WalletConnect pairing. Varial first, as the one Proofwork's
 * own guides use.
 */
export const WALLETCONNECT_WALLETS = {
  mainnet: [
    "997a355c8f682468706a76cff1b004a7115f505fb962dac54b6e9b442dd1c380", // Varial
    "76a3d548a08cf402f5c7d021f24fd2881d767084b387a5325df88bc3d4b6f21b", // LOBSTR
    "aee5083aac025c4c3f1c9afc31ea89dbddca0b1c248195bef469fc4886ae3ab2", // HOT Wallet
    "9c78aee7d8a771255942334d06d2cbab89e2178ee49fee4ea3b6c78032fcac76", // Scopuly
    "0b415a746fb9ee99cce155c2ceca0c6f6061b1dbca2d722b3ba16381d0562150", // SafePal
    "380efff687c7d2222d62378c588d45d2e0ff40a0fc4d8f778c4d6fbe58cec5ed", // Atomic Wallet
    "84b43e8ddfcd18e5fcb5d21e7277733f9cccef76f7d92c836d0e481db0c70c04", // Blockchain.com
    "34fca0f0eaa51af856cc7f205bacc36ede45545fa987fd81274e53db7718a183", // COCA Wallet
    "d757db40fd0987092673c8c4f33398ac48bb52aa12abb027a652fb4c50b2dce0", // Bron
    "63488e0e0679da829dd964a670f2d0bf8643f52aa2d5a8a8539c3a4fcad6a78a", // Trustee Wallet
    "482779b01ffd93b70c1f62e7905658ca1a6b02799f498b07cce423f7841aed75", // Zypto
    "0db9b539a5e519dab9097250f5abb6f0b2a11c2e17dee313b650401e089945b8", // MaxWallet
    "a4604022bf9199ca6d762c5663d8a6186a9ca4b607b9dcb29bcb81054d6f1091", // SwiftEx Wallet
    "ec1fddec78ac2ae4d3c2e1215740399885381819c91a4254006177df0e86688d", // UKey Wallet
    "a1f3f8956346e2ba29e25bc5252c6dc0b2afa9ee17aa13ecd026abafedaf8696", // Hero Wallet
    "7ef48bf6722bd9694ab35f1fa9f8239ef1d44dc721c6950b9afe2468a77aad5a", // Kotai Wallet
    "0e4915107da5b3408b38e248f7a710f4529d54cd30e9d12ff0eb886d45c18e92", // Arculus Wallet
  ],
  testnet: [
    "997a355c8f682468706a76cff1b004a7115f505fb962dac54b6e9b442dd1c380", // Varial
    "9c78aee7d8a771255942334d06d2cbab89e2178ee49fee4ea3b6c78032fcac76", // Scopuly
    "ec1fddec78ac2ae4d3c2e1215740399885381819c91a4254006177df0e86688d", // UKey Wallet
    "7ef48bf6722bd9694ab35f1fa9f8239ef1d44dc721c6950b9afe2468a77aad5a", // Kotai Wallet
  ],
} as const;

/** A phone or tablet. An iPad's Safari calls itself a Mac, but no Mac has a touch screen. */
function onPhone(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  return /android|iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1);
}

/**
 * The list for a phone: WalletConnect first, named after the apps it opens, since "WalletConnect"
 * alone does not say that it is the way to Varial or LOBSTR. Wallets that exist only as a browser
 * extension are left out unless the browser has them: their row was a link to a site that offers
 * nothing a phone can install into its browser.
 */
async function phoneList(wc: ModuleInterface, others: ModuleInterface[]): Promise<ModuleInterface[]> {
  wc.productName = publicEnv.isMainnet ? "WalletConnect: Varial, LOBSTR…" : "WalletConnect: Varial…";
  const usable = await Promise.all(
    others.map((m) => (EXTENSION_ONLY.has(m.productId) ? m.isAvailable().catch(() => false) : true)),
  );
  return [wc, ...others.filter((_, i) => usable[i])];
}

function walletConnectWallets(): readonly string[] {
  return WALLETCONNECT_WALLETS[publicEnv.isMainnet ? "mainnet" : "testnet"];
}

/** Module ids of the wallets that reach a page only through a browser extension. */
const EXTENSION_ONLY: ReadonlySet<string> = new Set(["varial", "lobstr", "hana"]);

/** The kit's own words for a closed wallet list, and ours for a wallet the visitor turned back from. */
const CANCELLED: ReadonlySet<string> = new Set(["The user closed the modal.", new WalletCancelled().message]);

function kit(): Promise<typeof Kit> {
  loaded ??= (async () => {
    const [{ StellarWalletsKit }, { VarialModule, VARIAL_ID }, { xBullModule }, { LobstrModule }, { HanaModule }] = await Promise.all([
      import("@creit.tech/stellar-wallets-kit/sdk"),
      import("@creit.tech/stellar-wallets-kit/modules/varial"),
      import("@creit.tech/stellar-wallets-kit/modules/xbull"),
      import("@creit.tech/stellar-wallets-kit/modules/lobstr"),
      import("@creit.tech/stellar-wallets-kit/modules/hana"),
    ]);
    // Only wallets that sign a message: signing in is a signed message, and a wallet
    // without it (Albedo, Ledger, Trezor) would stop every visitor at the first step.
    const xbull = new xBullModule();
    guardXBull(xbull);
    let modules: ModuleInterface[] = [new VarialModule(), xbull, new LobstrModule(), new HanaModule()];
    if (publicEnv.isMainnet) {
      // HOT signs for mainnet whatever network it is asked for, so a testnet build leaves it out.
      const { HotWalletModule } = await import("@creit.tech/stellar-wallets-kit/modules/hotwallet");
      const hot = new HotWalletModule();
      guardHot(hot);
      modules.push(hot);
    }
    const projectId = publicEnv.walletConnectProjectId;
    if (projectId) {
      // The Varial mobile app connects only over WalletConnect, also from its own in-app browser.
      // Loaded only when configured: it pulls in Reown AppKit.
      const { WalletConnectModule: Module, WalletConnectTargetChain } = await import("@creit.tech/stellar-wallets-kit/modules/wallet-connect");
      const origin = window.location.origin;
      const wc = new Module({
        projectId,
        // The kit adds projectId and metadata itself; its type asks for every option.
        signClientOptions: { relayUrl: RELAY_URL } as never,
        metadata: { name: "Proofwork", description: "Human-verified bounties settled on Stellar", url: origin, icons: [`${origin}/icon.svg`] },
        allowedChains: [publicEnv.isMainnet ? WalletConnectTargetChain.PUBLIC : WalletConnectTargetChain.TESTNET],
        // The kit gives AppKit an Ethereum network, so its list held every wallet it knows,
        // MetaMask and Trust among them, which cannot sign for Stellar. Only Stellar wallets.
        appKitOptions: { includeWalletIds: [...walletConnectWallets()], featuredWalletIds: [...walletConnectWallets()] } as never,
      });
      sayWhenUnreachable(wc);
      if (onPhone()) guardWalletConnect(wc);
      bridge = wc;
      modules = onPhone() ? await phoneList(wc, modules) : [...modules, wc];
    }
    StellarWalletsKit.init({
      modules,
      network: publicEnv.isMainnet ? Networks.PUBLIC : Networks.TESTNET,
      theme: THEME,
      authModal: { showInstallLabel: true, hideUnsupportedWallets: false },
    });
    // The kit restores its selected wallet from localStorage. A browser that signed in
    // before the rename still holds "freighter", which matches no module, and every
    // signature then failed with "Please set the wallet first". A stored id that matches
    // one of the modules (a phone that connected over WalletConnect) is kept.
    try {
      void StellarWalletsKit.selectedModule;
    } catch {
      StellarWalletsKit.setWallet(modules.some((m) => m.productId === VARIAL_ID) ? VARIAL_ID : modules[0]!.productId);
    }
    return StellarWalletsKit;
  })().catch((e: unknown) => {
    // A failed load (a chunk that did not arrive) is retried on the next action.
    loaded = null;
    throw e;
  });
  return loaded;
}

/**
 * WalletConnect retries an unreachable relay without end, and the kit shows nothing while
 * it does. Its `connect()` answers as soon as the relay has taken the pairing, before the
 * visitor picks a wallet, so a bound on it never cuts someone who is still approving.
 */
function sayWhenUnreachable(wc: WalletConnectModule): void {
  const getAddress = wc.getAddress.bind(wc);
  const bounded = new WeakSet<object>();
  wc.getAddress = async () => {
    const client = wc.signClient;
    if (client && !bounded.has(client)) {
      bounded.add(client);
      const connect = client.connect.bind(client);
      client.connect = (params) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("WalletConnect could not be reached from this network. Try again, or switch to mobile data or another Wi-Fi.")),
            RELAY_WAIT_MS,
          );
        });
        return Promise.race([connect(params), late]).finally(() => clearTimeout(timer));
      };
    }
    return getAddress();
  };
}

/**
 * WalletConnect starts its client in the background and reports itself unavailable until
 * that is done. The kit's wallet list is drawn once, when it opens: opened too early it
 * showed WalletConnect as "Install", a link to walletconnect.com, and on a phone, where
 * the extension does not exist, that left no way to connect. So the list waits for it,
 * for a bounded time: a phone that cannot reach the relay still gets the list.
 */
async function bridgeReady(): Promise<void> {
  const wc = bridge;
  if (!wc) return;
  const until = Date.now() + BRIDGE_WAIT_MS;
  while (Date.now() < until) {
    if (await wc.isAvailable().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function connectWallet(): Promise<string> {
  const StellarWalletsKit = await kit();
  await bridgeReady();
  try {
    const { address } = await StellarWalletsKit.authModal();
    return address;
  } catch (e) {
    // The kit rejects with a plain `{ code: -1 }` object when the modal is closed, but gives
    // the same code to every failure that has none of its own: only the message tells them apart.
    if (CANCELLED.has(walletMessage(e))) throw new WalletCancelled();
    throw e instanceof Error ? e : new Error(walletMessage(e));
  }
}

export async function disconnectWallet(): Promise<void> {
  await (await kit()).disconnect();
}

export async function signMessage(address: string, message: string): Promise<string> {
  const { signedMessage } = await (await kit()).signMessage(message, {
    address,
    networkPassphrase: publicEnv.networkPassphrase,
  });
  return signedMessage;
}

export async function signTransaction(address: string, unsignedXdr: string): Promise<string> {
  const { signedTxXdr } = await (await kit()).signTransaction(unsignedXdr, {
    address,
    networkPassphrase: publicEnv.networkPassphrase,
  });
  return signedTxXdr;
}

export async function signAuthEntry(address: string, authEntry: string): Promise<string> {
  const { signedAuthEntry } = await (await kit()).signAuthEntry(authEntry, {
    address,
    networkPassphrase: publicEnv.networkPassphrase,
  });
  return signedAuthEntry;
}

export interface LoginResult {
  pubkey: string;
  roles: string[];
  /** The wallet has never been asked for a profile: the caller sends it to the prompt. */
  needsProfile: boolean;
}

/** Full login: connect → challenge → sign → verify. Returns the session identity. */
export async function login(): Promise<LoginResult> {
  const pubkey = await connectWallet();
  const challenge = await post<{ nonce: string; message: string }>("/api/auth/challenge", { pubkey });
  const signature = await signMessage(pubkey, challenge.message);
  return post<LoginResult>("/api/auth/verify", { pubkey, nonce: challenge.nonce, signature });
}

export async function logout(): Promise<void> {
  await post("/api/auth/logout", {});
  await disconnectWallet().catch(() => undefined);
}

function walletMessage(e: unknown): string {
  if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string") return e.message;
  return "wallet error";
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetchOrSay(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    credentials: "same-origin",
  });
  // An error page from a proxy or the platform is not JSON: report the status instead of a parse error.
  const json = (await res.json().catch(() => null)) as (T & { message?: string }) | null;
  if (!res.ok || json === null) throw new Error(json?.message ?? `request failed (${res.status})`);
  return json;
}
