import { Keypair } from "@stellar/stellar-sdk";
import { vi } from "vitest";
import { oneAtATime } from "@/db/advisory-lock";
import { FakeEscrow } from "@/escrow/fake";
import { horizonNumberRead, horizonTxLanded, horizonTxRead, type LandedOptions, type NumberReader, type UsedNumber } from "@/escrow/horizon";
import type { AppendCheck, BeforeSend, CampaignRoles, DeployInput, EscrowPort, EscrowState, LandedCall, MilestoneInput, OnChainEscrow, Submitted, Unsigned } from "@/escrow/port";
import { AppError, isAppError } from "@/lib/errors";
import { txHashOf, txMaxTime, txNumber } from "@/lib/tx";

/**
 * The network under `FakeEscrow`, with time in it: a transaction lands in a
 * ledger at a moment and not after its envelope expired, Horizon and the RPC
 * node each show it when they get there, a late one lands when its time has
 * come, and the contract refuses what the real one refuses in its ledger.
 * Every landing is kept, with who caused it: the books the walk is held to.
 */

type Apply = () => string | undefined;

/** `FakeEscrow` with the parts it keeps private: this class is the network it models. */
interface Opened extends EscrowPort {
  readonly escrows: Map<string, EscrowState>;
  readonly cannotReceive: Set<string>;
  receiverRead: "normal" | "down";
  readonly failed: Set<string>;
  readonly sequences: Map<string, bigint>;
  defer(account: string, apply: Apply, milestoneIndex?: number, call?: unknown): Unsigned;
  land(hash: string): string | undefined;
  serverSend(account: string, apply: () => void, beforeSend: BeforeSend | undefined): Promise<Submitted>;
  ledgerRead(contractId: string): OnChainEscrow;
  keyOf(account: string): string;
}
const OpenFake = FakeEscrow as unknown as new () => Opened;

/** What becomes of the next transaction sent. The first five are the fake's; `accepted-late`: the provider takes it at once and it lands a while after. */
export const SENDS = ["ok", "landed-then-throw", "throw", "refused", "accept-without-effect", "lands-late", "accepted-late"] as const;
export type Send = (typeof SENDS)[number];

export type Kind = "deploy" | "fund" | "append" | "deliver" | "approve" | "release" | "dispute" | "resolve" | "withdraw" | "gift";

/** One transaction that was built, and what for. */
export interface Made {
  hash: string;
  kind: Kind;
  contractId: string;
  /** Built for the app, not for somebody using another client. */
  app: boolean;
  maxTime: number;
  xdr: string;
  index?: number;
  amount?: string;
  to?: Array<{ address: string; amount: string }>;
}

export interface Landing extends Made {
  at: number;
  /** The wallet sent it by itself, not the app. */
  bySelf: boolean;
}

const HORIZON = "https://horizon.walk";
const LEDGER_MS = 5_000;
/** Whoever sends an escrow money of their own. */
const GIVER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const refused = (why: string) => new AppError("ESCROW", why, { path: "/helper/send-transaction", status: 400, body: why });
const lost = () => new Error("send-transaction timed out");
const badSeq = (e: unknown) => isAppError(e) && /bad_?seq/i.test(String(e.details?.["body"]));

export class Net extends OpenFake {
  /** How far Horizon and the RPC node are behind, in ms; "down" answers nothing. `rpcEvery`: only each n-th read of the ledger meets the node that is behind. */
  horizon: number | "down" = 0;
  rpc: number | "down" = 0;
  rpcEvery = 1;
  /** Asked before and after every call of the app: throws once the request that calls was stopped. */
  alive: () => void = () => undefined;
  /** Lets other requests in between two steps. */
  hop: () => Promise<void> = async () => undefined;

