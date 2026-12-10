import { describe, expect, it } from "vitest";
import { cutText } from "@/escrow/text";

describe("cutText", () => {
  it("counts code points, so an emoji at the limit is kept whole", () => {
    const s = `${"a".repeat(499)}😀tail`;
    expect(cutText(s, 500)).toBe(`${"a".repeat(499)}😀`);
    // A UTF-16 slice would cut the emoji in half.
    expect(s.slice(0, 500)).not.toBe(cutText(s, 500));
  });

  it("leaves a short string alone and cuts a long one to exactly max code points", () => {
    expect(cutText("short", 500)).toBe("short");
    expect(Array.from(cutText("😀".repeat(600), 500))).toHaveLength(500);
  });
});
