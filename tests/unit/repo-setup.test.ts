import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import pkg from "../../package.json";

/** The files that ship the product: a mistake in one is seen only after the merge. */
const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");

/** The `key: value` lines right under a top-level `name:` of a YAML file, quotes and comments off. */
function block(yaml: string, name: string): Record<string, string> {
  const body = new RegExp(`^${name}:\\n((?:[ #].*\\n|\\n)*)`, "m").exec(yaml)?.[1] ?? "";
  return Object.fromEntries([...body.matchAll(/^ {2}(?:"([^"]+)"|'([^']+)'|([^\s#"'][^:]*)): *(\S+)$/gm)].map((m) => [m[1] ?? m[2] ?? m[3], m[4]]));
}

/** The jobs of a workflow by name, each with its text. */
function jobs(yaml: string): Record<string, string> {
  const body = yaml.slice(yaml.indexOf("\njobs:\n") + 7);
  return Object.fromEntries(body.split(/^(?= {2}[a-z][a-z-]*:$)/m).map((text) => [/^ {2}([a-z-]+):/.exec(text)?.[1] ?? "", text]));
}

describe("the dependency pins", () => {
  it("are kept in one list, which the lockfile follows", () => {
    const pins = block(read("pnpm-workspace.yaml"), "overrides");
    expect(Object.keys(pins).length).toBeGreaterThan(5);
    expect(block(read("pnpm-lock.yaml"), "overrides")).toEqual(pins);
    expect(pkg).not.toHaveProperty("pnpm");
  });

  it("excuse no advisory whose fixed version is pinned", () => {
    expect(read("pnpm-workspace.yaml")).not.toContain("GHSA-ghv9-86vm-4v8m");
  });
});

describe("a build on Vercel", () => {
  // It starts from the last build's node_modules, where pnpm leaves a changed patch out without a word.
  // On 25 December 2026 both sites went live like that, and phones on a network that blocks .org got an empty wallet list.
  it("installs from scratch, and stops when a patch did not make it into the installed package", () => {
    expect(JSON.parse(read("vercel.json"))).toMatchObject({ installCommand: "rm -rf node_modules && pnpm install --frozen-lockfile" });
    expect(pkg.scripts.build).toMatch(/^tsx scripts\/patch-gate\.ts && .*next build$/);
  });
});

describe("CI", () => {
  const ci = jobs(read(".github/workflows/ci.yml"));

  it("asks for advisories in a job of its own, so one never hides a failing test, a secret or a broken build", () => {
    expect(Object.keys(ci)).toEqual(["audit", "check", "test", "race"]);
    expect(ci["audit"]).toContain("pnpm audit --audit-level=high");
    for (const step of ["scripts/hygiene.sh tracked", "pnpm typecheck", "pnpm lint", "pnpm build"]) expect(ci["check"]).toContain(step);
    expect(`${ci["check"]}${ci["test"]}${ci["race"]}`).not.toMatch(/pnpm audit|needs:/);
  });

  // Vercel builds and runs with the newest major that `engines` allows: an open range moves the site to
  // the next one with whatever is merged first, untested.
  it("tests and builds on the Node major the site runs on, which only a change here can raise", () => {
    const newest = Number(/^>=22\.12 <(\d+)$/.exec(pkg.engines.node)?.[1]) - 1;
    expect([...read(".github/workflows/ci.yml").matchAll(/node-version: (\S+)/g)].map((m) => Number(m[1]))).toEqual([newest, newest, newest]);
  });

  it("runs every shard of the tests, and all of them when one fails", () => {
    const test = ci["test"] ?? "";
    const shards = (/shard: \[([\d, ]+)\]/.exec(test)?.[1] ?? "").split(",").map(Number);
    expect(shards).toEqual(shards.map((_, i) => i + 1));
    expect(test).toContain(`--shard=\${{ matrix.shard }}/${shards.length}`);
    expect(test).toContain("fail-fast: false");
  });

  // Without the variable that file is skipped, and a skipped test is as green as one that passed.
  it("plays two servers against each other on a Postgres of its own", () => {
    const race = ci["race"] ?? "";
    expect(race).toMatch(/services:\n\s+postgres:\n\s+image: postgres:\d+\n/);
    expect(race).toContain("RACE_DATABASE_URL: postgres://postgres@localhost:5432/postgres\n");
    expect(race).toContain("run: pnpm test two-servers\n");
  });

  it("asks for advisories every day too, when nobody pushes", () => {
    const daily = read(".github/workflows/audit.yml");
    expect(daily).toMatch(/schedule:\n\s+- cron: "\d+ \d+ \* \* \*"/);
    expect(daily).toContain("pnpm audit --audit-level=high");
  });

  it("pins every action to a commit", () => {
    const dir = fileURLToPath(new URL("../../.github/workflows", import.meta.url));
    const used = readdirSync(dir).flatMap((f) => [...read(`.github/workflows/${f}`).matchAll(/uses: (\S+)/g)].map((m) => m[1] as string));
    expect(used.length).toBeGreaterThan(0);
    for (const action of used) expect(action).toMatch(/@[0-9a-f]{40}$/);
  });
});
