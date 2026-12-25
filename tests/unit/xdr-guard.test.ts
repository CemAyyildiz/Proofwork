import { Account, Address, Asset, FeeBumpTransaction, Keypair, Memo, nativeToScVal, Networks, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ESCROW_FUNCTIONS, type EscrowCall, type ExpectedEscrow, guardEscrowXdr, REFUSED_MESSAGE } from "@/escrow/xdr-guard";
import { argsFor, contractOf, envelopeFor, escrowVal, invocation, MAINNET_CODE, sourceAuth, struct, type Tamper, TESTNET_CODE } from "./tw-envelopes";

const funder = Keypair.random().publicKey();
const admin = Keypair.random().publicKey();
const ops = Keypair.random().publicKey();
const resolver = Keypair.random().publicKey();
const contributor = Keypair.random().publicKey();
const ESCROW = StrKey.encodeContract(Buffer.alloc(32, 1));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 2));
const DEPLOYER = { contractId: StrKey.encodeContract(Buffer.alloc(32, 3)), wasmHash: TESTNET_CODE };
const MAINNET_DEPLOYER = { contractId: StrKey.encodeContract(Buffer.alloc(32, 4)), wasmHash: MAINNET_CODE };
const USDC = new Asset("USDC", Keypair.random().publicKey()).contractId(Networks.TESTNET);

const roles = { approver: ops, service_provider: ops, platform: admin, release_signer: funder, dispute_resolver: resolver };

const deployed: ExpectedEscrow = {
  engagementId: "camp-1",
  title: "T",
  description: "D",
  roles,
  platformFee: 0,
  receiverMemo: 0,
  trustline: USDC,
  milestones: [{ description: "campaign close · camp-1", amount: 1n, receiver: funder, evidence: "", flags: {} }],
};

const appended: ExpectedEscrow = {
  ...deployed,
  milestones: [
    { description: "campaign close · camp-1", amount: 1n, receiver: funder, status: "pending", evidence: "", flags: {} },
    { description: "s1 https://x.com/a/status/1", amount: 20_000_000n, receiver: contributor, status: "approved", evidence: "https://x.com/a/status/1", flags: { approved: true } },
  ],
};

/** One valid request per kind of operation the adapter builds. */
const calls: Record<EscrowCall["kind"], EscrowCall> = {
  deploy: { kind: "deploy", source: funder, deployer: DEPLOYER, escrow: deployed },
  fund: { kind: "fund", source: funder, contractId: ESCROW, amount: 70_000_000n, token: USDC, roles },
  append_milestones: { kind: "append_milestones", source: admin, contractId: ESCROW, escrow: appended },
  mark_delivered: { kind: "mark_delivered", source: ops, contractId: ESCROW, index: 1, status: "completed", evidence: "https://x.com/a/status/1" },
  approve: { kind: "approve", source: ops, contractId: ESCROW, index: 1 },
  release: { kind: "release", source: funder, contractId: ESCROW, index: 1 },
  dispute: { kind: "dispute", source: funder, contractId: ESCROW, index: 0 },
  resolve: { kind: "resolve", source: resolver, contractId: ESCROW, index: 0, distributions: [{ address: funder, amount: 5n }] },
  withdraw_remaining: { kind: "withdraw_remaining", source: resolver, contractId: ESCROW, distributions: [{ address: funder, amount: 10_000_000n }] },
};
const kinds = Object.keys(calls) as Array<EscrowCall["kind"]>;

const guard =
  (call: EscrowCall, t: Tamper = {}, code: string = TESTNET_CODE) =>
  () =>
    guardEscrowXdr(envelopeFor(call, t, USDC, code), Networks.TESTNET, call, code);

/** The same request on the mainnet escrow code: only a deploy names its code. */
const onMainnet = (call: EscrowCall): EscrowCall => (call.kind === "deploy" ? { ...call, deployer: MAINNET_DEPLOYER } : call);
const refused = { code: "ESCROW", message: REFUSED_MESSAGE };

/** The check the guard logged for its last refusal. */
function loggedCheck(spy: ReturnType<typeof vi.spyOn>): string | undefined {
  const line = spy.mock.calls.map((c: unknown[]) => String(c[0])).find((l: string) => l.includes("escrow transaction refused"));
  return line ? (JSON.parse(line) as { check?: string }).check : undefined;
}

