import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MoneyCallError } from "@/components/money-call";
import { describeRelease, releaseSelected } from "@/components/release-flow";
import { AppError } from "@/lib/errors";
import { errorResponse } from "@/lib/http";
import { contestOnNet, said, type Contest } from "./contest-on-net";

/**
 * Two winners were approved a moment ago, and the RPC node that answers the
 * first press of Release does not show the approval yet. The server builds
 * nothing, so the wallet is never asked. The page must not describe that as a
 * payout that went out and waits for its confirmation.
 */
let c: Contest;
beforeEach(async () => {
  c = await contestOnNet();
  await c.press("deploy");
  await c.press("fund");
  for (const n of [1, 2]) {
    await c.passed(n);
    c.net.tick(60 * 60_000);
  }
  await c.approve(1);
  await c.approve(2);
});
afterEach(() => c.leave());

/** The answer of the money route as the page gets it. */
async function asThePageGetsIt<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (e) {
    const res = errorResponse(e);
    const { message, details } = (await res.json()) as { message: string; details: Record<string, unknown> | null };
    throw new MoneyCallError(message, res.status, details ?? {});
  }
}

/** One press of Release for both winners: what the page says, and how often the wallet was asked. */
async function pressed(): Promise<{ asked: number; unsent: number; headline: string | null; detail: string }> {
  let asked = 0;
  const result = await releaseSelected({
    submissionIds: ["sub_1", "sub_2"],
    prepare: () => asThePageGetsIt(c.prepare("release")),
    sign: async (xdr) => ((asked += 1), xdr),
    submit: async () => {
      throw new Error("nothing is submitted here");
    },
  });
  const { headline, detail } = describeRelease(result, 2);
  return { asked, unsent: result.unsent, headline, detail };
}

const NOT_YET = "Release stopped: the escrow does not show the approval of s1 yet, so nothing was built. Reload the page in a minute and press Release again.";

describe("a release the escrow does not show the approval of yet", () => {
  it("is not described as a payout that went out, and nobody is asked to leave the winner out", async () => {
    c.net.rpc = 60_000;
    // Nothing was built, signed or sent for either of the two.
    expect(await pressed()).toEqual({ asked: 0, unsent: 2, headline: null, detail: NOT_YET });
    c.net.rpc = 0;
    expect(await said(c.prepare("release"))).toBe("done");
  });

  describe("when that node shows the prize, and not its approval", () => {
    beforeEach(async () => {
      const prize = async (behind: number) => {
        c.net.rpc = behind;
        return (await c.net.readOnChain(await c.contractId())).milestones[1];
      };
      let behind = 0;
      while ((await prize(behind))?.approved) behind += 1_000;
      expect(await prize(behind)).toMatchObject({ approved: false, released: false });
    });

    it("the provider that sees the approval builds the release", async () => {
      expect(await said(c.prepare("release"))).toBe("done");
    });

    it("and one that does not is not quoted: the way out is the same", async () => {
      vi.spyOn(c.net, "buildRelease").mockRejectedValue(new AppError("ESCROW", "Trustless Work refused the request (error 400)"));
      expect(await pressed()).toEqual({ asked: 0, unsent: 2, headline: null, detail: NOT_YET });
    });
  });
});
