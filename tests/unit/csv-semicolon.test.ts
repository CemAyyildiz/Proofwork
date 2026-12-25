import { describe, expect, it, vi } from "vitest";
import { toCsv } from "@/lib/csv";

vi.mock("server-only", () => ({}));
vi.mock("@/db/client", () => ({ db: undefined }));

/**
 * Excel splits a .csv at the list separator of the system's language, which is
 * a semicolon in Turkish, German, French and others. There a semicolon (or a
 * line break) inside a note or a name starts a new cell, and what follows it
 * would be read as a formula.
 */
const FORMULA = /^[=+\-@]/;
/** The cells such a spreadsheet makes of the file. A quote counts only where a cell begins with it: `""=1+1` is the text `=1+1`. */
function cellsSplitAtSemicolons(csv: string): string[] {
  const cells: string[] = [];
  // The quoted beginning, if there is one, and what follows it up to the separator.
  const cell = /(?:"((?:[^"]|"")*)"?)?([^;\r\n]*)(?:[;\r\n]|$)/y;
  while (cell.lastIndex < csv.length) {
    const [, quoted = "", rest = ""] = cell.exec(csv)!;
    cells.push(quoted.replaceAll('""', '"') + rest);
  }
  return cells;
}
const formulas = (csv: string) => cellsSplitAtSemicolons(csv).filter((cell) => FORMULA.test(cell));

describe("a CSV opened where the list separator is a semicolon", () => {
  it("runs nothing out of a reviewer's note in the review log", () => {
    const row = (note: string) => toCsv(["campaign_slug", "note", "decision_hash"] as const, [{ campaign_slug: "camp-1", note, decision_hash: "6a72" }]);
    expect(formulas(row("=1+1"))).toEqual([]);
    expect(formulas(row("Reads well;=1+1;thank you"))).toEqual([]);
    expect(formulas(row("Reads well\n=1+1;thank you"))).toEqual([]);
  });

  it.each(['Reads well;"=1+1;thank you', 'Reads well\n"=1+1;thank you', 'Reads well; " "=1+1', 'Reads well;""=1+1;"'])("runs nothing out of a note with a quote before the formula: %j", (note) => {
    expect(formulas(toCsv(["campaign_slug", "note", "decision_hash"] as const, [{ campaign_slug: "camp-1", note, decision_hash: "6a72" }]))).toEqual([]);
  });

  it("runs nothing out of a display name in the operator's list of X accounts", async () => {
    const { xConnectedCsv } = await import("@/services/x-connected");
    for (const displayName of ["Ada;=1+1;", 'Ada;"=1+1;']) {
      const csv = xConnectedCsv([{ pubkey: "GABC", xUserId: "111", connectedAt: new Date("2026-12-20T10:00:00Z"), displayName, telegram: null, blocked: false }]);
      expect(formulas(csv)).toEqual([]);
    }
  });
});
