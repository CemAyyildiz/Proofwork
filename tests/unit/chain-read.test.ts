import { xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { decodeEscrowEntries, escrowLedgerKeys, type RpcEntry, sorobanEscrowReader } from "@/escrow/chain-read";
import { MAINNET_ESCROW_CODE, TESTNET_ESCROW_CODE } from "@/escrow/codes";
import { type FakeReply, fakeFetch } from "./fake-fetch";
import recorded from "./chain-escrow-entries.json";

/**
 * The ledger reader against real escrows, as Soroban RPC answered for them
 * (read only, see `_source` in the fixture): the first mainnet campaign and
 * Builder Day on mainnet, the winner-selection run and the team pilot on
 * testnet. What each must decode to was set by this app's own records of
 * those campaigns, not read back from the entries.
 */

const MAINNET_USDC = recorded.mainnet.token;
const TESTNET_USDC = recorded.testnet.token;
const FUNDER = "GBZUBTIN7IQUDGWB5P45TANUIDVSAAEVJI5LH44N7772BMZK6Q6PNTFN";
const OPS = "GDRKAMMKONAQJ5MB6XJ3LAPXALIPHNABYFZLCL44PJRD4CQZDG7YWCQ3";
const ADMIN = "GC2ICMOROQEHMPAWXZ54IS5U63AAGNIHZ3CITF7YESZ3ULC6ZEJSKQMD";
const RESOLVER = "GBQOSOMJVL6MECY4G6J63C7ODLA7OREHUVDHSG5PGYM554Z44J37M6FM";
const mainnetRoles = { funder: FUNDER, releaseSigner: FUNDER, approver: OPS, platformAdmin: ADMIN, platformOps: OPS, disputeResolver: RESOLVER };

type Net = "mainnet" | "testnet";
const entriesOf = (net: Net, id: string): RpcEntry[] => {
  const e = (recorded[net].escrows as Record<string, { entries: RpcEntry[] }>)[id];
  if (!e) throw new Error(`no recorded escrow ${id}`);
  return e.entries;
};
const decode = (net: Net, id: string) => decodeEscrowEntries(id, recorded[net].token, entriesOf(net, id));

const E2E = "CDCLMSWXIF54MZ5KKOLACVOHEPNEP5KNUCOP4MWA5MDQAEMRYLXNMZYM";
const BUILDER_DAY = "CCY4B3Y7G3ED3FZDVTNBEIKG74NI4STDCSVMFKKM3ZH3ARIIPWNZQT4I";
const WINNERS = "CDGN2QFL4VELMOD2JGJB7HWMYQ5VV4G7XVJG7OZULFJGW3LNIS5PJXYZ";
const PILOT = "CBB3VUTV4GJLEAOPTDS5LVQWRSTUO57VNTX5LRJRERV2GUPRBRBSALO2";

describe("the escrow as the ledger holds it", () => {
  it("asks for the instance, the escrow entry and the USDC balance under the keys the real escrows use", () => {
    for (const [net, id] of [["mainnet", E2E], ["mainnet", BUILDER_DAY], ["testnet", WINNERS], ["testnet", PILOT]] as const) {
      const keys = escrowLedgerKeys(id, recorded[net].token).map((k) => k.toXDR("base64"));
      expect(new Set(entriesOf(net, id).map((e) => e.key))).toEqual(new Set(keys));
    }
  });

  it("the first mainnet campaign: mainnet code, the 0.6 USDC reward released to its contributor, nothing left", () => {
    const e = decode("mainnet", E2E);
    expect(e).toMatchObject({
      contractId: E2E,
      wasmHash: MAINNET_ESCROW_CODE,
      engagementId: "proofwork-is-live-on-mainnet-tell-x-what-gu0zn_",
      title: "Proofwork is live on mainnet: tell X what you think",
      platformFee: 0,
      receiverMemo: 0,
      token: MAINNET_USDC,
      balance: "0",
      roles: mainnetRoles,
    });
    expect(e.milestones).toEqual([
      { index: 0, description: "campaign close · proofwork-is-live-on-mainnet-tell-x-what-gu0zn_", amount: "0.0000001", receiver: FUNDER, status: "pending", evidence: "", approved: false, released: false, disputed: true, resolved: false },
      {
        index: 1,
        description: "78mq3qqy https://x.com/lykanbtc/status/2125492216470593551",
        amount: "0.6",
        receiver: "GCVXUZDJD3MODF4JHX5JQN3PEXZRZYA2FOEJSCBZCSZVKJSRWVAI6LLB",
        status: "completed",
        evidence: "https://x.com/lykanbtc/status/2125492216470593551",
        approved: true,
        released: true,
        disputed: false,
        resolved: false,
      },
    ]);
  });

  it("Builder Day: mainnet code, the 10 USDC prize released, the rest withdrawn", () => {
    const e = decode("mainnet", BUILDER_DAY);
    expect(e).toMatchObject({ wasmHash: MAINNET_ESCROW_CODE, engagementId: "stellar-builder-day-izmir-share-your-day-ywtztt", token: MAINNET_USDC, balance: "0", roles: mainnetRoles });
    expect(e.milestones[1]).toMatchObject({ description: "si68js6y https://x.com/emresensoy/status/2125953344589967485", amount: "10", receiver: "GC5NWN54RP6OVPIYINNE3DXFUTW2K7HYZDHHFDTGO2IZHOKDMZH3IQN5", released: true });
  });

  it("the testnet winner run: testnet code, three prizes by place, all released", () => {
    const e = decode("testnet", WINNERS);
    expect(e).toMatchObject({ wasmHash: TESTNET_ESCROW_CODE, engagementId: "winner-selection-testnet-run-i8lxpr", token: TESTNET_USDC, balance: "0" });
    expect(e.milestones.map((m) => [m.amount, m.receiver, m.released])).toEqual([
      ["0.0000001", "GCWGOELY7A55VZHJFRZBKR7ZMKURNYPUF2K3KL37ESBB2P7MJTZNCCC3", false],
      ["2", "GAUO4Z2DPRVV62JJ3Z34GCJ6XTOBBOWKED36CRPMWTWUUFRLJG2HUME7", true],
      ["3", "GDPYQH47LM5TTX4SB5MEXHQ3QAIGCPUKKNURVJA4X7NGWNWHONXYWEMR", true],
      ["1", "GDAEUCVJACFS4PIZKB7BPJMCLDUYFYCKPHXZ24PGOVJTCPLXZGV2765P", true],
    ]);
  });

  it("the testnet pilot: still holds its 2 USDC", () => {
    expect(decode("testnet", PILOT)).toMatchObject({ wasmHash: TESTNET_ESCROW_CODE, token: TESTNET_USDC, balance: "2" });
  });

  it("an escrow that never held the token reads a zero balance", () => {
    const [, , balanceKey] = escrowLedgerKeys(PILOT, TESTNET_USDC).map((k) => k.toXDR("base64"));
    const without = entriesOf("testnet", PILOT).filter((e) => e.key !== balanceKey);
    expect(decodeEscrowEntries(PILOT, TESTNET_USDC, without).balance).toBe("0");
  });

  it("refuses entries of another escrow, and an escrow entry it cannot read as the contract's struct", () => {
    expect(() => decodeEscrowEntries(WINNERS, TESTNET_USDC, entriesOf("testnet", PILOT))).toThrow(expect.objectContaining({ code: "ESCROW", message: "escrow contract not found on chain" }));
    const [, escrowKey] = escrowLedgerKeys(PILOT, TESTNET_USDC).map((k) => k.toXDR("base64"));
    const tampered = entriesOf("testnet", PILOT).map((e) => {
      if (e.key !== escrowKey) return e;
      const data = xdr.LedgerEntryData.fromXDR(e.xdr, "base64");
      const map = data.contractData().val().map() ?? [];
      data.contractData().val(xdr.ScVal.scvMap([...map, new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("zz_extra"), val: xdr.ScVal.scvU32(1) })]));
      return { key: e.key, xdr: data.toXDR("base64") };
    });
    expect(() => decodeEscrowEntries(PILOT, TESTNET_USDC, tampered)).toThrow(expect.objectContaining({ code: "ESCROW", message: expect.stringMatching(/escrow fields/) }));
  });
});

