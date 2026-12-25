import { beforeEach, describe, expect, it, vi } from "vitest";
import { walletConnectProjectId } from "@/config/public-env";
import { isSignatureRejection } from "@/wallet/errors";
import { emptyPage } from "./fake-wallets";

const kit = vi.hoisted(() => ({
  /** Times the kit module itself was evaluated. */
  loads: 0,
  /** The wallet id the kit restored from the browser or was given. */
  selected: undefined as string | undefined,
  init: vi.fn(),
  setWallet: vi.fn((id: string) => {
    kit.selected = id;
  }),
  signTransaction: vi.fn(async () => ({ signedTxXdr: "SIGNED" })),
  signMessage: vi.fn(async () => ({ signedMessage: "MESSAGE SIGNATURE" })),
  /** As the kit's module: refuses until its client is up, then asks the first session on its list that fits the address. */
  overWalletConnect: async (method: string, payload: string, address: string): Promise<string> => {
    if (!kit.bridgeUp) throw { code: -1, message: "WalletConnect modules has not been started yet." };
    const path = kit.paths.value.find((p) => p.publicKey === address);
    if (!path) throw { code: -1, message: "No WalletConnect session found or it expired for the selected address." };
    const session = kit.sessions.find((s) => s.topic === path.topic);
    if (!session) throw new Error(`No matching key. session topic doesn't exist: ${path.topic}`);
    if (!session.namespaces.stellar.methods.includes(method)) throw new Error(`Missing or invalid. request() method: ${method}`);
    kit.requests.push({ topic: path.topic, method, payload });
    return `SIGNED OVER ${path.topic}`;
  },
  requests: [] as { topic: string; method: string; payload: string }[],
  /** The kit's stored list of WalletConnect sessions, and the sessions its client holds. */
  paths: { value: [] as { publicKey: string; topic: string }[] },
  sessions: [] as { topic: string; expiry: number; peer: { metadata: { name: string } }; namespaces: { stellar: { methods: string[] } } }[],
  /** What the wallet that is paired next grants. */
  grants: { name: "Varial", methods: ["stellar_signXDR", "stellar_signMessage"] },
  disconnect: vi.fn(async () => undefined),
  refresh: vi.fn(async () => []),
  /** How long LOBSTR's extension, and every other one's library, takes to answer whether it is there. */
  lobstrAfterMs: 0,
  noAfterMs: 0,
  lostWindow: false,
  /** Params each WalletConnectModule was built with. */
  wcParams: [] as unknown[],
  projectId: null as string | null,
  /** Overrides publicEnv.isMainnet when set. */
  mainnet: undefined as boolean | undefined,
  /** What WalletConnect's isAvailable answers: false until its client has started. */
  bridgeUp: true,
  /** Browser extensions that are installed. */
  extensions: [] as string[],
  authModal: vi.fn(async () => ({ address: "G_A" })),
  /** WalletConnect's own connect(): resolves once the relay has answered. */
  wcConnect: vi.fn(async (): Promise<{ uri: string }> => ({ uri: "wc:1" })),
}));

/** What every extension's module has. With `kit.lostWindow` its window gives no answer. */
const { Extension } = vi.hoisted(() => {
  const answer = async () => (kit.lostWindow ? new Promise<never>(() => undefined) : undefined);
  return {
    Extension: class {
      getAddress = vi.fn();
      signTransaction: (xdr: string) => Promise<unknown> = answer;
      signMessage = answer;
      signAuthEntry = answer;
    },
  };
});

const installed = async (id: string): Promise<boolean> => {
  const there = kit.extensions.includes(id);
  const ms = there ? (id === "lobstr" ? kit.lobstrAfterMs : 0) : kit.noAfterMs;
  if (ms > 0) await new Promise((r) => setTimeout(r, ms));
  return there;
};

vi.mock("@creit.tech/stellar-wallets-kit/state", () => ({
  allowedWallets: { value: [] },
  wcSessionPaths: kit.paths,
  selectedModuleId: {
    get value() {
      return kit.selected;
    },
  },
}));
interface Signer {
  productId: string;
  signTransaction(xdr: string, opts: { address: string }): Promise<unknown>;
  signMessage(message: string, opts: { address: string }): Promise<unknown>;
}
const chosen = (): Signer => {
  const { modules } = kit.init.mock.calls.at(-1)?.[0] as { modules: Signer[] };
  const m = modules.find((x) => x.productId === kit.selected);
  if (!m) throw { code: -3, message: "Please set the wallet first" };
  return m;
};
/** What the page showed beside a signature. */
const shown = vi.hoisted(() => [] as { title: string; text: string }[]);
vi.mock("@/wallet/ask", () => ({
  ask: (a: { title: string; text: string }) => {
    shown.push(a);
    return { answer: new Promise(() => {}), close: () => undefined };
  },
}));

vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => {
  kit.loads += 1;
  return {
    StellarWalletsKit: {
      init: kit.init,
      setWallet: kit.setWallet,
      // Over WalletConnect and in Hana the module answers, wrapped by the app's guards; elsewhere the test's own answer does.
      signTransaction: async (xdr: string, opts: { address: string }) => {
        const answer = await kit.signTransaction();
        const m = chosen();
        return m.productId === "wallet_connect" || m.productId === "hana" ? m.signTransaction(xdr, opts) : answer;
      },
      signMessage: async (message: string, opts: { address: string }) => {
        const answer = await kit.signMessage();
        const m = chosen();
        return m.productId === "wallet_connect" ? m.signMessage(message, opts) : answer;
      },
      signAuthEntry: async () => ({ signedAuthEntry: "ENTRY" }),
      authModal: kit.authModal,
      disconnect: kit.disconnect,
      refreshSupportedWallets: kit.refresh,
      get selectedModule() {
        return chosen();
      },
    },
  };
});
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({ VarialModule: class extends Extension { productId = "varial"; productName = "Varial"; isAvailable = () => installed("varial"); }, VARIAL_ID: "varial" }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: class extends Extension { productId = "xbull"; productName = "xBull"; } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/lobstr", () => ({ LobstrModule: class extends Extension { productId = "lobstr"; productName = "LOBSTR"; isAvailable = () => installed("lobstr"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", () => ({ HanaModule: class extends Extension { productId = "hana"; productName = "Hana Wallet"; isAvailable = () => installed("hana"); override signTransaction = async (xdr: string) => (kit.lostWindow ? new Promise<never>(() => undefined) : { signedTxXdr: `${xdr} SIGNED BY HANA` }); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hotwallet", () => ({ HotWalletModule: class { productId = "hot-wallet"; getAddress = vi.fn(); signTransaction = vi.fn(); signMessage = vi.fn(); signAuthEntry = vi.fn(); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/wallet-connect", () => ({
  WalletConnectModule: class {
    productId = "wallet_connect";
    productName = "WalletConnect";
    constructor(params: unknown) {
      kit.wcParams.push(params);
    }
    signClient = {
      connect: kit.wcConnect,
      disconnect: vi.fn(async ({ topic }: { topic: string }) => {
        if (!kit.sessions.some((s) => s.topic === topic)) throw new Error("No matching key.");
        kit.sessions = kit.sessions.filter((s) => s.topic !== topic);
      }),
      session: {
        get values() {
          return kit.sessions;
        },
      },
    };
    signTransaction = async (xdr: string, opts: { address: string }) => ({ signedTxXdr: await kit.overWalletConnect("stellar_signXDR", xdr, opts.address) });
    signMessage = async (message: string, opts: { address: string }) => ({ signedMessage: await kit.overWalletConnect("stellar_signMessage", message, opts.address) });
    signAuthEntry = vi.fn();
    async isAvailable() {
      return kit.bridgeUp;
    }
    async getAddress() {
      await this.signClient.connect();
      const topic = `new${kit.wcConnect.mock.calls.length}`;
      kit.sessions.push(session(topic, kit.grants));
      kit.paths.value = [...kit.paths.value, { publicKey: "G_WC", topic }];
      return { address: "G_WC" };
    }
    /** As the kit's: ends the session, and with the last one drops the chosen wallet too. */
    async closeSession() {
      kit.selected = undefined;
    }
  },
  WalletConnectTargetChain: { PUBLIC: "stellar:pubnet", TESTNET: "stellar:testnet" },
}));
const session = (topic: string, { name, methods }: { name: string; methods: string[] } = kit.grants, expiry = Date.now() / 1000 + 604_800) => ({
  topic,
  expiry,
  peer: { metadata: { name } },
  namespaces: { stellar: { methods } },
});

vi.mock("@/config/public-env", async (orig) => {
  const real = await orig<typeof import("@/config/public-env")>();
  return {
    ...real,
    publicEnv: new Proxy(real.publicEnv, {
      get: (t, k) =>
        k === "walletConnectProjectId" ? kit.projectId : k === "isMainnet" && kit.mainnet !== undefined ? kit.mainnet : t[k as keyof typeof t],
    }),
  };
});

// Not a stub: several tests take their stubs away halfway.
Object.assign(globalThis, { document: emptyPage });

beforeEach(() => {
  // A fresh `@/wallet/kit` per test, so its cached load starts empty.
  vi.resetModules();
  kit.loads = 0;
  kit.selected = "varial";
  kit.requests = [];
  shown.length = 0;
  kit.paths.value = [];
  kit.sessions = [];
  kit.grants = { name: "Varial", methods: ["stellar_signXDR", "stellar_signMessage"] };
  kit.lobstrAfterMs = 0;
  kit.noAfterMs = 0;
  kit.lostWindow = false;
  kit.refresh.mockClear();
  kit.disconnect.mockClear();
  kit.signMessage.mockClear();
  kit.wcConnect.mockClear();
  kit.projectId = null;
  kit.mainnet = undefined;
  kit.wcParams = [];
  kit.bridgeUp = true;
  kit.extensions = [];
  kit.authModal.mockClear();
  kit.init.mockReset();
  kit.setWallet.mockClear();
  kit.signTransaction.mockClear();
});

const modulesOf = () => (kit.init.mock.calls[0]?.[0] as { modules: { productId?: string; productName?: string }[] }).modules;

describe("the wallet kit loader", () => {
  it("loads and initialises nothing on import", async () => {
    await import("@/wallet/kit");
    expect(kit.loads).toBe(0);
    expect(kit.init).not.toHaveBeenCalled();
  });

  it("two concurrent wallet actions initialise the kit once", async () => {
    const { signTransaction } = await import("@/wallet/kit");
    expect(await Promise.all([signTransaction("G_A", "X1"), signTransaction("G_A", "X2")])).toEqual(["SIGNED", "SIGNED"]);
    expect(kit.init).toHaveBeenCalledTimes(1);
    expect(kit.signTransaction).toHaveBeenCalledTimes(2);
    await signTransaction("G_A", "X3");
    expect(kit.init).toHaveBeenCalledTimes(1);
  });

  it("takes a stored \"freighter\" for Varial, its name since", async () => {
    kit.selected = "freighter";
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(kit.setWallet).toHaveBeenCalledWith("varial");
  });

  it("keeps a stored wallet that matches a module, and asks it at once", async () => {
    kit.selected = "xbull";
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(kit.setWallet).not.toHaveBeenCalled();
  });

  it("does not hand a signature to a wallet nobody chose: it says that the connection is gone", async () => {
    const { signTransaction, signMessage, signAuthEntry } = await import("@/wallet/kit");
    // The first has no wallet stored; the second was signed in with one this build no longer offers.
    for (const stored of [undefined, "albedo"]) {
      kit.selected = stored;
      for (const sign of [signTransaction, signMessage, signAuthEntry]) {
        const e = await sign("G_A", "X").catch((x: unknown) => x);
        expect(e).toMatchObject({ message: "Your wallet is no longer connected to this page. Open the wallet menu, disconnect, and connect again." });
        expect(isSignatureRejection(e)).toBe(false);
      }
    }
    expect(kit.setWallet).not.toHaveBeenCalled();
    expect(kit.signTransaction).not.toHaveBeenCalled();
  });

  it("offers only the extensions without a WalletConnect project ID, Varial first", async () => {
    kit.mainnet = false;
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(modulesOf().map((m) => m.productId)).toEqual(["varial", "xbull", "hana"]);
    expect(kit.wcParams).toEqual([]);
  });

  it("adds LOBSTR and HOT Wallet on mainnet only, since they sign for mainnet whatever they are asked", async () => {
    kit.mainnet = true;
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(modulesOf().map((m) => m.productId)).toEqual(["varial", "xbull", "lobstr", "hana", "hot-wallet"]);
  });

  it("adds WalletConnect for the Varial mobile app when a project ID is set, on the build's network", async () => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
    try {
      const { signTransaction } = await import("@/wallet/kit");
      await signTransaction("G_A", "X1");
    } finally {
      vi.unstubAllGlobals();
    }
    expect(modulesOf().map((m) => m.productId).at(-1)).toBe("wallet_connect");
    expect(kit.wcParams).toEqual([
      expect.objectContaining({
        projectId: "0123456789abcdef0123456789abcdef",
        metadata: expect.objectContaining({ name: "Proofwork", url: "https://proofwork.online", icons: ["https://proofwork.online/icon.svg"] }),
        allowedChains: [expect.stringMatching(/^stellar:(pubnet|testnet)$/)],
      }),
    ]);
  });

  it("lists only Stellar wallets on the phone, for the build's network", async () => {
    const { WALLETCONNECT_WALLETS } = await import("@/wallet/kit");
    for (const mainnet of [true, false]) {
      vi.resetModules();
      kit.init.mockReset();
      kit.wcParams = [];
      kit.mainnet = mainnet;
      kit.projectId = "0123456789abcdef0123456789abcdef";
      vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
      try {
        const { signTransaction } = await import("@/wallet/kit");
        await signTransaction("G_A", "X1");
      } finally {
        vi.unstubAllGlobals();
      }
      const ids = [...WALLETCONNECT_WALLETS[mainnet ? "mainnet" : "testnet"]];
      expect(kit.wcParams).toEqual([
        expect.objectContaining({
          appKitOptions: {
            includeWalletIds: ids,
            featuredWalletIds: ids,
            // The list's search asks for wallets of this network; the kit's default is Ethereum's, where no Stellar wallet is found.
            networks: [expect.objectContaining({ chainNamespace: "stellar", caipNetworkId: mainnet ? "stellar:pubnet" : "stellar:testnet" })],
            // Reown otherwise gets the page's address with every step in its list.
            features: { analytics: false },
          },
        }),
      ]);
    }
    // Varial leads both lists; every ID is a WalletConnect explorer ID.
    for (const ids of Object.values(WALLETCONNECT_WALLETS)) {
      expect(ids[0]).toBe("997a355c8f682468706a76cff1b004a7115f505fb962dac54b6e9b442dd1c380");
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("a load that failed is tried again on the next action", async () => {
    kit.init.mockImplementationOnce(() => {
      throw new Error("chunk failed");
    });
    const { signTransaction } = await import("@/wallet/kit");
    await expect(signTransaction("G_A", "X1")).rejects.toThrow("chunk failed");
    expect(kit.signTransaction).not.toHaveBeenCalled();
    expect(await signTransaction("G_A", "X2")).toBe("SIGNED");
    expect(kit.init).toHaveBeenCalledTimes(2);
  });
});

describe("the wallet list", () => {
  const withBridge = async <T>(run: (m: typeof import("@/wallet/kit")) => Promise<T>): Promise<T> => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
    vi.useFakeTimers();
    try {
      return await run(await import("@/wallet/kit"));
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  };

  it("opens at once without WalletConnect", async () => {
    const { connectWallet } = await import("@/wallet/kit");
    expect(await connectWallet()).toBe("G_A");
    expect(kit.authModal).toHaveBeenCalledTimes(1);
  });

  it("is a cancellation when the visitor closes it", async () => {
    const { connectWallet, WalletCancelled } = await import("@/wallet/kit");
    kit.authModal.mockRejectedValueOnce({ code: -1, message: "The user closed the modal." });
    await expect(connectWallet()).rejects.toBeInstanceOf(WalletCancelled);
    kit.authModal.mockRejectedValueOnce({ code: -1, message: "wallet connection cancelled" });
    await expect(connectWallet()).rejects.toBeInstanceOf(WalletCancelled);
  });

  it("shows a wallet's failure, which the kit gives the same code as closing the list", async () => {
    const { connectWallet, WalletCancelled } = await import("@/wallet/kit");
    kit.authModal.mockRejectedValueOnce({ code: -1, message: "WalletConnect could not be reached from this network." });
    const e = await connectWallet().catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(WalletCancelled);
    expect(e).toMatchObject({ message: "WalletConnect could not be reached from this network." });
  });

  it("waits for WalletConnect to start, so a phone is not shown it as \"Install\"", async () => {
    kit.bridgeUp = false;
    await withBridge(async ({ connectWallet }) => {
      const connecting = connectWallet();
      await vi.advanceTimersByTimeAsync(1000);
      expect(kit.authModal).not.toHaveBeenCalled();
      kit.bridgeUp = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(await connecting).toBe("G_A");
      expect(kit.authModal).toHaveBeenCalledTimes(1);
    });
  });

  it("opens anyway when WalletConnect never starts", async () => {
    kit.bridgeUp = false;
    await withBridge(async ({ connectWallet, BRIDGE_WAIT_MS }) => {
      const connecting = connectWallet();
      await vi.advanceTimersByTimeAsync(BRIDGE_WAIT_MS - 500);
      expect(kit.authModal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await connecting).toBe("G_A");
    });
  });
});

describe("WalletConnect on a network that blocks its .org domains", () => {
  type Bridge = { getAddress(): Promise<{ address: string }> };
  const withWc = async <T>(run: (wc: Bridge, m: typeof import("@/wallet/kit")) => Promise<T>): Promise<T> => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
    vi.useFakeTimers();
    try {
      const m = await import("@/wallet/kit");
      await m.signTransaction("G_A", "X1");
      return await run(modulesOf().at(-1) as unknown as Bridge, m);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      kit.wcConnect.mockReset().mockResolvedValue({ uri: "wc:1" });
    }
  };

  it("uses the relay's .com name, which networks that cut .org let through", async () => {
    await withWc(async () => {
      expect(kit.wcParams).toEqual([expect.objectContaining({ signClientOptions: { relayUrl: "wss://relay.walletconnect.com" } })]);
    });
  });

  describe("the changes to Reown's packages (patches/@reown__*) reach the copy the app loads", () => {
    /** Kit -> appkit -> its package, each beside the last in pnpm's store. */
    async function shipped(file: string): Promise<string> {
      const { readFileSync, realpathSync } = await import("node:fs");
      const appkit = realpathSync(`${realpathSync("node_modules/@creit.tech/stellar-wallets-kit")}/../../@reown/appkit`);
      return readFileSync(`${appkit}/../${file}`, "utf8");
    }

    // What the third one does is run in walletconnect-dialog.test.ts.
    it.each([
      ["reads the phone's wallet list from the .com name too", "appkit-common/dist/esm/src/utils/ConstantsUtil.js", "W3M_API_URL: 'https://api.web3modal.com'"],
      ["redraws the phone's list when its wallets arrive after it opened", "appkit-scaffold-ui/dist/esm/src/partials/w3m-all-wallets-list/index.js", "subscribeKey('featured'"],
      ["opens a desktop app again with the same link", "appkit-scaffold-ui/dist/esm/src/views/w3m-connecting-wc-view/index.js", "<w3m-connecting-wc-desktop>"],
    ])("%s, and the file says who changed it, as Reown's licence asks", async (_does, file, holds) => {
      const source = await shipped(file);
      expect(source).toContain(holds);
      expect(source).toMatch(/^\/\/ Changed by Proofwork: /);
    });
  });

  it("says so when the relay never answers, instead of leaving the button waiting", async () => {
    await withWc(async (wc, { RELAY_WAIT_MS }) => {
      kit.wcConnect.mockReturnValue(new Promise(() => {}));
      const refused = expect(wc.getAddress()).rejects.toThrow(/could not be reached.*mobile data/);
      await vi.advanceTimersByTimeAsync(RELAY_WAIT_MS + 1);
      await refused;
    });
  });

  it("leaves a working connection alone, on every try", async () => {
    await withWc(async (wc) => {
      expect(await wc.getAddress()).toEqual({ address: "G_WC" });
      expect(await wc.getAddress()).toEqual({ address: "G_WC" });
      expect(kit.wcConnect).toHaveBeenCalledTimes(2);
    });
  });
});

describe("the wallet list on a phone", () => {
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
  const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36";
  const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";
  const listOn = async (userAgent: string, maxTouchPoints = 0, browser: object = {}) => {
    kit.mainnet = true;
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" }, ...browser });
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
    try {
      const { connectWallet } = await import("@/wallet/kit");
      await connectWallet();
    } finally {
      vi.unstubAllGlobals();
    }
    return modulesOf().map((m) => m.productId);
  };

  it.each([
    ["an iPhone", IPHONE, 5],
    ["an Android phone", ANDROID, 5],
    ["an iPad, which calls itself a Mac", MAC, 5],
  ])("on %s leads with WalletConnect and leaves out extensions it cannot install", async (_, ua, touch) => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    expect(await listOn(ua, touch)).toEqual(["wallet_connect", "xbull", "hot-wallet"]);
    expect(modulesOf()[0]?.productName).toBe("WalletConnect: Varial, LOBSTR…");
  });

  it("keeps an extension the phone's browser does have", async () => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    kit.extensions = ["varial"];
    expect(await listOn(ANDROID, 5)).toEqual(["wallet_connect", "varial", "xbull", "hot-wallet"]);
  });

  it("does not hold the list back for extensions that are not there", async () => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    // Varial's and LOBSTR's libraries take two seconds to say no.
    kit.noAfterMs = 2_000;
    vi.useFakeTimers();
    try {
      const list = listOn(ANDROID, 5);
      await vi.advanceTimersByTimeAsync(400);
      expect(kit.init).toHaveBeenCalledTimes(1);
      expect(await list).toEqual(["wallet_connect", "xbull", "hot-wallet"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names xBull's row after what it opens, except inside xBull's own app", async () => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    const nameIn = async (browser: object, ua = IPHONE) => {
      vi.resetModules();
      kit.init.mockReset();
      await listOn(ua, ua === IPHONE ? 5 : 0, browser);
      return modulesOf().find((m) => m.productId === "xbull")?.productName;
    };
    expect(await nameIn({})).toBe("xBull (web wallet)");
    expect(await nameIn({ xBullSDK: {} })).toBe("xBull");
    expect(await nameIn({ webkit: { messageHandlers: { cordova_iab: {} } } })).toBe("xBull");
    expect(await nameIn({}, MAC)).toBe("xBull");
  });

  it("keeps the whole list on a computer, and on a phone without WalletConnect", async () => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    expect(await listOn(MAC)).toEqual(["varial", "xbull", "lobstr", "hana", "hot-wallet", "wallet_connect"]);
    vi.resetModules();
    kit.init.mockReset();
    kit.projectId = null;
    expect(await listOn(IPHONE, 5)).toEqual(["varial", "xbull", "lobstr", "hana", "hot-wallet"]);
  });
});

describe("signing over WalletConnect", () => {
  const PROJECT = "0123456789abcdef0123456789abcdef";
  const GONE = "Your wallet is no longer connected to this page. Open the wallet menu, disconnect, and connect again.";
  const HOUR_AGO = Date.now() / 1000 - 3_600;
  /** The page's wallet layer, freshly loaded, with a wallet connected over WalletConnect. */
  const onPage = async <T>(run: (m: typeof import("@/wallet/kit")) => Promise<T>): Promise<T> => {
    kit.projectId = PROJECT;
    kit.selected = "wallet_connect";
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
    vi.useFakeTimers();
    try {
      return await run(await import("@/wallet/kit"));
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  };
  /** The visitor picks WalletConnect in the list and approves in the wallet. */
  const approving = () => kit.authModal.mockImplementationOnce(async () => (modulesOf().find((m) => m.productId === "wallet_connect") as unknown as { getAddress(): Promise<{ address: string }> }).getAddress());

  it("asks the session that was just approved, not the first one this browser ever had", async () => {
    // Day 8: the client has dropped the expired session, the kit's list has not. A second, older one is still open.
    kit.paths.value = [{ publicKey: "G_WC", topic: "expired" }, { publicKey: "G_WC", topic: "older" }];
    kit.sessions = [session("older")];
    await onPage(async ({ connectWallet, signMessage }) => {
      approving();
      expect(await connectWallet()).toBe("G_WC");
      expect(await signMessage("G_WC", "M")).toBe("SIGNED OVER new1");
    });
    expect(kit.paths.value).toEqual([{ publicKey: "G_WC", topic: "new1" }]);
    // Another tab may still sign over it, so it is not ended.
    expect(kit.sessions.map((s) => s.topic)).toEqual(["older", "new1"]);
  });

  it("signs over the newest open session after a reload too, for a browser that already holds several", async () => {
    kit.paths.value = ["gone", "older", "newest", "expired"].map((topic) => ({ publicKey: "G_WC", topic }));
    kit.sessions = [session("older"), session("newest"), session("expired", undefined, HOUR_AGO)];
    await onPage(async ({ signTransaction }) => {
      expect(await signTransaction("G_WC", "TX")).toBe("SIGNED OVER newest");
    });
  });

  it("waits for WalletConnect to start before the first signature of a page", async () => {
    kit.paths.value = [{ publicKey: "G_WC", topic: "t" }];
    kit.sessions = [session("t")];
    kit.bridgeUp = false;
    await onPage(async ({ signTransaction }) => {
      const signing = signTransaction("G_WC", "TX");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(kit.signTransaction).not.toHaveBeenCalled();
      kit.bridgeUp = true;
      await vi.advanceTimersByTimeAsync(200);
      expect(await signing).toBe("SIGNED OVER t");
    });
  });

  it("says that WalletConnect could not be reached when it never starts", async () => {
    kit.paths.value = [{ publicKey: "G_WC", topic: "t" }];
    kit.bridgeUp = false;
    await onPage(async ({ signTransaction, BRIDGE_WAIT_MS }) => {
      const refused = expect(signTransaction("G_WC", "TX")).rejects.toThrow(/^WalletConnect could not be reached/);
      await vi.advanceTimersByTimeAsync(BRIDGE_WAIT_MS + 200);
      await refused;
    });
    // Nothing is known about the session yet, so it is not forgotten.
    expect(kit.paths.value).toEqual([{ publicKey: "G_WC", topic: "t" }]);
  });

  it("says that the wallet is no longer connected once its session has ended, was lost, or is another account's", async () => {
    await onPage(async ({ signTransaction, signMessage }) => {
      for (const [paths, sessions] of [
        [[{ publicKey: "G_WC", topic: "t" }], []],
        [[{ publicKey: "G_WC", topic: "t" }], [session("t", undefined, HOUR_AGO)]],
        [[], [session("t")]],
        [[{ publicKey: "G_OTHER", topic: "t" }], [session("t")]],
      ] as const) {
        kit.paths.value = [...paths];
        kit.sessions = [...sessions];
        await expect(signTransaction("G_WC", "TX")).rejects.toThrow(GONE);
        await expect(signMessage("G_WC", "M")).rejects.toThrow(GONE);
      }
    });
  });

  it("a wallet that ends its session does not disconnect the one the visitor uses now", async () => {
    kit.paths.value = [{ publicKey: "G_WC", topic: "t" }];
    kit.sessions = [session("t")];
    await onPage(async ({ signTransaction }) => {
      kit.selected = "varial";
      expect(await signTransaction("G_A", "TX")).toBe("SIGNED");
      const wc = modulesOf().find((m) => m.productId === "wallet_connect") as unknown as { closeSession(topic: string): Promise<void> };
      // As the client's session_delete does, after it dropped the session itself.
      kit.sessions = [];
      await wc.closeSession("t");
      expect(kit.paths.value).toEqual([]);
      expect(await signTransaction("G_A", "TX")).toBe("SIGNED");
    });
  });

  it("waits for WalletConnect on disconnect, so the pairing ends in the wallet as well", async () => {
    kit.bridgeUp = false;
    await onPage(async ({ disconnectWallet }) => {
      const leaving = disconnectWallet();
      await vi.advanceTimersByTimeAsync(500);
      expect(kit.disconnect).not.toHaveBeenCalled();
      kit.bridgeUp = true;
      await vi.advanceTimersByTimeAsync(200);
      await leaving;
      expect(kit.disconnect).toHaveBeenCalledTimes(1);
    });
  });
});

describe("signing in", () => {
  const CHALLENGE = { nonce: "N", message: "MESSAGE", transaction: "CHALLENGE-TX" };
  /** Runs a whole sign-in with the wallet `selected`, and returns what was sent as proof. */
  const signInWith = async (selected: string, during?: () => Promise<void>): Promise<unknown> => {
    const sent: { path: string; body: unknown }[] = [];
    kit.projectId = "0123456789abcdef0123456789abcdef";
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
    vi.stubGlobal("fetch", async (path: string, init: { body: string }) => {
      sent.push({ path, body: JSON.parse(init.body) });
      return Response.json(path.endsWith("challenge") ? CHALLENGE : { pubkey: "G", roles: [], needsProfile: false });
    });
    kit.authModal.mockImplementationOnce(async () => {
      kit.selected = selected;
      return selected === "wallet_connect" ? (modulesOf().find((m) => m.productId === selected) as unknown as { getAddress(): Promise<{ address: string }> }).getAddress() : { address: "G_A" };
    });
    try {
      const { login } = await import("@/wallet/kit");
      const done = login();
      await during?.();
      await done;
    } finally {
      vi.unstubAllGlobals();
    }
    expect(sent.map((s) => s.path)).toEqual(["/api/auth/challenge", "/api/auth/verify"]);
    return sent[1]!.body;
  };

  it("is a signed message for an extension, and over WalletConnect when the wallet grants one", async () => {
    expect(await signInWith("varial")).toEqual({ pubkey: "G_A", nonce: "N", signature: "MESSAGE SIGNATURE" });
    vi.resetModules();
    expect(await signInWith("wallet_connect")).toEqual({ pubkey: "G_WC", nonce: "N", signature: "SIGNED OVER new1" });
    expect(kit.requests).toEqual([{ topic: "new1", method: "stellar_signMessage", payload: "MESSAGE" }]);
    expect(shown).toEqual([]);
  });

  it("is a signed transaction for a phone wallet that signs nothing else, as LOBSTR's app does", async () => {
    kit.grants = { name: "LOBSTR", methods: ["stellar_signXDR", "stellar_signAndSubmitXDR"] };
    expect(await signInWith("wallet_connect")).toEqual({ pubkey: "G_WC", nonce: "N", transaction: "SIGNED OVER new1" });
    expect(kit.requests).toEqual([{ topic: "new1", method: "stellar_signXDR", payload: "CHALLENGE-TX" }]);
  });

  it("is a signed transaction in Hana, whose message signatures do not verify, and says that it moves nothing", async () => {
    expect(await signInWith("hana")).toEqual({ pubkey: "G_A", nonce: "N", transaction: "CHALLENGE-TX SIGNED BY HANA" });
    expect(shown).toEqual([{ title: "Approve in Hana Wallet", text: "This transaction only proves that the wallet is yours. Nothing is sent or paid." }]);
    // Any other transaction is what it says it is.
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "RELEASE");
    expect(shown).toHaveLength(1);
  });

  it("names the wallet that can sign neither, asks it for nothing and ends the connection", async () => {
    kit.grants = { name: "Payments only", methods: ["stellar_signAndSubmitXDR"] };
    const e = await signInWith("wallet_connect").catch((x: unknown) => x);
    expect(e).toMatchObject({ message: "Payments only connected, but it cannot sign you in here. Connect with another wallet." });
    expect(isSignatureRejection(e)).toBe(false);
    expect(kit.requests).toEqual([]);
    expect(kit.sessions).toEqual([]);
    expect(kit.paths.value).toEqual([]);
  });
});

describe("a wallet that asks in a window of its own", () => {
  it("is not waited for without a word, in any of them", async () => {
    kit.mainnet = true;
    kit.lostWindow = true;
    vi.useFakeTimers();
    vi.stubGlobal("window", { open: () => ({ closed: false }), location: { origin: "https://proofwork.online" } });
    try {
      const { signTransaction } = await import("@/wallet/kit");
      await signTransaction("G_A", "X1");
      const own = modulesOf().filter((m) => m.productId !== "hot-wallet") as unknown as { signTransaction(xdr: string): Promise<unknown> }[];
      for (const m of own) void m.signTransaction("X2");
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
    expect(shown.map((s) => s.title)).toEqual(["Waiting for Varial", "Waiting for xBull", "Waiting for LOBSTR", "Waiting for Hana Wallet"]);
  });
});

describe("LOBSTR's extension", () => {
  const load = async () => {
    kit.mainnet = true;
    vi.useFakeTimers();
    try {
      const { signTransaction } = await import("@/wallet/kit");
      await signTransaction("G_A", "X1");
      await vi.advanceTimersByTimeAsync(3_000);
    } finally {
      vi.useRealTimers();
    }
  };

  it("that answers after the list gave up on it is put right in the open list", async () => {
    kit.extensions = ["lobstr"];
    kit.lobstrAfterMs = 1_500;
    await load();
    expect(kit.refresh).toHaveBeenCalledTimes(1);
  });

  it("that answers in time, or is not there, changes nothing", async () => {
    kit.extensions = ["lobstr"];
    kit.lobstrAfterMs = 20;
    await load();
    vi.resetModules();
    kit.init.mockReset();
    kit.extensions = [];
    kit.noAfterMs = 2_000;
    await load();
    expect(kit.refresh).not.toHaveBeenCalled();
  });
});

describe("the WalletConnect project ID", () => {
  it("is taken only when it is 32 hex characters", () => {
    expect(walletConnectProjectId("0123456789abcdef0123456789ABCDEF")).toBe("0123456789abcdef0123456789ABCDEF");
    expect(walletConnectProjectId(" 0123456789abcdef0123456789abcdef \n")).toBe("0123456789abcdef0123456789abcdef");
    for (const bad of [undefined, "", "YOUR_PROJECT_ID", "0123456789abcdef", "g123456789abcdef0123456789abcdef"]) expect(walletConnectProjectId(bad)).toBeNull();
  });
});

describe("the wallet layer's API calls", () => {
  it("report the status, not a parse error, when the server answers with a non-JSON page", async () => {
    const fetchMock = vi.fn(async () => new Response("<html>Bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const { logout } = await import("@/wallet/kit");
      await expect(logout()).rejects.toThrow("Proofwork could not answer (502), so this browser may still be signed in. Try again.");
      expect(fetchMock).toHaveBeenCalledWith("/api/auth/logout", expect.objectContaining({ method: "POST" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("report the server's message when the error body is JSON", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "RATE_LIMITED", message: "too many requests" }, { status: 429 })));
    try {
      const { logout } = await import("@/wallet/kit");
      await expect(logout()).rejects.toThrow("too many requests");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
