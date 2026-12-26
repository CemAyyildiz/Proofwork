import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { missingPatches } from "../../scripts/patch-gate";

/**
 * pnpm installed over an older node_modules puts a package whose patch changed there without
 * the patch, and says nothing. Vercel starts every build from the last one's node_modules.
 */
const HASH = "1680569dfb6db6324c06c27b9c98fe1eb769cbc836f5c384b9ce0788772889ab";
const LOCK = `lockfileVersion: '9.0'

patchedDependencies:
  '@reown/appkit-common@1.8.21':
    hash: ${HASH}
    path: patches/@reown__appkit-common@1.8.21.patch

importers:
`;
const PATCH = `diff --git a/dist/constants.js b/dist/constants.js
index b6f6078..8376709 100644
--- a/dist/constants.js
+++ b/dist/constants.js
@@ -1,3 +1,4 @@
+// Changed by Proofwork
 export const Constants = {
-    API: 'https://api.example.org',
+    API: 'https://api.example.com',
 
@@ -9,2 +10,2 @@
-    LAST: 1,
+    LAST: 2,
 };
`;
const PATCHED = "// Changed by Proofwork\nexport const Constants = {\n    API: 'https://api.example.com',\n\n    MORE: 0,\n    LAST: 2,\n};\n";
const ORIGINAL = "export const Constants = {\n    API: 'https://api.example.org',\n\n    MORE: 0,\n    LAST: 1,\n};\n";

describe("the check that every patch is in the installed packages", () => {
  let root: string;
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  /** A copy of the package as pnpm stores it: the hash of its patch is in the folder's name, cut short when the name gets long. */
  const install = (hash: string, text: string, peers = "") =>
    put(`node_modules/.pnpm/@reown+appkit-common@1.8.21_patch_hash=${hash.slice(0, 48)}${peers}/node_modules/@reown/appkit-common/dist/constants.js`, text);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "patch-gate-"));
    put("pnpm-lock.yaml", LOCK);
    put("patches/@reown__appkit-common@1.8.21.patch", PATCH);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is content when every copy holds the whole patch", () => {
    install(HASH, PATCHED, "_a");
    install(HASH, PATCHED, "_b");
    expect(missingPatches(root)).toEqual([]);
  });

  it("names the patch when the new copy came without it, whatever an older copy beside it holds", () => {
    install("0ccbe41b".padEnd(64, "0"), PATCHED);
    install(HASH, ORIGINAL);
    expect(missingPatches(root)).toEqual(["patches/@reown__appkit-common@1.8.21.patch"]);
  });

  it("names it when one of two copies came without it, or only a part of the patch is there", () => {
    install(HASH, PATCHED, "_a");
    install(HASH, ORIGINAL, "_b");
    expect(missingPatches(root)).toHaveLength(1);
    install(HASH, PATCHED.replace("LAST: 2", "LAST: 1"), "_b");
    expect(missingPatches(root)).toHaveLength(1);
  });

  it("names it when the package is not installed at all", () => {
    mkdirSync(join(root, "node_modules/.pnpm"), { recursive: true });
    expect(missingPatches(root)).toHaveLength(1);
  });

  it("finds all of this repository's patches in what is installed here", () => {
    expect(missingPatches(fileURLToPath(new URL("../..", import.meta.url)))).toEqual([]);
  });
});