describe("reading over Soroban RPC", () => {
  const answer = (entries: RpcEntry[]) => ({ status: 200, body: { jsonrpc: "2.0", id: 1, result: { entries, latestLedger: 1 } } });

  it("asks getLedgerEntries for the three keys and decodes the answer", async () => {
    let asked: { method?: string; params?: { keys?: string[] } } = {};
    const read = sorobanEscrowReader(
      "https://rpc.test",
      MAINNET_USDC,
      fakeFetch((url, init) => {
        expect(url).toBe("https://rpc.test");
        asked = JSON.parse(String(init.body)) as typeof asked;
        return answer(entriesOf("mainnet", E2E));
      }),
    );
    await expect(read(E2E)).resolves.toMatchObject({ wasmHash: MAINNET_ESCROW_CODE, balance: "0" });
    expect(asked.method).toBe("getLedgerEntries");
    expect(asked.params?.keys).toEqual(escrowLedgerKeys(E2E, MAINNET_USDC).map((k) => k.toXDR("base64")));
  });

  it("asks once more after a dropped connection, a 429 or a 5xx, and no more often than that", async () => {
    const reading = async (first: () => FakeReply, second: () => FakeReply) => {
      let asked = 0;
      const read = sorobanEscrowReader("https://rpc.test", MAINNET_USDC, fakeFetch(() => ((asked += 1), asked === 1 ? first() : second())), 0);
      const outcome = await read(E2E).then(
        (e) => e.contractId,
        (e: { message: string }) => e.message,
      );
      return { outcome, asked };
    };
    const ok = () => answer(entriesOf("mainnet", E2E));
    const dropped = () => {
      throw new TypeError("fetch failed");
    };
    for (const failure of [dropped, () => ({ status: 429, body: {} }), () => ({ status: 503, body: {} })]) {
      expect(await reading(failure, ok)).toEqual({ outcome: E2E, asked: 2 });
    }
    expect(await reading(dropped, dropped)).toEqual({ outcome: "could not reach Soroban RPC to read the escrow", asked: 2 });
    // An answer that says something is not asked for again.
    expect(await reading(() => ({ status: 400, body: {} }), ok)).toEqual({ outcome: "Soroban RPC answered 400 reading the escrow", asked: 1 });
    expect(await reading(() => answer([]), ok)).toEqual({ outcome: "escrow contract not found on chain", asked: 1 });
  });

  it("refuses an RPC error, an answer without entries, and an escrow whose state is gone", async () => {
    const reading = (reply: { status: number; body: unknown }) => sorobanEscrowReader("https://rpc.test", MAINNET_USDC, fakeFetch(() => reply), 0)(E2E);
    await expect(reading({ status: 503, body: {} })).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/503/) });
    await expect(reading({ status: 200, body: { jsonrpc: "2.0", id: 1, error: { code: -32600 } } })).rejects.toMatchObject({ code: "ESCROW" });
    const [instanceKey] = escrowLedgerKeys(E2E, MAINNET_USDC).map((k) => k.toXDR("base64"));
    await expect(reading(answer(entriesOf("mainnet", E2E).filter((e) => e.key === instanceKey)))).rejects.toMatchObject({ code: "ESCROW", message: "escrow state not found on chain" });
  });
});
