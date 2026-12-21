import { Account, Address, Asset, Keypair, Networks, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { EscrowChainReader } from "@/escrow/chain-read";
import { horizonTxLanded } from "@/escrow/horizon";
import type { OnChainEscrow } from "@/escrow/port";
import { deployedContractId, TrustlessWorkAdapter } from "@/escrow/trustless-work/adapter";
import { TrustlessWorkClient } from "@/escrow/trustless-work/client";
import { type EscrowCall, type ExpectedEscrow, REFUSED_MESSAGE } from "@/escrow/xdr-guard";
import { type FakeReply, fakeFetch } from "./fake-fetch";
import { envelopeFor, MAINNET_CODE, type Tamper, TESTNET_CODE } from "./tw-envelopes";

type Handler = (url: string, init: RequestInit) => FakeReply;

const admin = Keypair.random();
const ops = Keypair.random();
const funder = Keypair.random().publicKey();
const resolver = Keypair.random().publicKey();
const issuer = Keypair.random().publicKey();
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER_CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 2));
const DEPLOYER = StrKey.encodeContract(Buffer.alloc(32, 3));
const WASM = TESTNET_CODE;
const C1 = Keypair.random().publicKey();
const C2 = Keypair.random().publicKey();
const USDC = new Asset("USDC", issuer).contractId(Networks.TESTNET);

function unsignedXdr(): string {
  return unsignedFrom(Keypair.random().publicKey());
}

