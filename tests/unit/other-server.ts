import type { Db } from "@/db/client";

type Locks = typeof import("@/db/advisory-lock");

/**
 * Another server, whose request holds a lock this one asks for: `does` runs, and is committed, before the next lock is
 * taken here. PGlite has one connection, so two requests cannot really overlap in these tests.
 *
 *   vi.mock("@/db/advisory-lock", async (original) => (await import("./other-server")).beside(original));
 */
export const otherServer: { does: (() => Promise<unknown>) | null } = { does: null };

export async function beside(original: () => Promise<unknown>): Promise<Locks> {
  const real = (await original()) as Locks;
  return {
    ...real,
    withAdvisoryLock: async <T>(conn: Db, ...rest: [name: string, fn: (tx: Db) => Promise<T>, options?: import("@/db/advisory-lock").LockOptions]): Promise<T> => {
      const { does } = otherServer;
      otherServer.does = null;
      await does?.();
      return real.withAdvisoryLock(conn, ...rest);
    },
  };
}
