import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { installedPackages, UNSTATED } from "../../scripts/third-party-notices";

/** public/third-party-notices.txt is committed and served as it is: `pnpm notices` writes it again. */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const notices = readFileSync(`${ROOT}/public/third-party-notices.txt`, "utf8");
const packages = installedPackages(ROOT);

describe("the third-party notices", () => {
  it("name every installed production package at its version (run `pnpm notices` after a dependency change)", () => {
    expect(packages.length).toBeGreaterThan(300);
    const listed = new Set(notices.split("\n"));
    expect(packages.filter((p) => !listed.has(`${p.name} ${p.version}`) && !listed.has(`  ${p.name} ${p.version}`)).map((p) => `${p.name} ${p.version}`)).toEqual([]);
  });

  it("carry the line and both licences that Reown asks for, and say that Proofwork changed its files", () => {
    expect(packages.some((p) => p.name === "@reown/appkit")).toBe(true);
    expect(notices).toContain("Portions © 2025 Reown, Inc. All Rights Reserved");
    expect(notices).toContain("REOWN COMMUNITY LICENSE AGREEMENT");
    expect(notices).toContain("WALLETCONNECT COMMUNITY LICENSE AGREEMENT");
    expect(notices).toMatch(/changed by Proofwork.*patches\/@reown__appkit-common/i);
  });

  it("let no package without a stated licence in unless somebody looked at it", () => {
    expect(packages.filter((p) => p.licence === null).map((p) => p.name).sort()).toEqual(Object.keys(UNSTATED).sort());
    for (const [name, note] of Object.entries(UNSTATED)) expect(notices).toContain(`${name} ${packages.find((p) => p.name === name)?.version}\n  ${note}`);
  });

  it("name licence and source where a package brings no licence text", () => {
    expect(notices).toMatch(/@lobstrco\/signer-extension-api \S+\n {2}GPL-3\.0, no licence text in the package\. Source: https:\/\//);
  });
});