  readonly made = new Map<string, Made>();
  readonly landings: Landing[] = [];
  /** Hash → when its ledger closed, also for the ones the contract refused in it. */
  private readonly records = new Map<string, { at: number; ok: boolean; xdr: string }>();
  private readonly history = new Map<string, Array<{ at: number; state: EscrowState }>>();
  private late: Array<{ hash: string; at: number }> = [];
  private trouble: { mode: Send; at: number; lateBy: number } | null = null;
  private about: Partial<Made> = {};
  private guard: (() => void) | null = null;
  private outside = false;
  private self = false;
  reads = 0;
  private readonly turns = new Map<string, ReturnType<typeof oneAtATime>>();
  private readonly landedAt: (hash: string, o?: LandedOptions) => Promise<boolean>;
  private readonly record: ReturnType<typeof horizonTxRead>;
  private readonly numberOf: NumberReader;

  constructor() {
    super();
    // The app's own Horizon readers, on a Horizon that is as far as `horizon` says. A request takes 1.5 s, the readers' own pause.
    const fetchImpl = (async (url: string) => {
      this.alive();
      this.tick(1_500);
      if (this.horizon === "down") throw new TypeError("fetch failed");
      const newest = Math.floor((Date.now() - this.horizon) / LEDGER_MS) * LEDGER_MS;
      const path = String(url).slice(HORIZON.length);
      if (path === "/") return Response.json({ history_latest_ledger_closed_at: new Date(newest).toISOString() });
      const account = /^\/accounts\/(G[A-Z2-7]{55})\/transactions\?order=desc&limit=(\d+)&include_failed=true$/.exec(path);
      if (account) {
        const sent = [...this.records]
          .filter(([, r]) => r.at <= newest)
          .map(([hash, r]) => ({ hash, successful: r.ok, ...txNumber(r.xdr) }))
          .filter((t) => t.source === account[1])
          .sort((a, b) => Number(BigInt(b.sequence) - BigInt(a.sequence)))
          .slice(0, Number(account[2]));
        return Response.json({ _embedded: { records: sent.map((t) => ({ hash: t.hash, successful: t.successful, source_account: t.source, source_account_sequence: t.sequence })) } });
      }
      const r = this.records.get(path.slice("/transactions/".length));
      return r && r.at <= newest ? Response.json({ successful: r.ok, envelope_xdr: r.xdr, created_at: new Date(r.at).toISOString() }) : new Response("", { status: 404 });
    }) as typeof fetch;
    this.landedAt = horizonTxLanded(HORIZON, { retryMs: 0, fetchImpl });
    this.record = horizonTxRead(HORIZON, fetchImpl);
    this.numberOf = horizonNumberRead(HORIZON, fetchImpl);
  }