/** A classic manage_data envelope from `source`. */
function unsignedFrom(source: string): string {
  return new TransactionBuilder(new Account(source, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.manageData({ name: "t", value: "v" }))
    .setTimeout(0)
    .build()
    .toXDR();
}

/** The envelope Trustless Work builds for a contract call: one invokeHostFunction from `source`, with a footprint. */
function contractCall(
  source: string,
  contract: string,
  o: { fee?: string; extraOp?: boolean; opSource?: string; readWrite?: string[] } = {},
): string {
  const instance = (id: string) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(id).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent(),
      }),
    );
  const b = new TransactionBuilder(new Account(source, "0"), { fee: o.fee ?? "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract, function: "call", args: [], ...(o.opSource ? { source: o.opSource } : {}) }))
    .setSorobanData(new SorobanDataBuilder().setFootprint([instance(contract)], (o.readWrite ?? []).map(instance)).build())
    .setTimeout(0);
  if (o.extraOp) b.addOperation(Operation.manageData({ name: "t", value: "v" }));
  return b.build().toXDR();
}

/** The escrow as the ledger holds it, for the adapter's own reads: by default `escrowRead`'s escrow on the testnet code. */
function adapter(
  handler: Handler,
  txLanded?: (hash: string) => Promise<boolean>,
  deployer: { contractId: string; wasmHash: string } | null = { contractId: DEPLOYER, wasmHash: WASM },
  ledger: OnChainEscrow | EscrowChainReader = LEDGER,
): TrustlessWorkAdapter {
  return new TrustlessWorkAdapter({
    client: new TrustlessWorkClient("https://tw.test", "k".repeat(20), fakeFetch(handler)),
    usdcIssuer: issuer,
    platformAdmin: admin,
    platformOps: ops,
    networkPassphrase: Networks.TESTNET,
    deployer,
    chain: typeof ledger === "function" ? ledger : async (id) => ({ ...structuredClone(ledger), contractId: id }),
    ...(txLanded ? { txLanded } : {}),
  });
}

/** A fetch that fails the test on any call: the refusal must come before the provider is asked. */
const noCalls: Handler = (url) => {
  throw new Error(`unexpected call to ${url}`);
};

function body(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

const escrowRead = {
  contractId: CONTRACT,
  engagementId: "camp-1",
  title: "T",
  description: "D",
  balance: 10.5,
  platformFee: 0,
  roles: { approver: ops.publicKey(), serviceProvider: ops.publicKey(), platformAddress: admin.publicKey(), releaseSigner: funder, disputeResolver: resolver },
  milestones: [
    { description: "close", amount: 0.0000001, receiver: funder, status: "pending", flags: { disputed: false } },
    { description: "s1", amount: "2", receiver: C1, status: "completed", evidence: "https://x.com/a/status/1", flags: { approved: true, released: true } },
  ],
  trustline: { address: issuer, symbol: "USDC" },
};

/** `escrowRead`'s escrow as its contract stores it on the ledger. */
const LEDGER: OnChainEscrow = {
  contractId: CONTRACT,
  wasmHash: TESTNET_CODE,
  engagementId: "camp-1",
  title: "T",
  description: "D",
  platformFee: 0,
  receiverMemo: 0,
  token: USDC,
  balance: "10.5",
  roles: { funder, releaseSigner: funder, approver: ops.publicKey(), platformAdmin: admin.publicKey(), platformOps: ops.publicKey(), disputeResolver: resolver },
  milestones: [
    { index: 0, description: "close", amount: "0.0000001", receiver: funder, status: "pending", evidence: "", approved: false, released: false, disputed: false, resolved: false },
    { index: 1, description: "s1", amount: "2", receiver: C1, status: "completed", evidence: "https://x.com/a/status/1", approved: true, released: true, disputed: false, resolved: false },
  ],
};
const onLedger = (change: Partial<OnChainEscrow>): OnChainEscrow => ({ ...LEDGER, ...change });

/** The campaign's roles, from its row, as the services pass them. */
const CAMPAIGN_ROLES = { funder, releaseSigner: funder, disputeResolver: resolver };

const chainRoles = { approver: ops.publicKey(), service_provider: ops.publicKey(), platform: admin.publicKey(), release_signer: funder, dispute_resolver: resolver };

/** The escrow as `escrowRead` holds it on chain, with `appended` after its milestones. */
function onChain(appended: Array<{ description: string; amount: bigint; receiver: string }>): ExpectedEscrow {
  return {
    engagementId: "camp-1",
    title: "T",
    description: "D",
    roles: chainRoles,
    platformFee: 0,
    receiverMemo: 0,
    trustline: USDC,
    milestones: [
      { description: "close", amount: 1n, receiver: funder, status: "pending", evidence: "", flags: {} },
      { description: "s1", amount: 20_000_000n, receiver: C1, status: "completed", evidence: "https://x.com/a/status/1", flags: { approved: true, released: true } },
      ...appended.map((m) => ({ ...m, evidence: "", flags: {} })),
    ],
  };
}

/** What TW builds for each request the adapter makes, as the guard expects it. */
const appendS2: EscrowCall = { kind: "append_milestones", source: admin.publicKey(), contractId: CONTRACT, escrow: onChain([{ description: "s2", amount: 10_000_000n, receiver: C2 }]) };
const deliver1: EscrowCall = { kind: "mark_delivered", source: ops.publicKey(), contractId: CONTRACT, index: 1, status: "completed", evidence: "https://x.com/a/status/1" };
const approve1: EscrowCall = { kind: "approve", source: ops.publicKey(), contractId: CONTRACT, index: 1 };
const release1: EscrowCall = { kind: "release", source: funder, contractId: CONTRACT, index: 1 };
const dispute0: EscrowCall = { kind: "dispute", source: funder, contractId: CONTRACT, index: 0 };
const withdraw: EscrowCall = { kind: "withdraw_remaining", source: resolver, contractId: CONTRACT, distributions: [{ address: funder, amount: 105_000_000n }] };
const fund100: EscrowCall = { kind: "fund", source: funder, contractId: CONTRACT, amount: 1_000_000_000n, token: USDC, roles: chainRoles };
const deployCall: EscrowCall = {
  kind: "deploy",
  source: funder,
  deployer: { contractId: DEPLOYER, wasmHash: WASM },
  escrow: { ...onChain([]), milestones: [{ description: "close", amount: 1n, receiver: funder, evidence: "", flags: {} }] },
};
const refused = { code: "ESCROW", message: REFUSED_MESSAGE };

describe("TrustlessWorkAdapter (v1)", () => {
  it("throws ESCROW when send-transaction reports FAILED; the provider's message stays in the details, which never reach the browser", async () => {
    const a = adapter(() => ({ status: 200, body: { status: "FAILED", message: "tx_bad_seq" } }));
    await expect(a.submit(unsignedXdr())).rejects.toMatchObject({
      code: "ESCROW",
      message: "the network rejected the transaction; nothing was changed",
      details: { reason: "tx_bad_seq" },
    });
  });

  it("returns the locally derived hash, not anything from the body", async () => {
    const xdr = unsignedXdr();
    const a = adapter(() => ({ status: 200, body: { status: "SUCCESS", txHash: "f".repeat(64), contractId: "C9" } }));
    const res = await a.submit(xdr);
    expect(res.txHash).toBe(TransactionBuilder.fromXDR(xdr, Networks.TESTNET).hash().toString("hex"));
    expect(res.contractId).toBe("C9");
  });

  it("deploys with approver = serviceProvider = ops and the funder as sole release signer", async () => {
    let sent: Record<string, unknown> = {};
    const a = adapter((url, init) => {
      expect(url).toBe("https://tw.test/deployer/multi-release");
      sent = body(init);
      return { status: 200, body: { unsignedTransaction: envelopeFor(deployCall, { readWrite: [CONTRACT] }) } };
    });
    const built = await a.buildDeploy({
      engagementId: "camp-1",
      title: "T",
      description: "D",
      signer: funder,
      roles: { funder, platformAdmin: admin.publicKey(), platformOps: ops.publicKey(), disputeResolver: resolver },
      closeMilestone: { description: "close", amount: "0.0000001" },
    });
    expect(sent["roles"]).toEqual({
      approver: ops.publicKey(),
      serviceProvider: ops.publicKey(),
      releaseSigner: funder,
      platformAddress: admin.publicKey(),
      disputeResolver: resolver,
    });
    expect(sent["milestones"]).toEqual([{ description: "close", amount: 0.0000001, receiver: funder }]);
    // The contract the deploy creates is read from the transaction itself.
    expect(built.contractId).toBe(CONTRACT);
  });

  it("appends milestones by echoing the escrow as the ledger holds it, without asking TW for it", async () => {
    let update: Record<string, unknown> = {};
    const a = adapter((url, init) => {
      if (url.includes("/helper/get-escrow-by-contract-ids")) throw new Error("the append must not rest on TW's read");
      if (url.endsWith("/escrow/multi-release/update-escrow")) {
        update = body(init);
        return { status: 200, body: { unsignedTransaction: envelopeFor(appendS2) } };
      }
      if (url.endsWith("/helper/send-transaction")) return { status: 200, body: { status: "SUCCESS" } };
      throw new Error(`unexpected ${url}`);
    });
    await a.appendMilestones(CONTRACT, [{ description: "s2", amount: "1", receiver: C2 }], CAMPAIGN_ROLES);
    const escrow = update["escrow"] as { milestones: unknown[]; roles: unknown; engagementId: string };
    expect(update["signer"]).toBe(admin.publicKey());
    expect(escrow.engagementId).toBe("camp-1");
    expect(escrow.roles).toEqual(escrowRead.roles);
    const unflagged = { approved: false, released: false, disputed: false, resolved: false };
    expect(escrow.milestones).toEqual([
      { description: "close", amount: 0.0000001, receiver: funder, status: "pending", evidence: "", flags: unflagged },
      { description: "s1", amount: 2, receiver: C1, status: "completed", evidence: "https://x.com/a/status/1", flags: { ...unflagged, approved: true, released: true } },
      { description: "s2", amount: 1, receiver: C2 },
    ]);
  });

  it("sends milestoneIndex as a string", async () => {
    let sent: Record<string, unknown> = {};
    const a = adapter((_url, init) => {
      sent = body(init);
      return { status: 200, body: { unsignedTransaction: envelopeFor(release1) } };
    });
    const [u] = await a.buildRelease(CONTRACT, funder, [1]);
    expect(sent).toEqual({ contractId: CONTRACT, releaseSigner: funder, milestoneIndex: "1" });
    expect(u?.milestoneIndex).toBe(1);
  });

  it("maps the read into decimal-string amounts and boolean flags", async () => {
    const a = adapter(() => ({ status: 200, body: [escrowRead] }));
    const s = await a.getEscrow(CONTRACT);
    expect(s.balance).toBe("10.5");
    expect(s.roles).toEqual({
      funder,
      releaseSigner: funder,
      approver: ops.publicKey(),
      platformAdmin: admin.publicKey(),
      platformOps: ops.publicKey(),
      disputeResolver: resolver,
    });
    expect(s.milestones[0]).toMatchObject({ index: 0, amount: "0.0000001", approved: false, released: false, disputed: false, resolved: false });
    expect(s.milestones[1]).toMatchObject({ index: 1, amount: "2", status: "completed", approved: true, released: true });
  });

  it("derives the funder from milestone 0's receiver, not from the release signer", async () => {
    const founder = Keypair.random().publicKey();
    const read = { ...escrowRead, roles: { ...escrowRead.roles, releaseSigner: founder } };
    const s = await adapter(() => ({ status: 200, body: [read] })).getEscrow(CONTRACT);
    expect(s.roles.funder).toBe(funder);
    expect(s.roles.releaseSigner).toBe(founder);
  });

  it("refuses a read without a balance instead of taking it for an empty escrow", async () => {
    const read: Partial<typeof escrowRead> = { ...escrowRead };
    delete read.balance;
    await expect(adapter(() => ({ status: 200, body: [read] })).getEscrow(CONTRACT)).rejects.toMatchObject({
      code: "ESCROW",
      message: "escrow read has no balance",
    });
  });
});

describe("role separation and platform keys at deploy", () => {
  const roles = { funder, platformAdmin: admin.publicKey(), platformOps: ops.publicKey(), disputeResolver: resolver };
  const deploy = (r: Partial<typeof roles> & { releaseSigner?: string; approver?: string }) =>
    adapter(noCalls).buildDeploy({
      engagementId: "camp-1",
      title: "T",
      description: "D",
      signer: funder,
      roles: { ...roles, ...r },
      closeMilestone: { description: "close", amount: "0.0000001" },
    });

  it.each([
    ["the resolver is the ops key", { disputeResolver: ops.publicKey() }, /disputeResolver must not hold any other role/],
    ["the resolver is the admin key", { disputeResolver: admin.publicKey() }, /disputeResolver must not hold any other role/],
    ["the resolver is the funder", { disputeResolver: funder }, /disputeResolver must not hold any other role/],
    ["the release signer is the ops key", { releaseSigner: ops.publicKey() }, /releaseSigner must not be a platform key/],
    ["the release signer is the admin key", { releaseSigner: admin.publicKey() }, /releaseSigner must not be a platform key/],
    ["platformAddress is not the configured admin key", { platformAdmin: Keypair.random().publicKey() }, /do not match the configured platform keys/],
    ["serviceProvider is not the configured ops key", { platformOps: Keypair.random().publicKey() }, /do not match the configured platform keys/],
  ])("refuses when %s, before any call", async (_name, r, message) => {
    await expect(deploy(r)).rejects.toMatchObject({ message: expect.stringMatching(message) });
  });
});

describe("the contract a deploy creates", () => {
  it("finds no contract id in a deploy that does not single one out, and refuses an unreadable one", () => {
    expect(deployedContractId(contractCall(funder, DEPLOYER), Networks.TESTNET)).toBeNull();
    expect(deployedContractId(contractCall(funder, DEPLOYER, { readWrite: [CONTRACT, OTHER_CONTRACT] }), Networks.TESTNET)).toBeNull();
    // The deployer's own instance is not the new escrow.
    expect(deployedContractId(contractCall(funder, DEPLOYER, { readWrite: [DEPLOYER, CONTRACT] }), Networks.TESTNET)).toBe(CONTRACT);
    expect(deployedContractId(unsignedXdr(), Networks.TESTNET)).toBeNull();
    expect(() => deployedContractId("AAAA", Networks.TESTNET)).toThrow(/unreadable/);
  });
});

describe("appending milestones", () => {
  /** Reads succeed; any write fails the test. */
  const readOnly = (read: unknown): Handler => (url) => {
    if (url.includes("/helper/get-escrow-by-contract-ids")) return { status: 200, body: [read] };
    throw new Error(`unexpected call to ${url}`);
  };

  it("refuses the dispute resolver as a receiver before building anything", async () => {
    await expect(adapter(readOnly(escrowRead)).appendMilestones(CONTRACT, [{ description: "s2", amount: "1", receiver: resolver }], CAMPAIGN_ROLES)).rejects.toMatchObject({
      code: "VALIDATION",
      message: "receiver cannot be the dispute resolver",
    });
  });

  it("refuses more than 50 milestones before building anything", async () => {
    const many = Array.from({ length: 49 }, (_, i) => ({ description: `s${i}`, amount: "1", receiver: Keypair.random().publicKey() }));
    await expect(adapter(readOnly(escrowRead)).appendMilestones(CONTRACT, many, CAMPAIGN_ROLES)).rejects.toMatchObject({ message: "escrow cannot exceed 50 milestones" });
  });

  it("refuses an escrow whose platformAddress on the ledger is not the configured admin key", async () => {
    const ledger = onLedger({ roles: { ...LEDGER.roles, platformAdmin: Keypair.random().publicKey() } });
    await expect(adapter(readOnly(escrowRead), undefined, undefined, ledger).appendMilestones(CONTRACT, [{ description: "s2", amount: "1", receiver: C2 }], CAMPAIGN_ROLES)).rejects.toMatchObject({
      code: "ESCROW",
      message: expect.stringMatching(/platformAddress is not the configured platform admin key/),
    });
  });
});

describe("server keys never sign a provider transaction blindly", () => {
  /** A provider that answers every build with `envelope` and fails the test if anything is sent. */
  const building = (envelope: string): Handler => (url) => {
    if (url.includes("/helper/get-escrow-by-contract-ids")) return { status: 200, body: [escrowRead] };
    if (url.endsWith("/helper/send-transaction")) throw new Error("a refused transaction was sent");
    return { status: 200, body: { unsignedTransaction: envelope } };
  };

  const cases: Array<[string, (call: EscrowCall) => string]> = [
    ["another source account", (call) => envelopeFor(call, { source: Keypair.random().publicKey() })],
    ["a second operation", (call) => envelopeFor(call, { extraOp: true })],
    ["a classic operation", (call) => unsignedFrom(call.source)],
    ["a call to another contract", (call) => envelopeFor(call, { contract: OTHER_CONTRACT })],
    ["another function", (call) => envelopeFor(call, { fn: "release_milestone_funds" })],
    ["an operation with another source", (call) => envelopeFor(call, { opSource: Keypair.random().publicKey() })],
    ["a fee over the cap", (call) => envelopeFor(call, { fee: "20000001" })],
    ["no expiry", (call) => envelopeFor(call, { maxTime: 0 })],
    ["another milestone index", (call) => envelopeFor(call.kind === "approve" || call.kind === "mark_delivered" ? { ...call, index: 2 } : call, call.kind === "append_milestones" ? { fn: "update_escrow" } : {})],
  ];

  it.each(cases)("append refuses %s", async (_name, envelope) => {
    const call = _name === "another milestone index" ? { ...appendS2, escrow: onChain([{ description: "s2", amount: 10_000_001n, receiver: C2 }]) } : appendS2;
    await expect(adapter(building(envelope(call))).appendMilestones(CONTRACT, [{ description: "s2", amount: "1", receiver: C2 }], CAMPAIGN_ROLES)).rejects.toMatchObject(refused);
  });

  it.each(cases)("mark delivered refuses %s", async (_name, envelope) => {
    await expect(adapter(building(envelope(deliver1))).markDelivered(CONTRACT, [{ index: 1, evidence: "https://x.com/a/status/1" }])).rejects.toMatchObject(refused);
  });

  it.each(cases)("approve refuses %s", async (_name, envelope) => {
    await expect(adapter(building(envelope(approve1))).approveMilestones(CONTRACT, [1])).rejects.toMatchObject(refused);
  });

  it.each([
    ["an altered existing milestone", onChain([{ description: "s2", amount: 10_000_000n, receiver: C2 }]).milestones.map((m, i) => (i === 1 ? { ...m, receiver: C2 } : m))],
    ["an extra milestone", [...onChain([{ description: "s2", amount: 10_000_000n, receiver: C2 }]).milestones, { description: "s3", amount: 1n, receiver: C2, flags: {} }]],
    ["the appended milestone paying someone else", onChain([{ description: "s2", amount: 10_000_000n, receiver: C1 }]).milestones],
  ])("append refuses %s", async (_name, milestones) => {
    const tampered = envelopeFor({ ...appendS2, escrow: { ...onChain([]), milestones } } as EscrowCall);
    await expect(adapter(building(tampered)).appendMilestones(CONTRACT, [{ description: "s2", amount: "1", receiver: C2 }], CAMPAIGN_ROLES)).rejects.toMatchObject(refused);
  });

  it.each([
    ["the exact stroops", 5_700_000n, true],
    ["one stroop under, as a truncating conversion of 0.57 * 10^7 gives", 5_699_999n, true],
    ["one stroop over", 5_700_001n, false],
  ])("append of a 0.57 USDC milestone built with %s: accepted %s", async (_name, stroops, ok) => {
    let sent = 0;
    const envelope = envelopeFor({ ...appendS2, escrow: onChain([{ description: "s2", amount: stroops, receiver: C2 }]) } as EscrowCall);
    const a = adapter((url) => {
      if (url.includes("/helper/get-escrow-by-contract-ids")) return { status: 200, body: [escrowRead] };
      if (url.endsWith("/helper/send-transaction")) return (sent += 1), { status: 200, body: { status: "SUCCESS" } };
      return { status: 200, body: { unsignedTransaction: envelope } };
    });
    const appended = a.appendMilestones(CONTRACT, [{ description: "s2", amount: "0.57", receiver: C2 }], CAMPAIGN_ROLES);
    if (ok) await expect(appended).resolves.toBeTruthy();
    else await expect(appended).rejects.toMatchObject(refused);
    expect(sent).toBe(ok ? 1 : 0);
  });

  it("cuts a long description by code points, the same in the request and in what the guard expects", async () => {
    const long = "😀".repeat(600);
    const cut = "😀".repeat(500);
    let asked = "";
    const envelope = envelopeFor({ ...appendS2, escrow: onChain([{ description: cut, amount: 10_000_000n, receiver: C2 }]) } as EscrowCall);
    const a = adapter((url, init) => {
      if (url.endsWith("/helper/send-transaction")) return { status: 200, body: { status: "SUCCESS" } };
      const milestones = (body(init)["escrow"] as { milestones: Array<{ description: string }> }).milestones;
      asked = milestones[milestones.length - 1]?.description ?? "";
      return { status: 200, body: { unsignedTransaction: envelope } };
    });
    await expect(a.appendMilestones(CONTRACT, [{ description: long, amount: "1", receiver: C2 }], CAMPAIGN_ROLES)).resolves.toBeTruthy();
    expect(asked).toBe(cut);
  });

  it("the admin key does not sign what is built for the ops key", async () => {
    await expect(adapter(building(envelopeFor(appendS2, { source: ops.publicKey() }))).appendMilestones(CONTRACT, [{ description: "s2", amount: "1", receiver: C2 }], CAMPAIGN_ROLES)).rejects.toMatchObject(refused);
  });

  it("signs and sends one call on this escrow from its own key", async () => {
    let sent = 0;
    const a = adapter((url) => {
      if (url.endsWith("/helper/send-transaction")) {
        sent += 1;
        return { status: 200, body: { status: "SUCCESS" } };
      }
      return { status: 200, body: { unsignedTransaction: envelopeFor(approve1) } };
    });
    await expect(a.approveMilestones(CONTRACT, [1])).resolves.toHaveLength(1);
    expect(sent).toBe(1);
  });
});

describe("wallet transactions are read before they are handed out", () => {
  /** A provider that answers every build with `envelope`. */
  const answering = (envelope: string): Handler => (url) => {
    if (url.includes("/helper/get-escrow-by-contract-ids")) return { status: 200, body: [escrowRead] };
    return { status: 200, body: { unsignedTransaction: envelope } };
  };
  const roles = { funder, platformAdmin: admin.publicKey(), platformOps: ops.publicKey(), disputeResolver: resolver };
  const deployInput = { engagementId: "camp-1", title: "T", description: "D", signer: funder, roles, closeMilestone: { description: "close", amount: "0.0000001" } };

  const builds: Array<[string, EscrowCall, (a: TrustlessWorkAdapter) => Promise<unknown>]> = [
    ["deploy", deployCall, (a) => a.buildDeploy(deployInput)],
    ["fund", fund100, (a) => a.buildFund(CONTRACT, funder, "100", CAMPAIGN_ROLES)],
    ["release", release1, (a) => a.buildRelease(CONTRACT, funder, [1])],
    ["dispute", dispute0, (a) => a.buildDispute(CONTRACT, funder, [0])],
    ["withdraw remaining", withdraw, (a) => a.buildWithdrawRemaining(CONTRACT, resolver, [{ address: funder, amount: "10.5" }])],
  ];

  it.each(builds)("%s: hands out the transaction built for the request", async (_name, call, build) => {
    await expect(build(adapter(answering(envelopeFor(call, {}, USDC))))).resolves.toBeTruthy();
  });

  const tampers: Array<[string, Tamper]> = [
    ["another contract", { contract: OTHER_CONTRACT }],
    ["another function", { fn: "update_escrow" }],
    ["another source", { source: Keypair.random().publicKey() }],
    ["a second operation", { extraOp: true }],
  ];
  it.each(builds.flatMap(([name, call, build]) => tampers.map(([t, tamper]) => [`${name}: ${t}`, call, build, tamper] as const)))(
    "%s is refused and nothing is returned",
    async (_name, call, build, tamper) => {
      await expect(build(adapter(answering(envelopeFor(call, tamper, USDC))))).rejects.toMatchObject(refused);
    },
  );

  it.each([
    ["fund: another amount", { ...fund100, amount: 1_000_000_001n }, (a: TrustlessWorkAdapter) => a.buildFund(CONTRACT, funder, "100", CAMPAIGN_ROLES)],
    ["release: another milestone", { ...release1, index: 2 }, (a: TrustlessWorkAdapter) => a.buildRelease(CONTRACT, funder, [1])],
    ["dispute: another milestone", { ...dispute0, index: 1 }, (a: TrustlessWorkAdapter) => a.buildDispute(CONTRACT, funder, [0])],
    ["withdraw: another receiver", { ...withdraw, distributions: [{ address: C1, amount: 105_000_000n }] }, (a: TrustlessWorkAdapter) => a.buildWithdrawRemaining(CONTRACT, resolver, [{ address: funder, amount: "10.5" }])],
  ] as const)("%s is refused", async (_name, built, build) => {
    await expect(build(adapter(answering(envelopeFor(built as EscrowCall, {}, USDC))))).rejects.toMatchObject(refused);
  });

  it.each([
    ["the exact stroops", 4_100_000n, true],
    ["one stroop under, as a truncating conversion of 0.41 * 10^7 gives", 4_099_999n, true],
    ["two stroops under", 4_099_998n, false],
    ["one stroop over", 4_100_001n, false],
  ])("fund of 0.41 USDC built with %s: accepted %s", async (_name, stroops, ok) => {
    const built = adapter(answering(envelopeFor({ ...fund100, amount: stroops } as EscrowCall, {}, USDC))).buildFund(CONTRACT, funder, "0.41", CAMPAIGN_ROLES);
    if (ok) await expect(built).resolves.toBeTruthy();
    else await expect(built).rejects.toMatchObject(refused);
  });

  it("refuses to deploy without a pinned deployer, before asking the provider", async () => {
    await expect(adapter(noCalls, undefined, null).buildDeploy(deployInput)).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/no Trustless Work deployer is pinned/) });
  });

  it("refuses a deploy through another factory or of other escrow code", async () => {
    const otherFactory = envelopeFor({ ...deployCall, deployer: { contractId: OTHER_CONTRACT, wasmHash: WASM } } as EscrowCall);
    await expect(adapter(answering(otherFactory)).buildDeploy(deployInput)).rejects.toMatchObject(refused);
    const otherCode = envelopeFor({ ...deployCall, deployer: { contractId: DEPLOYER, wasmHash: "cd".repeat(32) } } as EscrowCall);
    await expect(adapter(answering(otherCode)).buildDeploy(deployInput)).rejects.toMatchObject(refused);
  });
});

