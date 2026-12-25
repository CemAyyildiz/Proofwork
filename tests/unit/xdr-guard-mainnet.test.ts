import { Asset, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { NETWORKS } from "@/config/network";
import { twStroops } from "@/escrow/amount";
import { type ChainRoles, type EscrowCall, type ExpectedEscrow, type ExpectedMilestone, guardEscrowXdr, REFUSED_MESSAGE } from "@/escrow/xdr-guard";
import envelopes from "./tw-mainnet-envelopes.json";
import { TESTNET_CODE } from "./tw-envelopes";

/**
 * The guard against every kind of transaction Trustless Work has built for
 * this app on mainnet (Horizon public, read only): the first campaign
 * (escrow CDCLMSWX…) and Builder Day (escrow CCY4B3Y7…). Each passes under
 * the mainnet escrow code pinned in `network.ts` for the request the app made,
 * built from the campaign as the app holds it, and is refused for another.
 */

const FUNDER = "GBZUBTIN7IQUDGWB5P45TANUIDVSAAEVJI5LH44N7772BMZK6Q6PNTFN";
const OPS = "GDRKAMMKONAQJ5MB6XJ3LAPXALIPHNABYFZLCL44PJRD4CQZDG7YWCQ3";
const ADMIN = "GC2ICMOROQEHMPAWXZ54IS5U63AAGNIHZ3CITF7YESZ3ULC6ZEJSKQMD";
const RESOLVER = "GBQOSOMJVL6MECY4G6J63C7ODLA7OREHUVDHSG5PGYM554Z44J37M6FM";
const USDC = new Asset("USDC", NETWORKS.mainnet.usdcIssuer).contractId(Networks.PUBLIC);
const deployer = NETWORKS.mainnet.twDeployer;
if (!deployer) throw new Error("mainnet deployer must be pinned");
const CODE = deployer.wasmHash;

/** The roles both campaigns were deployed with: theirs from the campaign row, the platform's from config. */
const roles: ChainRoles = { approver: OPS, service_provider: OPS, platform: ADMIN, release_signer: FUNDER, dispute_resolver: RESOLVER };

function campaign(slug: string, title: string, description: string): ExpectedEscrow {
  return {
    engagementId: slug,
    title,
    description,
    roles,
    platformFee: 0,
    receiverMemo: 0,
    trustline: USDC,
    milestones: [{ description: `campaign close · ${slug}`, amount: twStroops("0.0000001"), receiver: FUNDER, evidence: "", flags: {} }],
  };
}
const reward = (description: string, amount: string, receiver: string): ExpectedMilestone => ({ description, amount: twStroops(amount), receiver, evidence: "", flags: {} });
const appended = (e: ExpectedEscrow, m: ExpectedMilestone): ExpectedEscrow => ({ ...e, milestones: [...e.milestones, m] });

// The first mainnet campaign, 2026-11-25/26.
const E2E = "CDCLMSWXIF54MZ5KKOLACVOHEPNEP5KNUCOP4MWA5MDQAEMRYLXNMZYM";
const e2e = campaign(
  "proofwork-is-live-on-mainnet-tell-x-what-gu0zn_",
  "Proofwork is live on mainnet: tell X what you think",
  "Proofwork now pays bounties in real USDC on Stellar mainnet. Open proofwork.online, look around, and post your honest take on X in your own words: what is clear, what is confusing, and whether you would fund or join a bounty here. The post must mention @proofworkapp and link proofwork.online. One post per wallet; a reviewer scores it and the reward is paid from the escrow.",
);
const e2eReward = reward("78mq3qqy https://x.com/lykanbtc/status/2125492216470593551", "0.6", "GCVXUZDJD3MODF4JHX5JQN3PEXZRZYA2FOEJSCBZCSZVKJSRWVAI6LLB");

// Builder Day İzmir, 2026-11-26 to 2026-12-02.
const BD = "CCY4B3Y7G3ED3FZDVTNBEIKG74NI4STDCSVMFKKM3ZH3ARIIPWNZQT4I";
const bd = campaign(
  "stellar-builder-day-izmir-share-your-day-ywtztt",
  "Stellar Builder Day İzmir: share your day on X",
  "Post on X about Stellar Builder Day İzmir and win one of five 10 USDC rewards.\n\nTo qualify:\n1. Post from the X account you connect here, about Stellar Builder Day İzmir: what you built, learned or liked.\n2. Tag @proofworkapp in the post.\n3. Follow @proofworkapp, @OverBlock_ and @Stellar_Turkey.\n4. Submit the post link here before the deadline.\n\n5 selected posts are paid 10 USDC each, less the 0.3% protocol fee, straight from the escrow to your wallet.\n\n---\n\nStellar Builder Day İzmir hakkında X't",
);
const bdReward = reward("si68js6y https://x.com/emresensoy/status/2125953344589967485", "10", "GC5NWN54RP6OVPIYINNE3DXFUTW2K7HYZDHHFDTGO2IZHOKDMZH3IQN5");

type Name = Exclude<keyof typeof envelopes, "_source">;
const cases: Array<[Name, EscrowCall, EscrowCall]> = [
  ["deploy", { kind: "deploy", source: FUNDER, deployer, escrow: e2e }, { kind: "deploy", source: FUNDER, deployer, escrow: { ...e2e, roles: { ...roles, dispute_resolver: OPS } } }],
  [
    "fund",
    { kind: "fund", source: FUNDER, contractId: E2E, amount: twStroops("0.6"), token: USDC, roles },
    { kind: "fund", source: FUNDER, contractId: E2E, amount: twStroops("0.7"), token: USDC, roles },
  ],
  [
    "update",
    { kind: "append_milestones", source: ADMIN, contractId: E2E, escrow: appended(e2e, e2eReward) },
    { kind: "append_milestones", source: ADMIN, contractId: E2E, escrow: appended(e2e, { ...e2eReward, amount: twStroops("0.7") }) },
  ],
  [
    "deliver",
    { kind: "mark_delivered", source: OPS, contractId: E2E, index: 1, status: "completed", evidence: "https://x.com/lykanbtc/status/2125492216470593551" },
    { kind: "mark_delivered", source: OPS, contractId: E2E, index: 2, status: "completed", evidence: "https://x.com/lykanbtc/status/2125492216470593551" },
  ],
  ["approve", { kind: "approve", source: OPS, contractId: E2E, index: 1 }, { kind: "approve", source: OPS, contractId: E2E, index: 0 }],
  ["release", { kind: "release", source: FUNDER, contractId: E2E, index: 1 }, { kind: "release", source: FUNDER, contractId: E2E, index: 0 }],
  ["dispute", { kind: "dispute", source: FUNDER, contractId: E2E, index: 0 }, { kind: "dispute", source: FUNDER, contractId: E2E, index: 1 }],
  ["bd_deploy", { kind: "deploy", source: FUNDER, deployer, escrow: bd }, { kind: "deploy", source: FUNDER, deployer, escrow: { ...bd, roles: { ...roles, release_signer: OPS } } }],
  [
    "bd_fund",
    { kind: "fund", source: FUNDER, contractId: BD, amount: twStroops("50"), token: USDC, roles },
    { kind: "fund", source: FUNDER, contractId: BD, amount: twStroops("50"), token: USDC, roles: { ...roles, release_signer: OPS } },
  ],
  [
    "bd_update",
    { kind: "append_milestones", source: ADMIN, contractId: BD, escrow: appended(bd, bdReward) },
    { kind: "append_milestones", source: ADMIN, contractId: BD, escrow: appended(bd, { ...bdReward, receiver: FUNDER }) },
  ],
  [
    "bd_deliver",
    { kind: "mark_delivered", source: OPS, contractId: BD, index: 1, status: "completed", evidence: "https://x.com/emresensoy/status/2125953344589967485" },
    { kind: "mark_delivered", source: OPS, contractId: BD, index: 1, status: "completed", evidence: "https://x.com/someone/status/1" },
  ],
  ["bd_approve", { kind: "approve", source: OPS, contractId: BD, index: 1 }, { kind: "approve", source: FUNDER, contractId: BD, index: 1 }],
  ["bd_release", { kind: "release", source: FUNDER, contractId: BD, index: 1 }, { kind: "release", source: RESOLVER, contractId: BD, index: 1 }],
  ["bd_dispute", { kind: "dispute", source: FUNDER, contractId: BD, index: 0 }, { kind: "dispute", source: FUNDER, contractId: E2E, index: 0 }],
  [
    "bd_withdraw",
    { kind: "withdraw_remaining", source: RESOLVER, contractId: BD, distributions: [{ address: FUNDER, amount: twStroops("40") }] },
    { kind: "withdraw_remaining", source: RESOLVER, contractId: BD, distributions: [{ address: FUNDER, amount: twStroops("41") }] },
  ],
];

const refused = expect.objectContaining({ code: "ESCROW", message: REFUSED_MESSAGE });

/** About when TW built `envelope`: two minutes before it expires, as every envelope it built for this app does (78 to 98 s after landing). */
function builtAt(envelope: string): Date {
  const tx = TransactionBuilder.fromXDR(envelope, Networks.PUBLIC);
  const maxTime = "timeBounds" in tx ? tx.timeBounds?.maxTime : undefined;
  return new Date((Number(maxTime ?? "0") - 120) * 1000);
}

describe("guardEscrowXdr on Trustless Work's own mainnet transactions", () => {
  it("pins the mainnet deployer and knows Circle's USDC token contract", () => {
    expect(deployer).toEqual({ contractId: "CB2HSK3BTB5LCNDZNBMHELPI3DLS724GKFVFQQOXZBOYU2CIPAR5QDMD", wasmHash: "2ddb5ef1f8f029ea93313ed7a6886f763eda7287d8a08bacc0a427ab0aa1dc1f" });
    expect(USDC).toBe("CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75");
  });

  it("covers every kind of operation that has run on mainnet", () => {
    expect(new Set(cases.map(([, call]) => call.kind))).toEqual(new Set(["deploy", "fund", "append_milestones", "mark_delivered", "approve", "release", "dispute", "withdraw_remaining"]));
  });

  it.each(cases)("%s passes for the request it was built for", (name, call) => {
    expect(guardEscrowXdr(envelopes[name], Networks.PUBLIC, call, CODE, { now: builtAt(envelopes[name]) }).source).toBe(call.source);
  });

  it.each(cases)("%s expires: it is refused when its expiry is more than 15 minutes away", (name, call) => {
    const early = new Date(builtAt(envelopes[name]).getTime() - 15 * 60 * 1000);
    expect(() => guardEscrowXdr(envelopes[name], Networks.PUBLIC, call, CODE, { now: early })).toThrow(refused);
  });

  it.each(cases)("%s is refused for another request", (name, _call, other) => {
    expect(() => guardEscrowXdr(envelopes[name], Networks.PUBLIC, other, CODE)).toThrow(refused);
  });

  it("a deploy of other escrow code is refused", () => {
    const call: EscrowCall = { kind: "deploy", source: FUNDER, deployer: { ...deployer, wasmHash: "00".repeat(32) }, escrow: e2e };
    expect(() => guardEscrowXdr(envelopes.deploy, Networks.PUBLIC, call, CODE)).toThrow(refused);
  });

  it.each(["release", "bd_release", "bd_withdraw"] as const)("%s is refused when read with the testnet code's argument shape", (name) => {
    const call = cases.find(([n]) => n === name)?.[1];
    if (!call) throw new Error(`no case ${name}`);
    expect(() => guardEscrowXdr(envelopes[name], Networks.PUBLIC, call, TESTNET_CODE)).toThrow(refused);
  });
});
