"use client";

import type { WalletConnectModule } from "@creit.tech/stellar-wallets-kit/modules/wallet-connect";

/** The kit's list, kept in localStorage, of the session that signs for each account. */
export interface SessionPaths {
  value: Array<{ publicKey: string; topic: string }>;
}

type Sessions = Pick<WalletConnectModule, "signClient" | "getAddress" | "closeSession">;
export type Session = Sessions["signClient"]["session"]["values"][number];

/**
 * The newest session that is still open for `address`, or null. The kit adds every
 * approval to its list and signs over the first one that fits, so a session that had
 * expired, or a wallet the visitor has moved on from, kept getting the requests. Only the
 * newest stays on the list; the older sessions are left open, since another tab may still
 * sign over them, and they lapse after seven days.
 */
export function sessionFor(wc: Pick<Sessions, "signClient">, paths: SessionPaths, address: string): Session | null {
  const open = wc.signClient.session.values.filter((s) => s.expiry * 1000 > Date.now());
  const live = paths.value.filter((p) => open.some((s) => s.topic === p.topic));
  const newest = live.filter((p) => p.publicKey === address).at(-1)?.topic;
  paths.value = newest === undefined ? live : live.filter((p) => p.topic === newest);
  return open.find((s) => s.topic === newest) ?? null;
}

/** Mends how the kit's module keeps its sessions, in place, before the kit gets it. */
export function guardSessions(wc: Sessions, paths: SessionPaths): void {
  const getAddress = wc.getAddress.bind(wc);
  wc.getAddress = async () => {
    const connected = await getAddress();
    sessionFor(wc, paths, connected.address);
    return connected;
  };
  // Runs when a wallet ends its session and for each one on disconnect. The kit's own
  // version also forgets the chosen wallet and closes an open wallet list once no session is
  // left, whichever wallet the visitor has moved on to by then.
  wc.closeSession = async (topic, reason = "Session closed") => {
    paths.value = paths.value.filter((p) => p.topic !== topic);
    // Refused for a session the wallet has already ended.
    await wc.signClient.disconnect({ topic, reason: { code: 6000, message: reason } }).catch(() => undefined);
  };
}
