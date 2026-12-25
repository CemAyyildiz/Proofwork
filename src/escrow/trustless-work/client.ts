import { z } from "zod";
import { AppError } from "@/lib/errors";
import { log } from "@/lib/logger";

/**
 * Typed client for the Trustless Work Core API **v1** (multi-release), the
 * production protocol, on the testnet host. Facts this encodes, verified
 * against the live swagger (`/docs-json`) and the protocol reference:
 *   - every write builds a tx and returns { unsignedTransaction }
 *   - submit is POST /helper/send-transaction { signedXdr }
 *   - auth header is x-api-key on every request, reads included
 *   - amounts are numbers; milestoneIndex is a string ("0")
 *   - after funding, update-escrow may only append milestones
 *   - rate limit 50 req / 60 s — calls are serialised through a queue and
 *     held by a sliding-window limiter; a 429 waits Retry-After and retries once
 */

/** Sliding-window request budget. Clock and sleep are injectable for tests. */
export interface RateLimit {
  max: number;
  windowMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const DEFAULT_RATE_LIMIT: RateLimit = {
  max: 50,
  windowMs: 60_000,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const DEFAULT_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 60_000;

/** Retry-After is delta-seconds or an HTTP date; anything else falls back to the default. */
function retryAfterMs(header: string | null, now: number): number {
  if (!header) return DEFAULT_RETRY_AFTER_MS;
  const secs = Number(header);
  if (header.trim() !== "" && Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(header);
  if (!Number.isNaN(at)) return Math.min(Math.max(at - now, 0), MAX_RETRY_AFTER_MS);
  return DEFAULT_RETRY_AFTER_MS;
}

/** Error messages and logs carry the path without its query string (contract ids, flags). */
function stripQuery(path: string): string {
  const q = path.indexOf("?");
  return q === -1 ? path : path.slice(0, q);
}

interface RawReply {
  ok: boolean;
  status: number;
  text: string;
  retryAfter: string | null;
}

/** What the person at the page reads when a request comes back with an error; the path, the status and the body go into the details, which are only logged. */
function refusal(status: number): string {
  if (status === 429) return "Trustless Work is busy. Try again in a minute";
  if (status >= 500) return `Trustless Work is not working right now (error ${status}). Try again in a few minutes`;
  return `Trustless Work refused the request (error ${status})`;
}

/** For an answer that is no JSON or has another shape than its API had. */
const UNREADABLE = "Trustless Work gave an answer that Proofwork cannot read. Try again in a few minutes";

const unsignedSchema = z.object({ unsignedTransaction: z.string().min(1) });

/** send-transaction's body is not versioned in swagger; we keep what we can and derive the hash locally. */
const submittedSchema = z
  .object({ contractId: z.string().optional(), status: z.string().optional(), message: z.string().optional() })
  .passthrough();

const flagsSchema = z
  .object({
    approved: z.boolean().optional(),
    released: z.boolean().optional(),
    disputed: z.boolean().optional(),
    resolved: z.boolean().optional(),
  })
  .partial();

const milestoneSchema = z
  .object({
    description: z.string(),
    amount: z.union([z.number(), z.string()]),
    receiver: z.string(),
    status: z.string().optional(),
    evidence: z.string().optional(),
    flags: flagsSchema.optional(),
  })
  .passthrough();

const rolesSchema = z.object({
  approver: z.string(),
  serviceProvider: z.string(),
  platformAddress: z.string(),
  releaseSigner: z.string(),
  disputeResolver: z.string(),
});

const escrowReadSchema = z
  .object({
    contractId: z.string(),
    engagementId: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    balance: z.union([z.number(), z.string()]).optional(),
    platformFee: z.union([z.number(), z.string()]).optional(),
    receiverMemo: z.number().optional(),
    roles: rolesSchema,
    milestones: z.array(milestoneSchema),
    flags: flagsSchema.optional(),
    trustline: z.object({ address: z.string(), symbol: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

export type TwUnsigned = z.infer<typeof unsignedSchema>;
export type TwSubmitted = z.infer<typeof submittedSchema>;
export type TwEscrowRead = z.infer<typeof escrowReadSchema>;
export type TwRoles = z.infer<typeof rolesSchema>;

export interface TwMilestoneWrite {
  description: string;
  amount: number;
  receiver: string;
  status?: string;
  evidence?: string;
  flags?: { approved?: boolean; released?: boolean; disputed?: boolean; resolved?: boolean };
}

export class TrustlessWorkClient {
  private queue: Promise<unknown> = Promise.resolve();
  /** start times of requests inside the current window, oldest first */
  private sent: number[] = [];
  private readonly limit: RateLimit;

  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    limit: Partial<RateLimit> = {},
  ) {
    this.limit = { ...DEFAULT_RATE_LIMIT, ...limit };
  }

  // ---- writes (build unsigned XDR) -------------------------------------

  deploy(body: {
    signer: string;
    engagementId: string;
    title: string;
    description: string;
    roles: TwRoles;
    platformFee: number;
    milestones: Array<{ description: string; amount: number; receiver: string }>;
    trustline: { address: string; symbol: string };
  }): Promise<TwUnsigned> {
    return this.post("/deployer/multi-release", body, unsignedSchema);
  }

  fund(body: { contractId: string; signer: string; amount: number }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/fund-escrow", body, unsignedSchema);
  }

  /** Full escrow state back, plus appended milestones. Signed by platformAddress. */
  updateEscrow(body: {
    signer: string;
    contractId: string;
    escrow: {
      engagementId: string;
      title: string;
      description: string;
      roles: TwRoles;
      platformFee: number;
      milestones: TwMilestoneWrite[];
      trustline: { address: string; symbol?: string };
      receiverMemo?: number;
    };
  }): Promise<TwUnsigned> {
    return this.put("/escrow/multi-release/update-escrow", body, unsignedSchema);
  }

  changeMilestoneStatus(body: {
    contractId: string;
    serviceProvider: string;
    milestoneIndex: string;
    newStatus: string;
    newEvidence: string;
  }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/change-milestone-status", body, unsignedSchema);
  }

  approveMilestone(body: { contractId: string; approver: string; milestoneIndex: string }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/approve-milestone", body, unsignedSchema);
  }

  releaseMilestoneFunds(body: { contractId: string; releaseSigner: string; milestoneIndex: string }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/release-milestone-funds", body, unsignedSchema);
  }

  disputeMilestone(body: { contractId: string; signer: string; milestoneIndex: string }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/dispute-milestone", body, unsignedSchema);
  }

  resolveMilestoneDispute(body: {
    contractId: string;
    disputeResolver: string;
    milestoneIndex: string;
    distributions: Array<{ address: string; amount: number }>;
  }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/resolve-milestone-dispute", body, unsignedSchema);
  }

  withdrawRemainingFunds(body: {
    contractId: string;
    disputeResolver: string;
    distributions: Array<{ address: string; amount: number }>;
  }): Promise<TwUnsigned> {
    return this.post("/escrow/multi-release/withdraw-remaining-funds", body, unsignedSchema);
  }

  // ---- submit + reads ---------------------------------------------------

  sendTransaction(signedXdr: string): Promise<TwSubmitted> {
    return this.post("/helper/send-transaction", { signedXdr }, submittedSchema);
  }

  async getEscrow(contractId: string): Promise<TwEscrowRead> {
    const q = new URLSearchParams([["contractIds[]", contractId], ["validateOnChain", "true"]]);
    const rows = await this.get(`/helper/get-escrow-by-contract-ids?${q.toString()}`, z.array(escrowReadSchema));
    const row = rows.find((r) => r.contractId === contractId);
    if (!row) throw new AppError("ESCROW", "escrow not found", { contractId });
    return row;
  }

  /**
   * One cheap authenticated read, for `pnpm preflight`: lists at most one
   * escrow of `signer`. Throws when the host refuses the API key.
   */
  async checkKey(signer: string): Promise<void> {
    const q = new URLSearchParams([["signer", signer], ["pageSize", "1"]]);
    await this.get(`/helper/get-escrows-by-signer?${q.toString()}`, z.unknown());
  }

  /**
   * `/api/health`: the same read as `checkKey`, sharing this client's request
   * window, but never waiting. A full window or a 429 is "rate-limited" at
   * once (Trustless Work answered, so it is up); any other refusal throws.
   * Skips the queue so a call held there behind a retry cannot hold it up.
   */
  async probe(signer: string, signal?: AbortSignal): Promise<"ok" | "rate-limited"> {
    if (!this.tryTake()) return "rate-limited";
    const q = new URLSearchParams([["signer", signer], ["pageSize", "1"]]);
    const res = await this.fetchOnce("GET", `/helper/get-escrows-by-signer?${q.toString()}`, undefined, signal);
    if (res.status === 429) return "rate-limited";
    if (!res.ok) throw new AppError("ESCROW", `trustless work ${res.status} on /helper/get-escrows-by-signer`);
    return "ok";
  }

  // ---- transport ---------------------------------------------------------

  private post<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    return this.enqueue(() => this.request("POST", path, body, schema));
  }

  private put<T>(path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    return this.enqueue(() => this.request("PUT", path, body, schema));
  }

  private get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return this.enqueue(() => this.request("GET", path, undefined, schema));
  }

  /** Serialises calls so a burst never fans out. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** Waits until a request fits the window, then records it. */
  private async throttle(): Promise<void> {
    const { max, windowMs, now, sleep } = this.limit;
    for (;;) {
      const t = now();
      this.sent = this.sent.filter((s) => t - s < windowMs);
      if (this.sent.length < max) {
        this.sent.push(t);
        return;
      }
      const oldest = this.sent[0] ?? t;
      await sleep(oldest + windowMs - t);
    }
  }

  /** Records a request in the window when it fits, without waiting; false when the window is full. */
  private tryTake(): boolean {
    const t = this.limit.now();
    this.sent = this.sent.filter((s) => t - s < this.limit.windowMs);
    if (this.sent.length >= this.limit.max) return false;
    this.sent.push(t);
    return true;
  }

  private async send(method: "GET" | "POST" | "PUT", path: string, body: unknown): Promise<RawReply> {
    await this.throttle();
    return this.fetchOnce(method, path, body);
  }

  private async fetchOnce(method: "GET" | "POST" | "PUT", path: string, body: unknown, signal?: AbortSignal): Promise<RawReply> {
    const started = Date.now();
    const shortPath = stripQuery(path);
    try {
      const timeout = AbortSignal.timeout(30_000);
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { "content-type": "application/json", "x-api-key": this.apiKey },
        body: body === undefined ? null : JSON.stringify(body),
        // fetch re-sends custom headers to wherever a redirect points: the API key must not leave this host.
        redirect: "error",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });
      // The body read can abort too (timeout, dropped connection): same failure as connect.
      const text = await res.text();
      log.debug("tw request", { method, path: shortPath, status: res.status, ms: Date.now() - started });
      return { ok: res.ok, status: res.status, text, retryAfter: res.headers.get("retry-after") };
    } catch (cause) {
      throw new AppError("ESCROW", "Trustless Work did not answer. Try again in a minute", { path: shortPath }, { cause });
    }
  }

  private async request<T>(method: "GET" | "POST" | "PUT", path: string, body: unknown, schema: z.ZodType<T>): Promise<T> {
    const shortPath = stripQuery(path);
    let res = await this.send(method, path, body);
    if (res.status === 429) {
      const waitMs = retryAfterMs(res.retryAfter, this.limit.now());
      log.warn("tw rate limited; retrying once", { path: shortPath, waitMs });
      await this.limit.sleep(waitMs);
      res = await this.send(method, path, body);
    }
    const text = res.text;

    if (!res.ok) {
      throw new AppError("ESCROW", refusal(res.status), {
        path: shortPath,
        status: res.status,
        body: text.slice(0, 500),
      });
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (cause) {
      throw new AppError("ESCROW", UNREADABLE, { path: shortPath }, { cause });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new AppError("ESCROW", UNREADABLE, {
        path: shortPath,
        issues: parsed.error.issues.slice(0, 5),
        sample: text.slice(0, 300),
      });
    }
    return parsed.data;
  }
}
