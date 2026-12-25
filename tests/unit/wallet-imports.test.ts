import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = resolve("src");

/** The packages a browser downloads with `entry`: every static import, followed through the app's own files. Types and `import()` cost a page nothing. */
function packagesOf(entry: string): Set<string> {
  const packages = new Set<string>();
  const seen = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const [, clause, from] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?:([^"';]*?)\s+from\s+)?"([^"]+)";/gm)) {
      if (clause?.startsWith("type ")) continue;
      if (!from!.startsWith("@/") && !from!.startsWith(".")) {
        packages.add(from!);
        continue;
      }
      const base = from!.startsWith("@/") ? join(SRC, from!.slice(2)) : resolve(dirname(file), from!);
      const found = [".ts", ".tsx", "/index.ts"].map((end) => base + end).find(existsSync);
      if (found === undefined) throw new Error(`${file} imports ${from}, which is not a file`);
      visit(found);
    }
  };
  visit(resolve(entry));
  return packages;
}

describe("the wallet button in every page's header", () => {
  it("brings no schema library, no Stellar SDK and no wallet kit with it", () => {
    const packages = [...packagesOf("src/components/wallet-button.tsx")];
    expect(packages).toContain("react");
    expect(packages.filter((p) => /^(zod|@stellar\/|@creit\.tech\/stellar-wallets-kit\/(sdk|modules|state))/.test(p))).toEqual([]);
  });
});
