/**
 * Most picks the server takes in one approve request (MAX_PICKS_PER_APPROVE
 * in services/payout.ts; this file is client code, so the number is repeated
 * and a test keeps the two equal).
 */
export const APPROVE_CHUNK = 10;

/** Rounds in a row that may finish nothing before the run gives up: each one still moves the chain forward. */
const STALL_ROUNDS = 3;

export interface ApproveChunkResult {
  /** Picks the server did not start before its time budget ran out. */
  remaining: string[];
}

export interface ApproveDeps<T> {
  /** The picks, in the order they are sent. */
  picks: readonly T[];
  idOf: (pick: T) => string;
  /** One approve request for at most APPROVE_CHUNK picks. A throw stops the run. */
  send: (chunk: T[]) => Promise<ApproveChunkResult>;
  /**
   * Checks the whole selection once before the first request, writing
   * nothing: a selection a later chunk would be refused for is refused here,
   * before any chunk is approved.
   */
  preflight?: () => Promise<unknown>;
  /** Ids a failed request reports as finished on chain before it stopped. */
  finishedOf?: (error: unknown) => readonly string[];
  /** Called before each request: `done` of `total` picks are finished. */
  onProgress?: (done: number, total: number) => void;
}

export interface ApproveRun {
  /** Picks finished on chain in this run. */
  done: number;
  total: number;
}

/**
 * Approves the picks in requests of at most APPROVE_CHUNK. A request whose
 * time budget ran out answers with the picks it did not start; those go first
 * into the next request, so nothing is skipped. `preflight` runs first, once.
 * An error stops the run with what was done so far on it, the failed
 * request's finished picks included (`ApproveStopped`).
 */
export async function approveInChunks<T>({ picks, idOf, send, preflight, finishedOf, onProgress }: ApproveDeps<T>): Promise<ApproveRun> {
  const total = picks.length;
  if (preflight) {
    try {
      await preflight();
    } catch (e) {
      throw new ApproveStopped(0, total, e);
    }
  }
  let queue = [...picks];
  let done = 0;
  let stalled = 0;
  while (queue.length > 0) {
    const chunk = queue.slice(0, APPROVE_CHUNK);
    onProgress?.(done, total);
    let res: ApproveChunkResult;
    try {
      res = await send(chunk);
    } catch (e) {
      // What the failed request finished still counts: the count never says less than is on chain.
      const finished = new Set(finishedOf?.(e) ?? []);
      throw new ApproveStopped(done + chunk.filter((p) => finished.has(idOf(p))).length, total, e);
    }
    const left = new Set(res.remaining);
    const carried = chunk.filter((p) => left.has(idOf(p)));
    const finished = chunk.length - carried.length;
    done += finished;
    stalled = finished === 0 ? stalled + 1 : 0;
    if (stalled >= STALL_ROUNDS) throw new ApproveStopped(done, total, new Error("the server finished none of the remaining picks; try again"));
    queue = [...carried, ...queue.slice(chunk.length)];
  }
  onProgress?.(done, total);
  return { done, total };
}

/** An approve run that stopped on an error, with how many picks it had finished. */
export class ApproveStopped extends Error {
  constructor(
    readonly done: number,
    readonly total: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : "approve failed", { cause });
    this.name = "ApproveStopped";
  }
}
