import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** scripts/hygiene.sh on a throwaway repository: what the pre-commit hook and CI both refuse. */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "scripts/hygiene.sh");
/** Put together here, so that this file does not hold what the script looks for. */
const TOKEN = ["gh", "p_", "a1B2".repeat(9)].join("");
const SEED = "S" + "ABCDEFG234567".repeat(5).slice(0, 55);
const KEY_BLOCK = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
const ADDRESS = "C" + "ABCDEFG234567".repeat(5).slice(0, 55);
const VALUE = "x7Qa".repeat(8);

let repo: string;
/** Without the variables git sets for a hook, which would point these commands at the real repository. */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))) as NodeJS.ProcessEnv;
const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: repo, env, stdio: "pipe" });
const run = (mode: string) => spawnSync("bash", [SCRIPT, mode], { cwd: repo, env, encoding: "utf8" });

function stage(path: string, text: string) {
  mkdirSync(dirname(join(repo, path)), { recursive: true });
  writeFileSync(join(repo, path), text);
  git("add", "-f", path);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "hygiene-"));
  git("init", "-q");
  stage("README.md", "# Proofwork\n");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

describe.each(["staged", "tracked"])("hygiene.sh %s", (mode) => {
  it("passes a clean tree, with the example environment and contract addresses in it", () => {
    stage(".env.example", "TW_API_KEY=\n");
    stage("fixture.json", `{ "token": "${ADDRESS}" }\n`);
    expect(run(mode)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([
    ["an API token", `const x = "${TOKEN}";\n`],
    ["a quoted secret", `const api_key = "${"x7".repeat(10)}";\n`],
    ["a Stellar secret seed", `${SEED}\n`],
    ["a private key block", `${KEY_BLOCK}\n`],
  ])("refuses %s, names the file and never repeats the value", (_name, text) => {
    stage("src/a.ts", text);
    const r = run(mode);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/possible secret.*src\/a\.ts/);
    expect(r.stderr + r.stdout).not.toContain(text.trim());
  });

  it.each([
    ["the Trustless Work key under its own name", "scripts/a.ts", `const TW_API_KEY = "${VALUE}";\n`],
    ["the session secret under its own name", "scripts/a.ts", `process.env.SESSION_SECRET = "${VALUE}";\n`],
    ["the X bearer token under its own name", "scripts/a.ts", `const env = { X_BEARER_TOKEN: '${VALUE}' };\n`],
    ["a camel-case apiKey", "src/a.ts", `const apiKey = "${VALUE}";\n`],
    ["a camel-case clientSecret", "src/a.ts", `const x = { clientSecret: "${VALUE}" };\n`],
    ["a key filled into the example environment", ".env.example", `# Trustless Work\nTW_API_KEY=${VALUE}\n`],
    ["an exported key", "notes.txt", `  export CRON_SECRET=${VALUE}\n`],
    ["a secret on a line that also names a public address", "src/a.ts", `const a = { funder: "${ADDRESS}", secret: "${VALUE}" };\n`],
    ["a secret in a file whose name has a letter outside ASCII", "src/özet.ts", `const apiKey = "${VALUE}";\n`],
    ["a secret on a line that starts with two plus signs", "src/a.ts", `++ b/apiKey = "${VALUE}";\n`],
  ])("refuses %s", (_name, path, text) => {
    stage(path, text);
    const r = run(mode);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(path);
    expect(r.stderr + r.stdout).not.toContain(VALUE);
  });

  it("passes the names without a value, and an address under a secret-looking name", () => {
    stage(".env.example", "TW_API_KEY=\nSESSION_SECRET=\nX_BEARER_TOKEN=\n");
    stage("src/a.ts", `const e = { TW_API_KEY: z.string().min(16), token: "${ADDRESS}" };\n`);
    expect(run(mode)).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([".env", ".env.local", "AGENTS.md", ".claude/settings.json", "_bmad/x.txt", "docs/plan.docx", "docs/notes.md", "docs/two words.md", "docs/özet.md", "Başvuru.docx"])("refuses the file %s", (path) => {
    stage(path, "x\n");
    const r = run(mode);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(path);
  });
});

describe("hygiene.sh staged", () => {
  it("looks at what is added, not at what a commit removes", () => {
    stage("src/a.ts", `${SEED}\n`);
    git("commit", "-qm", "old");
    stage("src/a.ts", "clean\n");
    expect(run("staged").status).toBe(0);
  });
});

describe("where the rules run", () => {
  it("is one script for the hook, CI, and a clone that installed", () => {
    const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
    expect(read(".githooks/pre-commit")).toContain("scripts/hygiene.sh staged");
    expect(read(".github/workflows/ci.yml")).toContain("bash scripts/hygiene.sh tracked");
    expect((JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts["prepare"]).toBe("git config core.hooksPath .githooks || true");
  });
});
