import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoneyCallError } from "@/components/money-call";
import { describeReturn, returnRemainder } from "@/components/workspace/remainder-return";
import { campaigns } from "@/db/schema";
import { errorResponse } from "@/lib/http";
import { awaitingReturn } from "@/services/access";
import { confirmReleaseOp, prepareReleaseOp } from "@/services/payout";
import { confirmRemainderReturn, prepareRemainderReturn } from "@/services/remainder-op";
import { CAMPAIGN, contestOnNet, FUNDER, RESOLVER, type Contest } from "./contest-on-net";

/**
 * "Return remainder" asks for the transaction twice: once to show the amount,
 * and again when the resolver presses "Sign and return". The first one is
 * never given to a wallet. The second request reads the escrow and takes the
 * first one for a return that landed as soon as the escrow holds less than a
 * cent, or another sum than was shown.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
});
afterEach(() => c.leave());

const resolver = { pubkey: RESOLVER };
/** The route's answer as the panel gets it. */
const asked = async <T>(call: () => Promise<T>): Promise<T> => {
  try {
    return await call();
  } catch (e) {
    const res = errorResponse(e);
    const { message, details } = (await res.json()) as { message: string; details: Record<string, unknown> | null };
    throw new MoneyCallError(message, res.status, details ?? {});
  }
};
const prepare = () => asked(() => prepareRemainderReturn(CAMPAIGN, resolver, c.net, c.conn));

/** Both presses of the panel; `between` happens while it shows the amount. */
async function returned(between: () => void = () => undefined) {
  const asksWallet = vi.fn(async (xdr: string) => xdr);
  const shown = await prepare().catch((e: MoneyCallError) => e);
  if (shown instanceof MoneyCallError) return { end: "not shown", says: shown.message, wallet: 0 };
  between();
  const end = await returnRemainder(shown, {
    prepare,
    sign: asksWallet,
    submit: (op) => asked(() => confirmRemainderReturn({ campaignId: CAMPAIGN, ...op }, resolver, c.net, c.conn)),
  });
  return { end: end.kind, says: end.kind === "done" || end.kind === "recorded" || end.kind === "nothing" ? "" : describeReturn(end).text, wallet: asksWallet.mock.calls.length };
}

describe("a return that was only shown is not taken for one that landed", () => {
  it("a remainder of less than a cent, on a campaign that waits for its return", async () => {
    await c.conn.update(campaigns).set({ rewardAmount: "33.3333333", prizes: ["33.3333333", "33.3333333", "33.3333333"] }).where(eq(campaigns.id, CAMPAIGN));
    await c.press("deploy");
    await c.press("fund");
    for (const n of [1, 2, 3]) await c.passed(n);
    for (const n of [1, 2, 3]) await c.approve(n);
    for (const n of [1, 2]) {
      const [op] = await prepareReleaseOp(CAMPAIGN, [`sub_${n}`], { pubkey: FUNDER }, c.net, c.conn);
      await confirmReleaseOp({ campaignId: CAMPAIGN, opId: op!.opId, signedXdr: op!.unsignedXdr }, { pubkey: FUNDER }, c.net, c.conn);
    }
    // The last prize with another client: the pages say "Not recorded" and offer Close.
    const id = await c.contractId();
    await c.net.elsewhere(async () => c.net.submit((await c.net.buildRelease(id, FUNDER, [3]))[0]!.unsignedXdr));
    await c.press("close");
    expect((await c.net.readOnChain(id)).balance).toBe("0.0000001");
    expect((await awaitingReturn(resolver, c.conn)).map((x) => x.id)).toEqual([CAMPAIGN]);

    // The answer is: "Reload the page in a minute and press again to record it". So that is what he does.
    const presses = [await returned()];
    for (const wait of [60_000, 60_000, 3_600_000, 86_400_000]) {
      if (presses.at(-1)?.end === "done") break;
      c.net.tick(wait);
      presses.push(await returned());
    }
    expect(presses).toEqual([{ end: "done", says: "", wallet: 1 }]);
  });

  it("money that arrives while the panel shows the amount", async () => {
    await c.press("deploy");
    await c.press("fund");
    await c.press("close");
    const id = await c.contractId();
    const { end, says, wallet } = await returned(() => c.net.gift(id, "1"));
    expect({ end, says, wallet }).toEqual({
      end: "changed",
      says: "The escrow changed since this was shown. Check the amount and receiver, then press Sign and return again. Nothing was signed.",
      wallet: 0,
    });
  });
});
