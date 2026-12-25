import { describe, expect, it } from "vitest";
import { addAmounts, assertPositiveAmount, fromApiAmount, fromStroops, isTwAmount, subAmounts, toApiAmount, toStroops, twStroops } from "@/escrow/amount";

describe("amount", () => {
  it("round-trips decimal strings through stroops without float error", () => {
    expect(toStroops("10")).toBe(100_000_000n);
    expect(toStroops("0.1")).toBe(1_000_000n);
    expect(fromStroops(toStroops("123.4567891"))).toBe("123.4567891");
    expect(addAmounts("0.1", "0.2")).toBe("0.3");
    expect(subAmounts("10", "2.5")).toBe("7.5");
  });

  it("rejects malformed and non-positive amounts", () => {
    expect(() => toStroops("1e5")).toThrow();
    expect(() => toStroops("-1")).toThrow();
    expect(toStroops("0")).toBe(0n);
    expect(() => assertPositiveAmount("0")).toThrow();
    expect(() => toApiAmount("0.0")).toThrow();
    expect(() => toStroops("1.12345678")).toThrow();
    expect(() => subAmounts("1", "2")).toThrow();
  });

  it("converts to and from the provider number type exactly", () => {
    expect(toApiAmount("10.5")).toBe(10.5);
    expect(fromApiAmount(10.5)).toBe("10.5");
    expect(fromApiAmount(0)).toBe("0");
  });

  it("takes no amount from the provider that no escrow can hold", () => {
    for (const n of [-0.0000001, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => fromApiAmount(n)).toThrow(`provider returned invalid amount ${n}`);
  });
});

describe("what Trustless Work writes for a decimal", () => {
  it("is the exact stroops when the number converts exactly", () => {
    expect(twStroops("100")).toEqual([1_000_000_000n]);
    expect(twStroops("0.6")).toEqual([6_000_000n]);
    expect(twStroops("0.0000001")).toEqual([1n]);
  });

  it("also allows the stroop next to it when n * 10^7 is not exact in floating point, and nothing further", () => {
    expect(0.41 * 1e7).toBe(4_099_999.9999999995);
    expect(twStroops("0.41").sort()).toEqual([4_099_999n, 4_100_000n]);
    expect(isTwAmount(4_099_999n, "0.41")).toBe(true);
    expect(isTwAmount(4_100_000n, "0.41")).toBe(true);
    expect(isTwAmount(4_099_998n, "0.41")).toBe(false);
    expect(isTwAmount(4_100_001n, "0.41")).toBe(false);
    // Over 1e7 too: 0.07 * 1e7 = 700000.0000000001 allows one stroop over, not under.
    expect(twStroops("0.07").sort()).toEqual([700_000n, 700_001n]);
  });
});
