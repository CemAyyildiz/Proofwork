import { Networks } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { readEscrowCall } from "@/escrow/xdr-guard";
import { envelopeFor, MAINNET_CODE, TESTNET_CODE } from "./tw-envelopes";
import mainnet from "./tw-mainnet-envelopes.json";
import testnet from "./tw-testnet-envelopes.json";

/** What a transaction that is already on chain did to an escrow, read from Trustless Work's own envelopes on both networks. */

const FUNDER = "GBZUBTIN7IQUDGWB5P45TANUIDVSAAEVJI5LH44N7772BMZK6Q6PNTFN";
const BD = "CCY4B3Y7G3ED3FZDVTNBEIKG74NI4STDCSVMFKKM3ZH3ARIIPWNZQT4I";
const E2E = "CDCLMSWXIF54MZ5KKOLACVOHEPNEP5KNUCOP4MWA5MDQAEMRYLXNMZYM";
const TESTNET_FUNDER = "GCWGOELY7A55VZHJFRZBKR7ZMKURNYPUF2K3KL37ESBB2P7MJTZNCCC3";
const TESTNET_ESCROW = "CDGN2QFL4VELMOD2JGJB7HWMYQ5VV4G7XVJG7OZULFJGW3LNIS5PJXYZ";

const onMainnet = (xdr: string, contract: string) => readEscrowCall(xdr, Networks.PUBLIC, contract, MAINNET_CODE);
const onTestnet = (xdr: string, contract: string) => readEscrowCall(xdr, Networks.TESTNET, contract, TESTNET_CODE);

describe("readEscrowCall", () => {
  it("reads a release, a dispute and a withdrawal as each network's code takes them", () => {
    expect(onMainnet(mainnet.bd_release, BD)).toEqual({ kind: "release", index: 1 });
    expect(onMainnet(mainnet.bd_dispute, BD)).toEqual({ kind: "dispute", index: 0 });
    expect(onMainnet(mainnet.bd_withdraw, BD)).toEqual({ kind: "withdraw_remaining", distributions: [{ address: FUNDER, amount: "40" }] });
    expect(onTestnet(testnet.release, TESTNET_ESCROW)).toEqual({ kind: "release", index: 1 });
    expect(onTestnet(testnet.withdraw, TESTNET_ESCROW)).toEqual({ kind: "withdraw_remaining", distributions: [{ address: TESTNET_FUNDER, amount: "1" }] });
  });

  it.each([TESTNET_CODE, MAINNET_CODE])("reads a resolution with every address it paid (%s)", (code) => {
    const distributions = [
      { address: FUNDER, amount: 60_000_000n },
      { address: TESTNET_FUNDER, amount: 39_999_999n },
    ];
    const xdr = envelopeFor({ kind: "resolve", source: TESTNET_FUNDER, contractId: BD, index: 3, distributions }, {}, undefined, code);
    expect(readEscrowCall(xdr, Networks.TESTNET, BD, code)).toEqual({
      kind: "resolve",
      index: 3,
      distributions: [
        { address: FUNDER, amount: "6" },
        { address: TESTNET_FUNDER, amount: "3.9999999" },
      ],
    });
  });

  it("answers null for another escrow, a call that moves nothing out, arguments of other code and anything unreadable", () => {
    expect(onMainnet(mainnet.bd_release, E2E)).toBeNull();
    for (const name of ["bd_deploy", "bd_fund", "bd_update", "bd_deliver", "bd_approve"] as const) expect(onMainnet(mainnet[name], BD)).toBeNull();
    expect(readEscrowCall(mainnet.bd_release, Networks.PUBLIC, BD, TESTNET_CODE)).toBeNull();
    expect(readEscrowCall(mainnet.bd_release, Networks.PUBLIC, BD, "00".repeat(32))).toBeNull();
    expect(onMainnet("not an envelope", BD)).toBeNull();
  });
});
