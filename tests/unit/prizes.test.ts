import { describe, expect, it } from "vitest";
import { allEqual, describePrizes, equalSplit, largestPrize, MAX_PRIZES, ordinal, prizeFor, prizeSum, shortfall } from "@/domain/prizes";

describe("prizes", () => {
  it("adds up and picks the largest in stroops", () => {
    expect(prizeSum(["50", "30.5", "0.0000001"])).toBe("80.5000001");
    expect(largestPrize(["20", "50", "30"])).toBe("50");
  });

  it("gives the prize for a 1-based place and nothing outside the list", () => {
    const prizes = ["50", "30", "20"];
    expect(prizeFor(prizes, 1)).toBe("50");
    expect(prizeFor(prizes, 3)).toBe("20");
    expect(prizeFor(prizes, 0)).toBeNull();
    expect(prizeFor(prizes, 4)).toBeNull();
    expect(prizeFor(prizes, 1.5)).toBeNull();
  });

  it("splits a total equally in whole stroops; what does not divide is left for the remainder", () => {
    expect(equalSplit("100", 4)).toEqual(["25", "25", "25", "25"]);
    expect(equalSplit("100", 3)).toEqual(["33.3333333", "33.3333333", "33.3333333"]);
    expect(prizeSum(equalSplit("100", 3))).toBe("99.9999999");
    expect(equalSplit("0.0000002", 3)).toEqual([]);
    expect(equalSplit("", 3)).toEqual([]);
    expect(equalSplit("100", 0)).toEqual([]);
    expect(equalSplit("100", MAX_PRIZES + 1)).toEqual([]);
  });

  it("says when the budget cannot pay them all, also when Trustless Work cuts it a stroop short", () => {
    expect(shortfall("100", ["50", "30", "20"])).toBeNull();
    expect(shortfall("100", ["50", "30", "20.0000001"])).toBe("the prizes add up to more than the budget");
    // 0.41 × 10^7 is 4099999.9999999995 in floating point; 0.21 and 0.2 come out whole.
    expect(shortfall("0.41", ["0.21", "0.2"])).toMatch(/^make the budget 0\.01 USDC larger: .*0\.0000001 USDC short.*last prize/);
    expect(shortfall("0.42", ["0.21", "0.2"])).toBeNull();
    // One prize as large as the budget is cut exactly as the budget is.
    expect(shortfall("0.41", ["0.41"])).toBeNull();
    expect(shortfall("0.41", ["0.25"])).toBeNull();
  });

  it("no whole budget is refused for that, however it is split", () => {
    for (let budget = 1; budget <= 300; budget++) {
      for (let winners = 1; winners <= MAX_PRIZES; winners++) expect(shortfall(String(budget), equalSplit(String(budget), winners)), `${budget} between ${winners}`).toBeNull();
    }
  });

  it("names places in English", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 49].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "23rd", "49th"]);
  });

  it("writes the list in one line, collapsing equal prizes", () => {
    const usdc = (a: string) => `${a} USDC`;
    expect(describePrizes(["50", "30", "20"], usdc)).toBe("1st 50 USDC · 2nd 30 USDC · 3rd 20 USDC");
    expect(describePrizes(["10", "10.0", "10"], usdc)).toBe("3 × 10 USDC");
    expect(describePrizes(["10"], usdc)).toBe("1st 10 USDC");
    expect(allEqual(["5", "5.0000000"])).toBe(true);
    expect(allEqual(["5", "4"])).toBe(false);
  });
});