describe("expected roles come from the campaign, not from what Trustless Work reads back", () => {
  /** TW answers every read with `read` and every build with `envelope`; the ledger holds `ledger`. */
  const sending = (read: unknown, envelope: string, ledger: OnChainEscrow = LEDGER): { a: TrustlessWorkAdapter; sent: () => number } => {
    let sent = 0;
    const a = adapter(
      (url) => {
        if (url.includes("/helper/get-escrow-by-contract-ids")) return { status: 200, body: [read] };
        if (url.endsWith("/helper/send-transaction")) return (sent += 1), { status: 200, body: { status: "SUCCESS" } };
        return { status: 200, body: { unsignedTransaction: envelope } };
      },
      undefined,
      undefined,
      ledger,
    );
    return { a, sent: () => sent };
  };
  const s2 = [{ description: "s2", amount: "1", receiver: C2 }];

  it("append: refuses an update moving the release signer, even when TW's read and the ledger agree with it", async () => {
    const read = { ...escrowRead, roles: { ...escrowRead.roles, releaseSigner: C1 } };
    const moved = envelopeFor({ ...appendS2, escrow: { ...onChain([{ description: "s2", amount: 10_000_000n, receiver: C2 }]), roles: { ...chainRoles, release_signer: C1 } } } as EscrowCall);
    const { a, sent } = sending(read, moved, onLedger({ roles: { ...LEDGER.roles, releaseSigner: C1 } }));
    await expect(a.appendMilestones(CONTRACT, s2, CAMPAIGN_ROLES)).rejects.toMatchObject(refused);
    expect(sent()).toBe(0);
  });

  it("append: refuses when the campaign names another dispute resolver than the update carries", async () => {
    const { a, sent } = sending(escrowRead, envelopeFor(appendS2));
    await expect(a.appendMilestones(CONTRACT, s2, { ...CAMPAIGN_ROLES, disputeResolver: C1 })).rejects.toMatchObject(refused);
    expect(sent()).toBe(0);
  });

  it("append: an existing milestone TW's read misreports does not change what is expected", async () => {
    // TW claims milestone 1 pays C2; the ledger says C1, and so must the update.
    const lying = { ...escrowRead, milestones: [escrowRead.milestones[0], { ...escrowRead.milestones[1], receiver: C2 }] };
    const base = onChain([{ description: "s2", amount: 10_000_000n, receiver: C2 }]);
    const followed = { ...base, milestones: base.milestones.map((m, i) => (i === 1 ? { ...m, receiver: C2 } : m)) };
    const misled = sending(lying, envelopeFor({ ...appendS2, escrow: followed } as EscrowCall));
    await expect(misled.a.appendMilestones(CONTRACT, s2, CAMPAIGN_ROLES)).rejects.toMatchObject(refused);
    expect(misled.sent()).toBe(0);
    const honest = sending(lying, envelopeFor(appendS2));
    await expect(honest.a.appendMilestones(CONTRACT, s2, CAMPAIGN_ROLES)).resolves.toBeTruthy();
  });

  it.each([
    ["as it is on chain", 4_099_999n, true],
    ["as TW converts the echoed 0.4099999", 4_099_998n, true],
    ["two stroops off", 4_099_997n, false],
  ])("append: an existing milestone that landed as 4099999 stroops, echoed %s, accepted %s", async (_name, echoed, ok) => {
    const ledger = onLedger({ milestones: LEDGER.milestones.map((m) => (m.index === 1 ? { ...m, amount: "0.4099999" } : m)) });
    const base = onChain([{ description: "s2", amount: 10_000_000n, receiver: C2 }]);
    const escrow = { ...base, milestones: base.milestones.map((m, i) => (i === 1 ? { ...m, amount: echoed } : m)) };
    const { a, sent } = sending(escrowRead, envelopeFor({ ...appendS2, escrow } as EscrowCall), ledger);
    const appended = a.appendMilestones(CONTRACT, s2, CAMPAIGN_ROLES);
    if (ok) await expect(appended).resolves.toBeTruthy();
    else await expect(appended).rejects.toMatchObject(refused);
    expect(sent()).toBe(ok ? 1 : 0);
  });

  it("fund: refuses an expected escrow naming another resolver, and a campaign whose roles the escrow does not hold", async () => {
    const otherResolver = envelopeFor({ ...fund100, roles: { ...chainRoles, dispute_resolver: C1 } } as EscrowCall, {}, USDC);
    const answering = (envelope: string): Handler => (url) =>
      url.includes("/helper/get-escrow-by-contract-ids") ? { status: 200, body: [escrowRead] } : { status: 200, body: { unsignedTransaction: envelope } };
    await expect(adapter(answering(otherResolver)).buildFund(CONTRACT, funder, "100", CAMPAIGN_ROLES)).rejects.toMatchObject(refused);
    await expect(adapter(answering(envelopeFor(fund100, {}, USDC))).buildFund(CONTRACT, funder, "100", { ...CAMPAIGN_ROLES, releaseSigner: C1 })).rejects.toMatchObject(refused);
  });
});