  /** Time goes by, and what was on its way lands. */
  tick(ms: number): void {
    const until = Date.now() + ms;
    for (;;) {
      const next = this.late.filter((l) => l.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.late = this.late.filter((l) => l !== next);
      vi.setSystemTime(Math.max(Date.now(), next.at));
      try {
        this.land(next.hash);
      } catch {
        // Its number was used meanwhile, it expired, or the contract refuses it now.
      }
    }
    vi.setSystemTime(until);
  }

  /** The n-th transaction sent from now (0 is the next) meets this. */
  plan(mode: Send, at = 0, lateBy = 30_000): void {
    this.trouble = mode === "ok" ? null : { mode, at, lateBy };
  }

  /** Whether a transaction may still land by itself. */
  get waiting(): number {
    return this.late.length;
  }

  /** Runs what somebody does with another client. */
  async elsewhere<T>(fn: () => Promise<T>): Promise<T> {
    this.outside = true;
    try {
      return await fn();
    } finally {
      this.outside = false;
    }
  }

  /** The wallet sends an envelope it holds by itself. False when the network does not take it. */
  walletSends(hash: string): boolean {
    this.tick(LEDGER_MS - (Date.now() % LEDGER_MS));
    this.self = true;
    try {
      this.land(hash);
      return true;
    } catch {
      return false;
    } finally {
      this.self = false;
    }
  }

  /** Somebody sends the escrow USDC, or the network takes another transaction there. */
  gift(contractId: string, amount: string): string {
    this.outside = true;
    this.about = { kind: "gift", contractId, amount };
    try {
      const { unsignedXdr } = this.defer(GIVER, () => {
        const s = this.escrows.get(contractId);
        if (!s) throw new Error("no escrow");
        s.balance = plus(s.balance, amount);
        return undefined;
      });
      const hash = txHashOf(unsignedXdr);
      this.land(hash);
      return hash;
    } finally {
      this.outside = false;
    }
  }

  /** An account sends a transaction of its own that has nothing to do with the app. Its next sequence number is used by it. */
  pays(account: string): void {
    this.outside = true;
    this.about = { kind: "gift", contractId: "" };
    try {
      this.land(txHashOf(this.defer(account, () => undefined).unsignedXdr));
    } finally {
      this.outside = false;
    }
  }

  /** What the provider builds in `fn` comes from a node that has not seen the account's last transaction, so its number is one that is used. */
  async oneNumberBehind<T>(account: string, fn: () => Promise<T>): Promise<T> {
    const used = this.sequences.get(account) ?? 0n;
    this.sequences.set(account, used - 1n);
    try {
      return await fn();
    } finally {
      this.sequences.set(account, used);
    }
  }

  override keyOf(account: string): string {
    return /^G[A-Z2-7]{55}$/.test(account) ? account : super.keyOf(account);
  }

  /** Builds as the provider does: it tries the call first, so what the contract refuses now is not built. */
  override defer(account: string, apply: Apply, milestoneIndex?: number, call?: unknown): Unsigned {
    const { guard, about } = this;
    const run: Apply = () => {
      guard?.();
      return apply();
    };
    const kept = new Map([...this.escrows].map(([id, s]) => [id, structuredClone(s)]));
    try {
      run();
    } catch (e) {
      throw refused(e instanceof Error ? e.message : String(e));
    } finally {
      this.escrows.clear();
      for (const [id, s] of kept) this.escrows.set(id, s);
    }
    const unsigned = super.defer(account, run, milestoneIndex, call);
    const hash = txHashOf(unsigned.unsignedXdr);
    this.made.set(hash, {
      kind: "deploy",
      contractId: "",
      ...about,
      hash,
      app: !this.outside,
      maxTime: txMaxTime(unsigned.unsignedXdr) ?? 0,
      xdr: unsigned.unsignedXdr,
      ...(milestoneIndex === undefined ? {} : { index: milestoneIndex }),
    });
    return unsigned;
  }

  override land(hash: string): string | undefined {
    const made = this.made.get(hash);
    if (made && Date.now() >= made.maxTime * 1000) throw refused("tx_too_late");
    const before = new Map([...this.escrows].map(([id, s]) => [id, JSON.stringify(s)]));
    const at = Date.now();
    try {
      const contractId = super.land(hash);
      if (made) {
        this.records.set(hash, { at, ok: true, xdr: made.xdr });
        this.landings.push({ ...made, contractId: contractId ?? made.contractId, at, bySelf: this.self });
      }
      return contractId;
    } catch (e) {
      if (made && this.failed.has(hash)) this.records.set(hash, { at, ok: false, xdr: made.xdr });
      throw e;
    } finally {
      for (const [id, s] of this.escrows) {
        if (before.get(id) !== JSON.stringify(s)) this.history.set(id, [...(this.history.get(id) ?? []), { at, state: structuredClone(s) }]);
      }
    }
  }

  private nextSend(): { mode: Send; lateBy: number } {
    const t = this.trouble;
    if (!t) return { mode: "ok", lateBy: 0 };
    if (t.at > 0) {
      t.at -= 1;
      return { mode: "ok", lateBy: 0 };
    }
    this.trouble = null;
    return t;
  }

  private async out(hash: string): Promise<string | undefined> {
    this.alive();
    const { mode, lateBy } = this.nextSend();
    await this.hop();
    switch (mode) {
      case "throw":
        this.tick(20_000);
        throw lost();
      case "refused":
        throw refused("the network refused the transaction");
      case "accept-without-effect":
        this.tick(LEDGER_MS);
        return undefined;
      case "lands-late":
        this.late.push({ hash, at: Date.now() + lateBy });
        this.tick(20_000);
        throw lost();
      case "accepted-late":
        this.late.push({ hash, at: Date.now() + lateBy });
        this.tick(LEDGER_MS);
        return undefined;
      default: {
        this.tick(LEDGER_MS - (Date.now() % LEDGER_MS));
        const contractId = this.land(hash);
        if (mode === "landed-then-throw") {
          this.tick(20_000);
          throw lost();
        }
        return contractId;
      }
    }
  }

  override async submit(signedXdr: string): Promise<Submitted> {
    const txHash = txHashOf(signedXdr);
    const contractId = await this.out(txHash);
    this.alive();
    return contractId ? { txHash, contractId } : { txHash };
  }

  /** One transaction of the platform's: built and tried, announced, sent. */
  override async serverSend(account: string, apply: () => void, beforeSend: BeforeSend | undefined): Promise<Submitted> {
    const { unsignedXdr } = this.defer(account, () => (apply(), undefined));
    const txHash = txHashOf(unsignedXdr);
    await beforeSend?.(txHash, txMaxTime(unsignedXdr));
    await this.out(txHash);
    this.alive();
    return { txHash };
  }

  /** As the adapter: one server transaction of an account at a time, and one that is refused over its sequence number is built once more. */
  private async server<T>(account: "admin" | "ops", about: Partial<Made>, run: () => Promise<T>): Promise<T> {
    let turn = this.turns.get(account);
    if (!turn) this.turns.set(account, (turn = oneAtATime()));
    return turn(async () => {
      for (let again = false; ; again = true) {
        this.alive();
        await this.hop();
        this.about = about;
        try {
          return await run();
        } catch (e) {
          if (again || !badSeq(e)) throw e;
          this.tick(6_000);
        } finally {
          this.guard = null;
        }
      }
    });
  }

  override async appendMilestones(contractId: string, milestones: MilestoneInput[], roles: CampaignRoles, beforeSend?: BeforeSend, check?: AppendCheck): Promise<Submitted> {
    return this.server("admin", { kind: "append", contractId }, () => {
      let read = "";
      // The update carries every milestone as it was read, and the contract compares them all once there is money in it.
      this.guard = () => {
        if (JSON.stringify(this.escrows.get(contractId)?.milestones) !== read) throw new Error("escrow properties mismatch");
      };
      return super.appendMilestones(contractId, milestones, roles, beforeSend, (current) => {
        read = JSON.stringify(current.milestones);
        check?.(current);
      });
    });
  }

  override async approveMilestones(contractId: string, idx: number[], beforeSend?: BeforeSend): Promise<Submitted[]> {
    return this.server("ops", { kind: "approve", contractId, ...(idx[0] === undefined ? {} : { index: idx[0] }) }, () => super.approveMilestones(contractId, idx, beforeSend));
  }

  override async markDelivered(contractId: string, updates: Array<{ index: number; evidence: string }>, beforeSend?: BeforeSend): Promise<Submitted[]> {
    return this.server("ops", { kind: "deliver", contractId, ...(updates[0] ? { index: updates[0].index } : {}) }, () => super.markDelivered(contractId, updates, beforeSend));
  }

  private async building<T>(about: Partial<Made>, guard: (() => void) | null, run: () => Promise<T>): Promise<T> {
    this.alive();
    await this.hop();
    this.about = about;
    this.guard = guard;
    try {
      return await run();
    } finally {
      this.guard = null;
    }
  }

  private taking(to: ReadonlyArray<{ address: string }>): () => void {
    return () => {
      const cannot = to.find((d) => this.cannotReceive.has(d.address));
      if (cannot) throw new Error(`trustline entry is missing for account ${cannot.address}`);
    };
  }

  override async buildDeploy(input: DeployInput): Promise<Unsigned> {
    const unsigned = await this.building({ kind: "deploy" }, null, () => super.buildDeploy(input));
    const made = this.made.get(txHashOf(unsigned.unsignedXdr));
    if (made && unsigned.contractId) made.contractId = unsigned.contractId;
    return unsigned;
  }

  override async buildFund(contractId: string, signer: string, amount: string, roles: CampaignRoles): Promise<Unsigned> {
    // The contract takes a fund only for the escrow it was built for, flags included.
    const read = JSON.stringify(this.escrows.get(contractId)?.milestones);
    const same = () => {
      if (JSON.stringify(this.escrows.get(contractId)?.milestones) !== read) throw new Error("escrow properties mismatch");
    };
    return this.building({ kind: "fund", contractId, amount }, same, () => super.buildFund(contractId, signer, amount, roles));
  }

  override async buildRelease(contractId: string, releaseSigner: string, idx: number[]): Promise<Unsigned[]> {
    const m = this.escrows.get(contractId)?.milestones[idx[0] ?? -1];
    const to = m ? [{ address: m.receiver, amount: m.amount }] : [];
    return this.building({ kind: "release", contractId, to, ...(m ? { amount: m.amount } : {}) }, this.taking(to), () => super.buildRelease(contractId, releaseSigner, idx));
  }

  override async buildDispute(contractId: string, signer: string, idx: number[]): Promise<Unsigned[]> {
    return this.building({ kind: "dispute", contractId }, null, () => super.buildDispute(contractId, signer, idx));
  }

  override async buildResolve(contractId: string, disputeResolver: string, i: number, distributions: Array<{ address: string; amount: string }>): Promise<Unsigned> {
    return this.building({ kind: "resolve", contractId, to: distributions }, this.taking(distributions), () => super.buildResolve(contractId, disputeResolver, i, distributions));
  }

  override async buildWithdrawRemaining(contractId: string, disputeResolver: string, distributions: Array<{ address: string; amount: string }>): Promise<Unsigned> {
    return this.building({ kind: "withdraw", contractId, to: distributions }, this.taking(distributions), () => super.buildWithdrawRemaining(contractId, disputeResolver, distributions));
  }

  /** What the RPC node answers now: the escrow as of the last ledger it has. */
  override ledgerRead(contractId: string): OnChainEscrow {
    this.alive();
    this.reads += 1;
    if (this.rpc === "down") throw new AppError("ESCROW", "could not reach Soroban RPC to read the escrow", { contractId });
    const upTo = Date.now() - (this.reads % this.rpcEvery === 0 ? this.rpc : 0);
    const seen = (this.history.get(contractId) ?? []).filter((h) => h.at <= upTo).at(-1);
    if (!seen) throw new AppError("ESCROW", "escrow contract not found on chain", { contractId });
    const now = this.escrows.get(contractId);
    this.escrows.set(contractId, seen.state);
    try {
      return super.ledgerRead(contractId);
    } finally {
      if (now) this.escrows.set(contractId, now);
    }
  }

  override async readOnChain(contractId: string): Promise<OnChainEscrow> {
    await this.hop();
    return super.readOnChain(contractId);
  }

  override async waitUntil(seen: () => Promise<boolean>): Promise<boolean> {
    const startedAt = Date.now();
    for (let asked = 1; ; asked++) {
      if (await seen()) return true;
      if (asked >= 10 || Date.now() - startedAt + 1_500 >= 20_000) return false;
      this.tick(1_500);
    }
  }

  override async txSucceeded(txHash: string, o?: LandedOptions): Promise<boolean> {
    await this.hop();
    return this.landedAt(txHash, o);
  }

  override async txFailed(txHash: string): Promise<boolean> {
    return (await this.record(txHash))?.successful === false;
  }

  override async usedNumber(account: string, sequence: string): Promise<UsedNumber | null> {
    await this.hop();
    return this.numberOf(account, sequence);
  }

  override async readCall(contractId: string, txHash: string): Promise<LandedCall | null> {
    return (await this.record(txHash))?.successful ? super.readCall(contractId, txHash) : null;
  }

  override async canReceive(address: string, amount: string): Promise<boolean> {
    this.alive();
    return super.canReceive(address, amount);
  }
}

/** Two decimal strings of at most seven places, added. */
export function plus(a: string, b: string): string {
  return amountOf(stroops(a) + stroops(b));
}
export function stroops(s: string): bigint {
  const [whole = "0", frac = ""] = s.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
}
export function amountOf(n: bigint): string {
  const frac = (n % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${n / 10_000_000n}${frac ? `.${frac}` : ""}`;
}