/** Replace argument `i` with what `f` makes of it. */
const at = (i: number, f: (v: xdr.ScVal) => xdr.ScVal) => (args: xdr.ScVal[]) => args.map((a, j) => (j === i ? f(a) : a));

describe("guardEscrowXdr", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(kinds)("passes the transaction TW builds for %s", (kind) => {
    const call = calls[kind];
    const tx = guard(call)();
    expect(tx.source).toBe(call.source);
  });

  it.each(kinds)("%s: refuses a call on another contract", (kind) => {
    expect(guard(calls[kind], { contract: OTHER })).toThrow(expect.objectContaining(refused));
  });

  it.each(kinds)("%s: refuses another function, also when no authorization names it", (kind) => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const fn = kind === "release" ? "withdraw_remaining_funds" : "release_milestone_funds";
    expect(guard(calls[kind], { fn })).toThrow(expect.objectContaining(refused));
    expect(guard(calls[kind], { fn, auth: () => [] })).toThrow(expect.objectContaining(refused));
    expect(loggedCheck(spy)).toBe("function");
  });

  it.each(kinds)("%s: refuses a second operation", (kind) => {
    expect(guard(calls[kind], { extraOp: true })).toThrow(expect.objectContaining(refused));
  });

  it.each(kinds)("%s: refuses another source account, and an operation with another source", (kind) => {
    expect(guard(calls[kind], { source: Keypair.random().publicKey() })).toThrow(expect.objectContaining(refused));
    expect(guard(calls[kind], { opSource: Keypair.random().publicKey() })).toThrow(expect.objectContaining(refused));
  });

  it("the fee cap grows with the milestones of the escrow, and a fee over it gets its own message", () => {
    const at = (call: EscrowCall, lines: number, fee: string) => () =>
      guardEscrowXdr(envelopeFor(call, { fee }, USDC), Networks.TESTNET, call, TESTNET_CODE, { lines });
    // 2 XLM and 0.2 more for each milestone: a release that must restore an archived escrow of ten bids about 2.5.
    expect(at(calls.release, 10, "40000000")).not.toThrow();
    expect(at(calls.release, 10, "40000001")).toThrow(
      expect.objectContaining({ code: "ESCROW", message: "the network fee of this transaction would be up to 4.0000001 XLM, more than the 4 XLM this app accepts. Nothing was signed or sent." }),
    );
    expect(at(calls.release, 1, "25000000")).toThrow(expect.objectContaining({ message: expect.stringMatching(/more than the 2.2 XLM/) }));
    // A deploy or an append says itself how many milestones the escrow will hold.
    const long: EscrowCall = {
      ...calls.append_milestones,
      escrow: { ...appended, milestones: [...appended.milestones, ...Array.from({ length: 48 }, (_, i) => ({ description: `s${i + 2} x`, amount: 1n, receiver: contributor, flags: {} }))] },
    } as EscrowCall;
    expect(guard(long, { fee: "120000000" })).not.toThrow();
    expect(guard(long, { fee: "120000001" })).toThrow(expect.objectContaining({ code: "ESCROW" }));
    expect(guard(calls.deploy, { fee: "22000001" })).toThrow(expect.objectContaining({ code: "ESCROW" }));
  });

  it.each(kinds)("%s: refuses a fee over the cap for one milestone, and takes one at it", (kind) => {
    const lines = kind === "append_milestones" ? 2n : 1n;
    const cap = 20_000_000n + 2_000_000n * lines;
    expect(guard(calls[kind], { fee: String(cap + 1n) })).toThrow(expect.objectContaining({ code: "ESCROW" }));
    expect(guard(calls[kind], { fee: String(cap) })).not.toThrow();
  });

  /** The approve envelope with CAP-21 conditions beside its time bounds; every one not named is empty. */
  function conditioned(change: Partial<ConstructorParameters<typeof xdr.PreconditionsV2>[0]>): string {
    const envelope = TransactionBuilder.fromXDR(envelopeFor(calls.approve), Networks.TESTNET).toEnvelope();
    const tx = envelope.v1().tx();
    const empty = { ledgerBounds: null, minSeqNum: null, minSeqAge: xdr.Uint64.fromString("0"), minSeqLedgerGap: 0, extraSigners: [] };
    tx.cond(xdr.Preconditions.precondV2(new xdr.PreconditionsV2({ timeBounds: tx.cond().timeBounds(), ...empty, ...change })));
    return envelope.toXDR("base64");
  }

  it.each([
    // CAP-21: with a minimum sequence number any higher number is taken, and one at the top ends the account's use as a source.
    ["a minimum sequence number", () => conditioned({ minSeqNum: xdr.Int64.fromString("0") }), "sequence condition"],
    ["a minimum sequence age", () => conditioned({ minSeqAge: xdr.Uint64.fromString("60") }), "sequence condition"],
    ["a minimum sequence ledger gap", () => conditioned({ minSeqLedgerGap: 1 }), "sequence condition"],
    ["ledger bounds", () => conditioned({ ledgerBounds: new xdr.LedgerBounds({ minLedger: 0, maxLedger: 1_000_000 }) }), "ledger bounds"],
    ["an extra signer", () => conditioned({ extraSigners: [xdr.SignerKey.signerKeyTypeHashX(Buffer.alloc(32, 7))] }), "extra signers"],
    ["a memo", () => envelopeFor(calls.approve, { memo: Memo.text("x") }), "memo"],
    ["a start time", () => envelopeFor(calls.approve, { minTime: 1 }), "start time"],
  ] as const)("refuses an envelope with %s", (_name, envelope, what) => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(() => guardEscrowXdr(envelope(), Networks.TESTNET, calls.approve, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    expect(loggedCheck(spy)).toBe(what);
  });

  it("takes an envelope whose extra conditions are all empty", () => {
    expect(() => guardEscrowXdr(conditioned({}), Networks.TESTNET, calls.approve, TESTNET_CODE)).not.toThrow();
  });

  it.each(kinds)("%s: refuses an envelope that never expires or stays valid past 15 minutes", (kind) => {
    const now = Math.floor(Date.now() / 1000);
    expect(guard(calls[kind], { maxTime: 0 })).toThrow(expect.objectContaining(refused));
    expect(guard(calls[kind], { maxTime: now + 15 * 60 + 60 })).toThrow(expect.objectContaining(refused));
    expect(guard(calls[kind], { maxTime: now + 14 * 60 })).not.toThrow();
  });

  it.each(kinds)("%s: refuses an authorization for anything but this call", (kind) => {
    const call = calls[kind];
    const other = (c: EscrowCall, args: xdr.ScVal[]) => [sourceAuth(invocation(contractOf(c), "set_admin", args))];
    expect(guard(call, { auth: other })).toThrow(expect.objectContaining(refused));
    const drain = invocation(USDC, "transfer", argsFor(calls.release).slice(0, 2));
    const extraSub = (c: EscrowCall, args: xdr.ScVal[]) => [sourceAuth(invocation(contractOf(c), ESCROW_FUNCTIONS[c.kind], args, [drain, drain]))];
    expect(guard(call, { auth: extraSub })).toThrow(expect.objectContaining(refused));
  });

  it.each(kinds)("mainnet code: passes the transaction TW builds for %s", (kind) => {
    const call = onMainnet(calls[kind]);
    expect(guard(call, {}, MAINNET_CODE)().source).toBe(call.source);
  });

  it.each(["release", "resolve", "withdraw_remaining"] as const)("%s: refuses the argument shape of the other escrow code", (kind) => {
    const call = calls[kind];
    expect(() => guardEscrowXdr(envelopeFor(call, {}, USDC, MAINNET_CODE), Networks.TESTNET, call, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    expect(() => guardEscrowXdr(envelopeFor(call, {}, USDC, TESTNET_CODE), Networks.TESTNET, call, MAINNET_CODE)).toThrow(expect.objectContaining(refused));
  });

  it("refuses escrow code it has no shapes for, and a deploy of code other than the one operated", () => {
    expect(() => guardEscrowXdr(envelopeFor(calls.approve), Networks.TESTNET, calls.approve, "ab".repeat(32))).toThrow(expect.objectContaining(refused));
    expect(() => guardEscrowXdr(envelopeFor(calls.deploy), Networks.TESTNET, calls.deploy, MAINNET_CODE)).toThrow(expect.objectContaining(refused));
  });

  it("names the op kind and the failed check in the log and in the error's details, never the XDR", () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const xdrText = envelopeFor(calls.release, { contract: OTHER });
    expect(() => guardEscrowXdr(xdrText, Networks.TESTNET, calls.release, TESTNET_CODE)).toThrow(expect.objectContaining({ details: { op: "release", check: "contract" } }));
    expect(loggedCheck(spy)).toBe("contract");
    expect(spy.mock.calls.map((c) => String(c[0])).join("")).not.toContain(xdrText.slice(0, 40));
  });

  it("says that nothing was signed or sent", () => {
    expect(REFUSED_MESSAGE).toMatch(/Nothing was signed or sent\.$/);
  });

  it("refuses an unreadable envelope and a fee-bump envelope", () => {
    expect(() => guardEscrowXdr("AAAA", Networks.TESTNET, calls.approve, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    const inner = TransactionBuilder.fromXDR(envelopeFor(calls.approve), Networks.TESTNET);
    const signer = Keypair.random();
    if (inner instanceof FeeBumpTransaction) throw new Error("expected an inner transaction");
    inner.sign(signer);
    const bump = TransactionBuilder.buildFeeBumpTransaction(Keypair.random(), "200000", inner, Networks.TESTNET).toXDR();
    expect(() => guardEscrowXdr(bump, Networks.TESTNET, calls.approve, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
  });

  it("refuses a classic operation", () => {
    const classic = new TransactionBuilder(new Account(ops, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.manageData({ name: "t", value: "v" }))
      .setTimeout(0)
      .build()
      .toXDR();
    expect(() => guardEscrowXdr(classic, Networks.TESTNET, calls.approve, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
  });

  describe("money and identity in the arguments", () => {
    const amount = (n: bigint) => nativeToScVal(n, { type: "i128" });

    it("fund: refuses another amount, another signer, and a token transfer of another amount", () => {
      expect(guard(calls.fund, { args: at(2, () => amount(70_000_001n)) })).toThrow(expect.objectContaining(refused));
      expect(guard(calls.fund, { args: at(0, () => new Address(Keypair.random().publicKey()).toScVal()) })).toThrow(expect.objectContaining(refused));
      const bigger = (c: EscrowCall, args: xdr.ScVal[]) => [
        sourceAuth(invocation(ESCROW, "fund_escrow", args, [invocation(USDC, "transfer", [addrVal(funder), addrVal(ESCROW), amount(99_000_000n)])])),
      ];
      expect(guard(calls.fund, { auth: bigger })).toThrow(expect.objectContaining(refused));
      const otherToken = (c: EscrowCall, args: xdr.ScVal[]) => [
        sourceAuth(invocation(ESCROW, "fund_escrow", args, [invocation(OTHER, "transfer", [addrVal(funder), addrVal(ESCROW), amount(70_000_000n)])])),
      ];
      expect(guard(calls.fund, { auth: otherToken })).toThrow(expect.objectContaining(refused));
    });

    it.each([
      ["another release signer", { ...roles, release_signer: contributor }],
      ["another dispute resolver", { ...roles, dispute_resolver: contributor }],
      ["another platform key", { ...roles, platform: contributor }],
    ] as const)("fund: refuses an expected escrow naming %s", (_name, other) => {
      const built = envelopeFor({ ...calls.fund, roles: other } as EscrowCall, {}, USDC);
      expect(() => guardEscrowXdr(built, Networks.TESTNET, calls.fund, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    });

    it("fund: refuses an expected escrow on another token", () => {
      const built = envelopeFor({ ...calls.fund, token: OTHER } as EscrowCall, {}, USDC);
      expect(() => guardEscrowXdr(built, Networks.TESTNET, calls.fund, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    });

    it.each(["approve", "release", "dispute", "mark_delivered", "resolve"] as const)("%s: refuses another milestone index", (kind) => {
      const call = calls[kind];
      const other = call.kind === "dispute" || call.kind === "resolve" ? 1 : 2;
      expect(guard({ ...call, index: other } as EscrowCall, {})).not.toThrow();
      expect(() => guardEscrowXdr(envelopeFor({ ...call, index: other } as EscrowCall), Networks.TESTNET, call, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    });

    it("mark delivered: refuses other evidence or status", () => {
      for (const change of [{ evidence: "https://x.com/b/status/2" }, { status: "approved" }]) {
        const built = envelopeFor({ ...calls.mark_delivered, ...change } as EscrowCall);
        expect(() => guardEscrowXdr(built, Networks.TESTNET, calls.mark_delivered, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
      }
    });

    it("withdraw and resolve: refuse another receiver, another amount, or one more receiver", () => {
      for (const call of [calls.withdraw_remaining, calls.resolve]) {
        if (call.kind !== "withdraw_remaining" && call.kind !== "resolve") throw new Error("unexpected kind");
        const [d] = call.distributions;
        if (!d) throw new Error("no distribution");
        for (const ds of [
          [{ address: contributor, amount: d.amount }],
          [{ address: d.address, amount: (d.amount as bigint) + 1n }],
          [d, { address: contributor, amount: 1n }],
        ]) {
          const built = envelopeFor({ ...call, distributions: ds });
          expect(() => guardEscrowXdr(built, Networks.TESTNET, call, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
        }
      }
    });

    it.each(["release", "resolve", "withdraw_remaining"] as const)("%s: refuses a fee account other than the one pinned for the code", (kind) => {
      const pos = kind === "resolve" ? 2 : 1;
      expect(guard(calls[kind], { args: at(pos, () => addrVal(Keypair.random().publicKey())) })).toThrow(expect.objectContaining(refused));
    });

    it("release: refuses another release signer and a contract as the fee account", () => {
      expect(guard(calls.release, { args: at(0, () => addrVal(Keypair.random().publicKey())) })).toThrow(expect.objectContaining(refused));
      expect(guard(calls.release, { args: at(1, () => addrVal(OTHER)) })).toThrow(expect.objectContaining(refused));
    });

    it("mainnet code: refuses another release signer, milestone index, or distribution", () => {
      expect(guard(calls.release, { args: at(0, () => addrVal(Keypair.random().publicKey())) }, MAINNET_CODE)).toThrow(expect.objectContaining(refused));
      expect(guard(calls.release, { args: at(1, () => xdr.ScVal.scvU32(2)) }, MAINNET_CODE)).toThrow(expect.objectContaining(refused));
      const other = envelopeFor({ ...calls.withdraw_remaining, distributions: [{ address: contributor, amount: 10_000_000n }] } as EscrowCall, {}, USDC, MAINNET_CODE);
      expect(() => guardEscrowXdr(other, Networks.TESTNET, calls.withdraw_remaining, MAINNET_CODE)).toThrow(expect.objectContaining(refused));
      const resolveMore = envelopeFor({ ...calls.resolve, distributions: [{ address: funder, amount: 6n }] } as EscrowCall, {}, USDC, MAINNET_CODE);
      expect(() => guardEscrowXdr(resolveMore, Networks.TESTNET, calls.resolve, MAINNET_CODE)).toThrow(expect.objectContaining(refused));
    });

    type WithEscrow = Extract<EscrowCall, { escrow: ExpectedEscrow }>;
    const withEscrow = (call: WithEscrow, escrow: ExpectedEscrow) => envelopeFor({ ...call, escrow });

    it.each([
      ["an altered existing milestone amount", (e: ExpectedEscrow) => ({ ...e, milestones: e.milestones.map((m, i) => (i === 1 ? { ...m, amount: (m.amount as bigint) + 1n } : m)) })],
      ["an existing milestone paying someone else", (e: ExpectedEscrow) => ({ ...e, milestones: e.milestones.map((m, i) => (i === 0 ? { ...m, receiver: contributor } : m)) })],
      ["an existing milestone with other evidence", (e: ExpectedEscrow) => ({ ...e, milestones: e.milestones.map((m, i) => (i === 1 ? { ...m, evidence: "x" } : m)) })],
      ["an existing milestone unapproved", (e: ExpectedEscrow) => ({ ...e, milestones: e.milestones.map((m, i) => (i === 1 ? { ...m, flags: {} } : m)) })],
      ["an extra milestone", (e: ExpectedEscrow) => ({ ...e, milestones: [...e.milestones, { description: "s9 x", amount: 1n, receiver: contributor, flags: {} }] })],
      ["a missing milestone", (e: ExpectedEscrow) => ({ ...e, milestones: e.milestones.slice(0, 1) })],
      ["another release signer", (e: ExpectedEscrow) => ({ ...e, roles: { ...e.roles, release_signer: contributor } })],
      ["another dispute resolver", (e: ExpectedEscrow) => ({ ...e, roles: { ...e.roles, dispute_resolver: contributor } })],
      ["another token", (e: ExpectedEscrow) => ({ ...e, trustline: OTHER })],
      ["a platform fee", (e: ExpectedEscrow) => ({ ...e, platformFee: 100 })],
    ])("append: refuses %s", (_name, change) => {
      expect(() => guardEscrowXdr(withEscrow(calls.append_milestones as WithEscrow, change(appended)), Networks.TESTNET, calls.append_milestones, TESTNET_CODE)).toThrow(
        expect.objectContaining(refused),
      );
    });

    it("append: refuses an appended milestone with another receiver or amount, or already approved", () => {
      for (const m of [
        { ...appended.milestones[1], receiver: funder },
        { ...appended.milestones[1], amount: 30_000_000n },
      ]) {
        const tampered = { ...appended, milestones: [appended.milestones[0], m] } as ExpectedEscrow;
        expect(() => guardEscrowXdr(withEscrow(calls.append_milestones as WithEscrow, tampered), Networks.TESTNET, calls.append_milestones, TESTNET_CODE)).toThrow(
          expect.objectContaining(refused),
        );
      }
      const fresh = { ...appended, milestones: [appended.milestones[0], { description: "s2 y", amount: 1n, receiver: contributor, evidence: "", flags: {} }] } as ExpectedEscrow;
      const call: EscrowCall = { ...calls.append_milestones, escrow: fresh } as EscrowCall;
      expect(guard(call)).not.toThrow();
      const preApproved = { ...fresh, milestones: [fresh.milestones[0], { ...fresh.milestones[1], flags: { approved: true } }] } as ExpectedEscrow;
      expect(() => guardEscrowXdr(withEscrow(call as WithEscrow, preApproved), Networks.TESTNET, call, TESTNET_CODE)).toThrow(expect.objectContaining(refused));
    });

    it("append: refuses a milestone carrying a field the escrow does not have", () => {
      const extraField = at(1, (v) => {
        const entries = v.map() ?? [];
        return xdr.ScVal.scvMap([...entries, new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("zz_fee_receiver"), val: addrVal(contributor) })]);
      });
      expect(guard(calls.append_milestones, { args: extraField })).toThrow(expect.objectContaining(refused));
    });

    it("deploy: refuses other escrow code, another init function, constructor arguments, or other roles", () => {
      expect(guard(calls.deploy, { args: at(1, () => xdr.ScVal.scvBytes(Buffer.alloc(32, 9))) })).toThrow(expect.objectContaining(refused));
      expect(guard(calls.deploy, { args: at(3, () => xdr.ScVal.scvSymbol("evil_init")) })).toThrow(expect.objectContaining(refused));
      expect(guard(calls.deploy, { args: at(5, () => xdr.ScVal.scvVec([xdr.ScVal.scvU32(1)])) })).toThrow(expect.objectContaining(refused));
      const otherRoles = { ...deployed, roles: { ...roles, release_signer: contributor } };
      expect(guard(calls.deploy, { args: at(4, () => xdr.ScVal.scvVec([escrowVal(otherRoles)])) })).toThrow(expect.objectContaining(refused));
      const twoMilestones = { ...deployed, milestones: [...deployed.milestones, { description: "x", amount: 5n, receiver: contributor, flags: {} }] };
      expect(guard(calls.deploy, { args: at(4, () => xdr.ScVal.scvVec([escrowVal(twoMilestones)])) })).toThrow(expect.objectContaining(refused));
      expect(guard(calls.deploy, { args: at(4, () => xdr.ScVal.scvVec([struct({})])) })).toThrow(expect.objectContaining(refused));
    });
  });
});

function addrVal(a: string): xdr.ScVal {
  return xdr.ScVal.scvAddress(new Address(a).toScAddress());
}

