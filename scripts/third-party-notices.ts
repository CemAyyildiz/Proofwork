/**
 * Writes public/third-party-notices.txt: the packages Proofwork is built from, with the licence
 * texts they bring. Run `pnpm notices` after a dependency change and commit the result.
 * Texts come from the installed packages only; where one brings none, the file says so.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

interface Manifest {
  name: string;
  version: string;
  license?: unknown;
  licenses?: unknown;
  repository?: string | { url?: string };
  homepage?: string;
  os?: string[];
  cpu?: string[];
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

export interface InstalledPackage {
  name: string;
  version: string;
  /** As package.json states it; null when neither it nor a licence file says anything. */
  licence: string | null;
  source: string | null;
  texts: string[];
}

/** Packages that state no licence. A new one fails the test until somebody has looked at it. */
export const UNSTATED: Record<string, string> = {
  "@creit.tech/xbull-wallet-connect": "The package states no licence. Its repository, https://github.com/Creit-Tech/xBull-Wallet-Connect, is under AGPL-3.0.",
  "@hot-wallet/sdk": "The package states no licence, and neither does its repository, https://github.com/hot-dao/hot-sdk-js.",
  "@near-wallet-selector/core": "The package states no licence. Its repository is https://github.com/near/wallet-selector.",
};

const manifest = (dir: string) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Manifest;

/** Where `name` resolves from `dir`, the way Node looks for it. */
function resolve(dir: string, name: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (at === dirname(at)) return null;
  }
}

function licenceOf(p: Manifest): string | null {
  const one = (l: unknown): string => (typeof l === "string" ? l : ((l as { type?: string } | null)?.type ?? ""));
  const stated = Array.isArray(p.licenses) ? p.licenses.map(one).join(" OR ") : one(p.license ?? p.licenses);
  return stated || null;
}

function sourceOf(p: Manifest): string | null {
  const url = typeof p.repository === "string" ? p.repository : p.repository?.url;
  if (!url) return p.homepage ?? null;
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) return `https://github.com/${url}`;
  return url
    .replace(/^git\+/, "")
    .replace(/^(ssh:\/\/)?git@([^:/]+)[:/]/, "https://$2/")
    .replace(/^(git|http):\/\//, "https://")
    .replace(/^github:/, "https://github.com/")
    .replace(/\.git$/, "");
}

/** The licence and notice files of a package, or else the licence section of its README. */
function textsOf(dir: string): string[] {
  const files = readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile()).map((f) => f.name).sort();
  const clean = (text: string) => text.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").trim();
  const own = files.filter((f) => /^(licen[cs]e|copying|notice)/i.test(f)).map((f) => clean(readFileSync(join(dir, f), "utf8")));
  if (own.length > 0) return own;
  const readme = files.find((f) => /^readme/i.test(f));
  const section = readme && /^#+ *licen[cs]e.*\n([\s\S]*?)(?=^#|(?![\s\S]))/im.exec(readFileSync(join(dir, readme), "utf8"))?.[1];
  return section && /copyright/i.test(section) ? [clean(section)] : [];
}

/**
 * What package.json's dependencies pull in, by name and version. Packages built for one system
 * are left out, so that a Mac and a Linux machine get the same list; the file names them in words.
 */
export function installedPackages(root: string): InstalledPackage[] {
  const seen = new Set<string>();
  const found = new Map<string, InstalledPackage>();
  const visit = (dir: string, names: string[]) => {
    for (const name of names) {
      const at = resolve(dir, name);
      if (at === null || seen.has(at)) continue;
      seen.add(at);
      const p = manifest(at);
      if (p.os || p.cpu) continue;
      const texts = textsOf(at);
      const licence = licenceOf(p) ?? (texts.length > 0 ? "see its licence text" : null);
      found.set(`${p.name} ${p.version}`, { name: p.name, version: p.version, licence, source: sourceOf(p), texts });
      visit(at, Object.keys({ ...p.dependencies, ...p.optionalDependencies }));
    }
  };
  visit(root, Object.keys(manifest(root).dependencies ?? {}));
  const key = (p: InstalledPackage) => `${p.name} ${p.version}`;
  return [...found.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

export function noticesText(root: string): string {
  const packages = installedPackages(root);
  const patches = readdirSync(join(root, "patches")).sort();
  const rule = "=".repeat(78);

  const bare = packages.filter((p) => p.texts.length === 0);
  const bareLines = bare.map((p) => {
    const note = UNSTATED[p.name];
    if (note) return `${p.name} ${p.version}\n  ${note}`;
    return `${p.name} ${p.version}\n  ${p.licence}, no licence text in the package.${p.source ? ` Source: ${p.source}` : ""}`;
  });

  const byText = new Map<string, InstalledPackage[]>();
  for (const p of packages) {
    if (p.texts.length === 0) continue;
    const text = p.texts.join("\n\n");
    byText.set(text, [...(byText.get(text) ?? []), p]);
  }
  const licences = [...byText].map(([text, users]) => `${rule}\n${users.map((p) => `  ${p.name} ${p.version}`).join("\n")}\n${rule}\n\n${text}`);

  return `THIRD-PARTY NOTICES

Proofwork's own source is under the MIT License. It is built from the packages below, which
keep their own licences. This file is written by scripts/third-party-notices.ts.

REOWN AND WALLETCONNECT

Portions © 2025 Reown, Inc. All Rights Reserved

Phone wallets connect through Reown AppKit and WalletConnect, by Reown, Inc. The Reown
Community License and the WalletConnect Community License are both below.

PACKAGES CHANGED BY PROOFWORK

${patches.map((f) => `Changed by Proofwork: ${f.replace(/\.patch$/, "").replace("__", "/")}, see patches/${f}`).join("\n")}

The patches are in Proofwork's repository. Those to @reown packages fall under Reown's licence.

PACKAGES BUILT FOR ONE SYSTEM

The server also uses compiled packages that differ by system and are not listed by version:
@img/sharp-* (Apache-2.0) with @img/sharp-libvips-* (LGPL-3.0-or-later),
source https://github.com/lovell/sharp-libvips, and @next/swc-* (MIT).

INSTALLED, BUT LEFT OUT OF THE SITE

@openzeppelin/relayer-plugin-channels and @openzeppelin/relayer-sdk bring the AGPL-3.0 text.
They are an optional part of @sub-rosa/sdk that Proofwork does not use: the build puts a
stand-in module in their place (next.config.ts).

FONTS

Geist and Geist Mono (https://github.com/vercel/geist-font) and Anybody
(https://github.com/Etcetera-Type-Co/Anybody) are under the SIL Open Font License 1.1.

PACKAGES THAT BRING NO LICENCE TEXT

${bareLines.join("\n")}

LICENCE TEXTS, EACH AFTER THE PACKAGES IT CAME WITH

${licences.join("\n\n")}
`;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  mkdirSync(join(root, "public"), { recursive: true });
  writeFileSync(join(root, "public/third-party-notices.txt"), noticesText(root));
}
