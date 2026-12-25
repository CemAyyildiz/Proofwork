import { Asset, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { NETWORKS } from "@/config/network";
import { type EscrowCall, type ExpectedEscrow, guardEscrowXdr, REFUSED_MESSAGE } from "@/escrow/xdr-guard";
import envelopes from "./tw-testnet-envelopes.json";

/**
 * The guard against transactions Trustless Work really built for this app on
 * testnet (the winner-selection run of 2026-12-08 and the team pilot of
 * 2026-10-29, README). Each one passes for the request it was built for and
 * is refused for a request it was not.
 */

const FUNDER = "GCWGOELY7A55VZHJFRZBKR7ZMKURNYPUF2K3KL37ESBB2P7MJTZNCCC3";
const ADMIN = "GBHJQNVVF5AENYPS3VIAPSH6R6T2PDMDPPS5LHUD56RGZNTD7SRG4PPA";
const OPS = "GBJZ6AF6BYYVGT6QLYBJY2PVDXIQ6IAATLLI5LYLDFPPZ6GG2EVBQMTD";
const RESOLVER = "GAVJKKCJZTCMBV3ARSQSBRQXHAD57T7ZD35BIDCIGTTMEORJCUJ26FWJ";
const ESCROW = "CDGN2QFL4VELMOD2JGJB7HWMYQ5VV4G7XVJG7OZULFJGW3LNIS5PJXYZ";
const USDC = new Asset("USDC", NETWORKS.testnet.usdcIssuer).contractId(Networks.TESTNET);
const PILOT_OPS = "GALJTP56ZBJFIW4XTFBBZDEFNBAYGLM5JJYJNKKTLTL5HPX6MWJHVWTK";
const PILOT_ESCROW = "CBB3VUTV4GJLEAOPTDS5LVQWRSTUO57VNTX5LRJRERV2GUPRBRBSALO2";

const CODE = NETWORKS.testnet.twDeployer?.wasmHash ?? "";
const SLUG = "winner-selection-testnet-run-i8lxpr";
const close = { description: `campaign close · ${SLUG}`, amount: 1n, receiver: FUNDER, status: "pending", evidence: "", flags: {} };
const escrow: ExpectedEscrow = {
  engagementId: SLUG,
  title: "Winner selection testnet run",
  description: "Testnet run of a winner campaign: three prizes by place, picked after the deadline.",
  roles: { approver: OPS, service_provider: OPS, platform: ADMIN, release_signer: FUNDER, dispute_resolver: RESOLVER },
  platformFee: 0,
  receiverMemo: 0,
  trustline: USDC,
  milestones: [close],
};
const prizes = [
  { description: "w9c3945 #2 https://x.com/proofworkapp/status/21303042748526260130691", amount: 20_000_000n, receiver: "GAUO4Z2DPRVV62JJ3Z34GCJ6XTOBBOWKED36CRPMWTWUUFRLJG2HUME7", evidence: "", flags: {} },
  { description: "w1d7397 #1 https://x.com/proofworkapp/status/21303042748526260311505", amount: 30_000_000n, receiver: "GDPYQH47LM5TTX4SB5MEXHQ3QAIGCPUKKNURVJA4X7NGWNWHONXYWEMR", evidence: "", flags: {} },
  { description: "w502832 #3 https://x.com/proofworkapp/status/2130304274852626051714", amount: 10_000_000n, receiver: "GDAEUCVJACFS4PIZKB7BPJMCLDUYFYCKPHXZ24PGOVJTCPLXZGV2765P", evidence: "", flags: {} },
];

const cases: Array<[keyof typeof envelopes, EscrowCall, EscrowCall]> = [
  [
    "deploy",
    { kind: "deploy", source: FUNDER, deployer: NETWORKS.testnet.twDeployer ?? { contractId: "", wasmHash: "" }, escrow },
    { kind: "deploy", source: FUNDER, deployer: { contractId: NETWORKS.testnet.twDeployer?.contractId ?? "", wasmHash: "00".repeat(32) }, escrow },
  ],
  [
    "fund",
    { kind: "fund", source: FUNDER, contractId: ESCROW, amount: 70_000_000n, token: USDC, roles: escrow.roles },
    { kind: "fund", source: FUNDER, contractId: ESCROW, amount: 7_000_000n, token: USDC, roles: escrow.roles },
  ],
  ["fund", { kind: "fund", source: FUNDER, contractId: ESCROW, amount: 70_000_000n, token: USDC, roles: escrow.roles }, { kind: "fund", source: FUNDER, contractId: ESCROW, amount: 70_000_000n, token: USDC, roles: { ...escrow.roles, dispute_resolver: OPS } }],
  [
    "append",
    { kind: "append_milestones", source: ADMIN, contractId: ESCROW, escrow: { ...escrow, milestones: [close, ...prizes] } },
    { kind: "append_milestones", source: ADMIN, contractId: ESCROW, escrow: { ...escrow, milestones: [close, ...prizes.slice(0, 2)] } },
  ],
  ["release", { kind: "release", source: FUNDER, contractId: ESCROW, index: 1 }, { kind: "release", source: FUNDER, contractId: ESCROW, index: 2 }],
  ["dispute", { kind: "dispute", source: FUNDER, contractId: ESCROW, index: 0 }, { kind: "dispute", source: FUNDER, contractId: ESCROW, index: 1 }],
  [
    "withdraw",
    { kind: "withdraw_remaining", source: RESOLVER, contractId: ESCROW, distributions: [{ address: FUNDER, amount: 10_000_000n }] },
    { kind: "withdraw_remaining", source: RESOLVER, contractId: ESCROW, distributions: [{ address: OPS, amount: 10_000_000n }] },
  ],
  [
    "deliver",
    { kind: "mark_delivered", source: PILOT_OPS, contractId: PILOT_ESCROW, index: 1, status: "completed", evidence: "https://x.com/lykanbtc/status/2115754977893261709" },
    { kind: "mark_delivered", source: PILOT_OPS, contractId: ESCROW, index: 1, status: "completed", evidence: "https://x.com/lykanbtc/status/2115754977893261709" },
  ],
  ["approve", { kind: "approve", source: PILOT_OPS, contractId: PILOT_ESCROW, index: 1 }, { kind: "approve", source: OPS, contractId: PILOT_ESCROW, index: 1 }],
];


/** About when TW built `envelope`: two minutes before it expires, as every envelope it built for this app does (78 to 98 s after landing). */
function builtAt(envelope: string): Date {
  const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
  const maxTime = "timeBounds" in tx ? tx.timeBounds?.maxTime : undefined;
  return new Date((Number(maxTime ?? "0") - 120) * 1000);
}

describe("guardEscrowXdr on Trustless Work's own testnet transactions", () => {
  it("knows the testnet USDC token these escrows hold and the escrow code they run", () => {
    expect(USDC).toBe("CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA");
    expect(CODE).toBe("5618791548edfc44074e4b79e5d1b29f5712ff98eead12d22fb4d7f04d4edbf2");
  });

  it.each(["release", "withdraw"] as const)("%s is refused when read with the mainnet code's argument shape", (name) => {
    const call = cases.find(([n]) => n === name)?.[1];
    if (!call) throw new Error(`no case ${name}`);
    const mainnet = NETWORKS.mainnet.twDeployer?.wasmHash ?? "";
    expect(() => guardEscrowXdr(envelopes[name], Networks.TESTNET, call, mainnet)).toThrow(expect.objectContaining({ code: "ESCROW", message: REFUSED_MESSAGE }));
  });

  it.each(cases)("%s passes for the request it was built for", (name, call) => {
    expect(guardEscrowXdr(envelopes[name], Networks.TESTNET, call, CODE, { now: builtAt(envelopes[name]) }).source).toBe(call.source);
  });

  it.each(cases)("%s expires: it is refused when its expiry is more than 15 minutes away", (name, call) => {
    const early = new Date(builtAt(envelopes[name]).getTime() - 15 * 60 * 1000);
    expect(() => guardEscrowXdr(envelopes[name], Networks.TESTNET, call, CODE, { now: early })).toThrow(expect.objectContaining({ code: "ESCROW", message: REFUSED_MESSAGE }));
  });

  it.each(cases)("%s is refused for another request", (name, _call, other) => {
    expect(() => guardEscrowXdr(envelopes[name], Networks.TESTNET, other, CODE)).toThrow(expect.objectContaining({ code: "ESCROW", message: REFUSED_MESSAGE }));
  });
});