describe("argument shapes follow the code the escrow itself runs on chain", () => {
  const answering = (envelope: string): Handler => () => ({ status: 200, body: { unsignedTransaction: envelope } });
  // The deploy pin says testnet code: only the escrow's own instance decides.
  const onMainnet = (envelope: string) => adapter(answering(envelope), undefined, undefined, onLedger({ wasmHash: MAINNET_CODE }));

  it("mainnet code: hands out release and withdraw built without the fee account, refuses them built with it", async () => {
    await expect(onMainnet(envelopeFor(release1, {}, USDC, MAINNET_CODE)).buildRelease(CONTRACT, funder, [1])).resolves.toHaveLength(1);
    await expect(onMainnet(envelopeFor(release1, {}, USDC, TESTNET_CODE)).buildRelease(CONTRACT, funder, [1])).rejects.toMatchObject(refused);
    const distributions = [{ address: funder, amount: "10.5" }];
    await expect(onMainnet(envelopeFor(withdraw, {}, USDC, MAINNET_CODE)).buildWithdrawRemaining(CONTRACT, resolver, distributions)).resolves.toBeTruthy();
    await expect(onMainnet(envelopeFor(withdraw, {}, USDC, TESTNET_CODE)).buildWithdrawRemaining(CONTRACT, resolver, distributions)).rejects.toMatchObject(refused);
  });

  it("testnet code: refuses a release built without the fee account", async () => {
    await expect(adapter(answering(envelopeFor(release1, {}, USDC, MAINNET_CODE))).buildRelease(CONTRACT, funder, [1])).rejects.toMatchObject(refused);
  });

  it("an escrow running code the app has no shapes for gets nothing handed out", async () => {
    await expect(adapter(answering(envelopeFor(release1)), undefined, undefined, onLedger({ wasmHash: "cd".repeat(32) })).buildRelease(CONTRACT, funder, [1])).rejects.toMatchObject(refused);
  });

  it("needs no deploy pin for an escrow that exists, and reads each escrow's code once", async () => {
    let reads = 0;
    const ledger: EscrowChainReader = async (id) => ((reads += 1), { ...LEDGER, contractId: id });
    const a = adapter(answering(envelopeFor(release1)), undefined, null, ledger);
    await expect(a.buildRelease(CONTRACT, funder, [1])).resolves.toHaveLength(1);
    await expect(a.buildRelease(CONTRACT, funder, [1])).resolves.toHaveLength(1);
    expect(reads).toBe(1);
  });

  it("refuses a ledger read that answers for another escrow", async () => {
    const a = adapter(answering(envelopeFor(release1)), undefined, undefined, async () => ({ ...LEDGER, contractId: OTHER_CONTRACT }));
    await expect(a.buildRelease(CONTRACT, funder, [1])).rejects.toMatchObject({ code: "ESCROW", message: expect.stringMatching(/another escrow/) });
  });
});

