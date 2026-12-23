import { beforeEach, describe, expect, it, vi } from "vitest";
import { walletConnectProjectId } from "@/config/public-env";

const kit = vi.hoisted(() => ({
  /** Times the kit module itself was evaluated. */
  loads: 0,
  /** The wallet id the kit restored or was given; undefined = none matches a module. */
  selected: undefined as string | undefined,
  init: vi.fn(),
  setWallet: vi.fn((id: string) => {
    kit.selected = id;
  }),
  signTransaction: vi.fn(async () => ({ signedTxXdr: "SIGNED" })),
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

vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => {
  kit.loads += 1;
  return {
    StellarWalletsKit: {
      init: kit.init,
      setWallet: kit.setWallet,
      signTransaction: kit.signTransaction,
      authModal: kit.authModal,
      get selectedModule() {
        if (!kit.selected) throw { code: -3, message: "Please set the wallet first" };
        return { productId: kit.selected };
      },
    },
  };
});
vi.mock("@creit.tech/stellar-wallets-kit/modules/varial", () => ({ VarialModule: class { productId = "varial"; isAvailable = async () => kit.extensions.includes("varial"); }, VARIAL_ID: "varial" }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: class { productId = "xbull"; getAddress = vi.fn(); signTransaction = vi.fn(); signMessage = vi.fn(); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/lobstr", () => ({ LobstrModule: class { productId = "lobstr"; isAvailable = async () => kit.extensions.includes("lobstr"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hana", () => ({ HanaModule: class { productId = "hana"; isAvailable = async () => kit.extensions.includes("hana"); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/hotwallet", () => ({ HotWalletModule: class { productId = "hot-wallet"; signTransaction = vi.fn(); signMessage = vi.fn(); signAuthEntry = vi.fn(); } }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/wallet-connect", () => ({
  WalletConnectModule: class {
    productId = "wallet_connect";
    productName = "WalletConnect";
    constructor(params: unknown) {
      kit.wcParams.push(params);
    }
    signClient = { connect: kit.wcConnect };
    signTransaction = vi.fn();
    signMessage = vi.fn();
    signAuthEntry = vi.fn();
    async isAvailable() {
      return kit.bridgeUp;
    }
    async getAddress() {
      await this.signClient.connect();
      return { address: "G_WC" };
    }
  },
  WalletConnectTargetChain: { PUBLIC: "stellar:pubnet", TESTNET: "stellar:testnet" },
}));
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

beforeEach(() => {
  // A fresh `@/wallet/kit` per test, so its cached load starts empty.
  vi.resetModules();
  kit.loads = 0;
  kit.selected = undefined;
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

  it("selects Varial when the stored wallet matches no module, as an old \"freighter\" id does", async () => {
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(kit.setWallet).toHaveBeenCalledWith("varial");
  });

  it("keeps a stored wallet that matches a module, so a phone on WalletConnect stays on it", async () => {
    kit.selected = "wallet_connect";
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(kit.setWallet).not.toHaveBeenCalled();
  });

  it("offers only the extensions without a WalletConnect project ID, Varial first", async () => {
    kit.mainnet = false;
    const { signTransaction } = await import("@/wallet/kit");
    await signTransaction("G_A", "X1");
    expect(modulesOf().map((m) => m.productId)).toEqual(["varial", "xbull", "lobstr", "hana"]);
    expect(kit.wcParams).toEqual([]);
  });

  it("adds HOT Wallet on mainnet only, since it signs for mainnet whatever it is asked", async () => {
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
      expect(kit.wcParams).toEqual([expect.objectContaining({ appKitOptions: { includeWalletIds: ids, featuredWalletIds: ids } })]);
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

  it("reads the phone's wallet list from the .com name too (patches/@reown__appkit-common)", async () => {
    const { readFileSync, realpathSync } = await import("node:fs");
    // The copy the app loads: kit -> appkit -> appkit-common, each beside the last in pnpm's store.
    const kitDir = realpathSync("node_modules/@creit.tech/stellar-wallets-kit");
    const appkit = realpathSync(`${kitDir}/../../@reown/appkit`);
    const source = readFileSync(`${appkit}/../appkit-common/dist/esm/src/utils/ConstantsUtil.js`, "utf8");
    expect(source).toContain("W3M_API_URL: 'https://api.web3modal.com'");
  });

  it("redraws the phone's list when its wallets arrive after it opened (patches/@reown__appkit-scaffold-ui)", async () => {
    const { readFileSync, realpathSync } = await import("node:fs");
    const appkit = realpathSync(`${realpathSync("node_modules/@creit.tech/stellar-wallets-kit")}/../../@reown/appkit`);
    const source = readFileSync(`${appkit}/../appkit-scaffold-ui/dist/esm/src/partials/w3m-all-wallets-list/index.js`, "utf8");
    expect(source).toContain("subscribeKey('featured'");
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
  const listOn = async (userAgent: string, maxTouchPoints = 0) => {
    kit.mainnet = true;
    vi.stubGlobal("window", { location: { origin: "https://proofwork.online" } });
    vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
    try {
      const { signTransaction } = await import("@/wallet/kit");
      await signTransaction("G_A", "X1");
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
    expect(kit.setWallet).toHaveBeenCalledWith("wallet_connect");
  });

  it("keeps an extension the phone's browser does have", async () => {
    kit.projectId = "0123456789abcdef0123456789abcdef";
    kit.extensions = ["varial"];
    expect(await listOn(ANDROID, 5)).toEqual(["wallet_connect", "varial", "xbull", "hot-wallet"]);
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
      await expect(logout()).rejects.toThrow("request failed (502)");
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
