import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** A patch with its hash, as pnpm-lock.yaml lists it. */
const PATCH = /^ {2}'?([^\s']+)'?:\n {4}hash: ([0-9a-f]+)\n {4}path: (\S+)$/gm;

/** Whether the package in `dir` holds each part of `patch`, with the lines around it. */
function holds(dir: string, patch: string): boolean {
  return patch.split(/^diff --git .*$/m).slice(1).every((file) => {
    const text = readFileSync(join(dir, /^\+\+\+ b\/(.+)$/m.exec(file)?.[1] ?? ""), "utf8");
    const parts = file.split(/^@@ .*$/m).slice(1);
    return parts.every((part) => text.includes(part.split("\n").filter((line) => /^[ +]/.test(line)).map((line) => line.slice(1)).join("\n")));
  });
}

/** The files under patches/ that a copy of their package lacks. pnpm names a copy after the package and the hash of its patch. */
export function missingPatches(root: string): string[] {
  const store = join(root, "node_modules/.pnpm");
  const installed = readdirSync(store);
  return [...readFileSync(join(root, "pnpm-lock.yaml"), "utf8").matchAll(PATCH)].flatMap(([, id = "", hash = "", path = ""]) => {
    const copies = installed.filter((dir) => dir.startsWith(`${id.replace("/", "+")}_patch_hash=${hash.slice(0, 16)}`));
    const name = id.slice(0, id.lastIndexOf("@"));
    const patch = readFileSync(join(root, path), "utf8");
    return copies.length > 0 && copies.every((dir) => holds(join(store, dir, "node_modules", name), patch)) ? [] : [path];
  });
}

/**
 * Runs before `next build` (package.json). pnpm installed over an older node_modules puts a
 * package whose patch changed there without the patch, and says nothing. This stops such a
 * build. Exit codes: 0 every patch is in · 1 one is missing.
 */
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const missing = missingPatches(fileURLToPath(new URL("..", import.meta.url)));
  if (missing.length > 0) {
    process.stderr.write(`patch check: the installed packages lack ${missing.join(", ")}. Delete node_modules and install again; on Vercel, redeploy without the build cache. The live deployment was not changed.\n`);
    process.exit(1);
  }
  process.stdout.write("patch check: every patch is in\n");
}