describe("funding only an escrow this deployment configured, as the ledger holds it", () => {
  const funded = envelopeFor(fund100, {}, USDC);
  const funding = (ledger: OnChainEscrow) =>
    adapter(
      (url) => {
        if (url.endsWith("/escrow/multi-release/fund-escrow")) return { status: 200, body: { unsignedTransaction: funded } };
        throw new Error(`unexpected call to ${url}`);
      },
      undefined,
      undefined,
      ledger,
    ).buildFund(CONTRACT, funder, "100", CAMPAIGN_ROLES);

  it("builds the fund for the configured roles, USDC and no fee, without asking TW for the escrow", async () => {
    await expect(funding(LEDGER)).resolves.toEqual({ unsignedXdr: funded });
  });

  it.each([
    ["platformAddress", { roles: { ...LEDGER.roles, platformAdmin: Keypair.random().publicKey() } }],
    ["serviceProvider", { roles: { ...LEDGER.roles, platformOps: Keypair.random().publicKey() } }],
    ["approver", { roles: { ...LEDGER.roles, approver: funder } }],
    ["trustline", { token: OTHER_CONTRACT }],
    ["platformFee", { platformFee: 1 }],
  ] as const)("refuses an escrow with another %s, before building", async (field, change) => {
    await expect(funding(onLedger(change))).rejects.toMatchObject({ code: "ESCROW", details: { fields: [field] } });
  });
});

