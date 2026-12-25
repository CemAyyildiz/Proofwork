/**
 * The two Stellar networks Proofwork can run on, and the public facts that
 * differ between them. Nothing here is secret; the browser reads it too.
 *
 * Mainnet facts read on 2026-11-15:
 *   - USDC issuer GA5Z…KZVN has home_domain circle.com on horizon.stellar.org
 *   - Trustless Work serves the same Core API on api.trustlesswork.com
 *     (`/docs-json` answers 200, reads without a key answer 401)
 */
export type StellarNetwork = "testnet" | "mainnet";

export interface NetworkFacts {
  network: StellarNetwork;
  /** "Stellar testnet" / "Stellar mainnet", for sentences. */
  name: string;
  passphrase: string;
  horizonUrl: string;
  /**
   * Soroban RPC the server reads escrow state from (`chain-read.ts`), never
   * through Trustless Work. SOROBAN_RPC_URL overrides it.
   */
  sorobanRpcUrl: string;
  usdcIssuer: string;
  /** Trustless Work Core API host. */
  twBaseUrl: string;
  /** Path segment of stellar.expert for this network. */
  explorerSlug: "testnet" | "public";
  /** Friendbot creates accounts on testnet only. */
  friendbotUrl: string | null;
  /** Where this network's deployment is served: the base of robots.txt and sitemap.xml links. */
  siteOrigin: string;
  /**
   * The Trustless Work factory every escrow deploy must call, and the escrow
   * code it may install (`src/escrow/xdr-guard.ts`). TW_DEPLOYER_CONTRACT_ID
   * and TW_ESCROW_WASM_HASH override it, e.g. after TW ships new escrow code.
   * Null would refuse every deploy.
   */
  twDeployer: { contractId: string; wasmHash: string } | null;
}

/** Where the testnet deployment is served since proofwork.online moved to mainnet. */
export const TESTNET_ORIGIN = "https://testnet.proofwork.online";

export const NETWORKS: Record<StellarNetwork, NetworkFacts> = {
  testnet: {
    network: "testnet",
    name: "Stellar testnet",
    passphrase: "Test SDF Network ; September 2015",
    horizonUrl: "https://horizon-testnet.stellar.org",
    sorobanRpcUrl: "https://soroban-testnet.stellar.org",
    usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    twBaseUrl: "https://dev.api.trustlesswork.com",
    explorerSlug: "testnet",
    friendbotUrl: "https://friendbot.stellar.org",
    siteOrigin: TESTNET_ORIGIN,
    // Read from every deploy TW built for this app on testnet, 2026-09-23 to 2026-12-08 (31c9dd13…, 5e575925…, 53fe7061…, 09ca5df3…).
    twDeployer: {
      contractId: "CAZZOSFFNQQSDOLPPGN5BDITMNSLZITXW4S7V5ISM5EAB2THBD7F2AHR",
      wasmHash: "5618791548edfc44074e4b79e5d1b29f5712ff98eead12d22fb4d7f04d4edbf2",
    },
  },
  mainnet: {
    network: "mainnet",
    name: "Stellar mainnet",
    passphrase: "Public Global Stellar Network ; September 2015",
    horizonUrl: "https://horizon.stellar.org",
    // A public mainnet RPC (SDF runs none); it served the escrow reads of 2026-12-10. Set SOROBAN_RPC_URL to a provider of your own.
    sorobanRpcUrl: "https://mainnet.sorobanrpc.com",
    usdcIssuer: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
    twBaseUrl: "https://api.trustlesswork.com",
    explorerSlug: "public",
    friendbotUrl: null,
    siteOrigin: "https://proofwork.online",
    // Read from both mainnet deploys TW built for this app (funder GBZU…PNTFN), Horizon public, 2026-12-10:
    // 279dcfed24dd1ce4784811aa952f3efbd8b6eac296393de333dff6722aff5901 (2026-11-25) and
    // 1481eec1ba876b83224ef4a043d2c6cf925be6091c777bb4b4d988a0cae750e9 (2026-11-26).
    twDeployer: {
      contractId: "CB2HSK3BTB5LCNDZNBMHELPI3DLS724GKFVFQQOXZBOYU2CIPAR5QDMD",
      wasmHash: "2ddb5ef1f8f029ea93313ed7a6886f763eda7287d8a08bacc0a427ab0aa1dc1f",
    },
  },
};

/**
 * Every account a decision of the public sites was sent from: here, and in
 * README under "Verify a decision yourself", so that a reader does not have to
 * take the address from the page that is being checked. `/verify` accepts these
 * and the account in use. When DECISION_LEDGER_SECRET is replaced, add the new
 * address here and leave the old one: the older decisions still name it.
 */
export const LEDGER_ACCOUNTS: Record<StellarNetwork, readonly string[]> = {
  testnet: ["GC4AVTIGOKNIMZ4B2MDNM4F53WGHBIIA3POQMGXCXEUDQSIEFY3N4B6C"],
  mainnet: ["GB3EVUWGXUUNLAMBSAKQVDCCCG6ASJYZNADQ7LBIDRFK4LMQRUI4QEFF"],
};

/**
 * Wallets Proofwork itself funds campaigns from, so the public totals can say
 * how many campaigns were paid for by Proofwork and how many by other teams.
 * Only wallets whose campaigns README already shows. Empty on testnet, where
 * the test wallets are not listed: the totals then say nothing about it.
 */
export const PROOFWORK_FUNDERS: Record<StellarNetwork, readonly string[]> = {
  testnet: [],
  // Funder of both mainnet deploys above.
  mainnet: ["GBZUBTIN7IQUDGWB5P45TANUIDVSAAEVJI5LH44N7772BMZK6Q6PNTFN"],
};

/** An unset or blank value means testnet; anything else must name a network. */
export function parseNetwork(value: string | undefined): StellarNetwork {
  const v = value?.trim() ?? "";
  if (v === "" || v === "testnet") return "testnet";
  if (v === "mainnet") return "mainnet";
  throw new Error(`Invalid NEXT_PUBLIC_STELLAR_NETWORK "${v}": use "testnet" or "mainnet"`);
}

/**
 * Links shared before the mainnet launch (campaign pages, decision receipts in
 * the evidence package and on X) point at proofwork.online but name testnet
 * records. On mainnet, a path whose record is not found here is sent to the
 * testnet deployment; on testnet there is nowhere else to look.
 */
export function testnetFallback(network: StellarNetwork, kind: "c" | "verify", key: string): string | null {
  return network === "mainnet" ? `${TESTNET_ORIGIN}/${kind}/${encodeURIComponent(key)}` : null;
}

export interface Explorer {
  tx: (hash: string) => string;
  account: (account: string) => string;
  contract: (contractId: string) => string;
}

/** stellar.expert links for one network. */
export function explorerFor(network: StellarNetwork): Explorer {
  const base = `https://stellar.expert/explorer/${NETWORKS[network].explorerSlug}`;
  return {
    tx: (hash) => `${base}/tx/${hash}`,
    account: (account) => `${base}/account/${account}`,
    contract: (contractId) => `${base}/contract/${contractId}`,
  };
}