describe("transaction landed", () => {
  it("asks the injected reader", async () => {
    const asked: string[] = [];
    const a = adapter(noCalls, async (h) => {
      asked.push(h);
      return h === "f".repeat(64);
    });
    await expect(a.txSucceeded("f".repeat(64))).resolves.toBe(true);
    await expect(a.txSucceeded("e".repeat(64))).resolves.toBe(false);
    expect(asked).toEqual(["f".repeat(64), "e".repeat(64)]);
  });

  it("refuses to answer without a reader", async () => {
    await expect(adapter(noCalls).txSucceeded("f".repeat(64))).rejects.toMatchObject({ code: "ESCROW" });
  });
});

describe("Horizon's record of a transaction", () => {
  const HASH = "c".repeat(64);
  const reader = (handler: Handler) => horizonTxLanded("https://horizon.test", { fetchImpl: fakeFetch(handler), retryMs: 0 });

  it("is true only for a transaction Horizon reports as successful", async () => {
    await expect(reader(() => ({ status: 200, body: { successful: true } }))(HASH)).resolves.toBe(true);
    await expect(reader(() => ({ status: 200, body: { successful: false } }))(HASH)).resolves.toBe(false);
  });

  it("asks again after a 404 before it answers false", async () => {
    let asked = 0;
    const r = reader((url) => {
      expect(url).toBe(`https://horizon.test/transactions/${HASH}`);
      asked += 1;
      return asked < 3 ? { status: 404, body: {} } : { status: 200, body: { successful: true } };
    });
    await expect(r(HASH)).resolves.toBe(true);
    asked = 0;
    await expect(reader(() => ((asked += 1), { status: 404, body: {} }))(HASH)).resolves.toBe(false);
    // About 15 s of Horizon lag before a landed op could be taken for one that never landed.
    expect(asked).toBe(10);
  });

  it("asks under one slash when Horizon is configured with a trailing one", async () => {
    const r = horizonTxLanded("https://horizon.test/", {
      fetchImpl: fakeFetch((url) => {
        expect(url).toBe(`https://horizon.test/transactions/${HASH}`);
        return { status: 200, body: { successful: true } };
      }),
      retryMs: 0,
    });
    await expect(r(HASH)).resolves.toBe(true);
  });

  it("throws on an answer it cannot read, and asks nothing for a malformed hash", async () => {
    await expect(reader(() => ({ status: 503, body: {} }))(HASH)).rejects.toMatchObject({ code: "ESCROW" });
    await expect(reader(() => ({ status: 200, body: { nope: 1 } }))(HASH)).rejects.toMatchObject({ code: "ESCROW" });
    await expect(reader(noCalls)("not-a-hash")).resolves.toBe(false);
  });
});
