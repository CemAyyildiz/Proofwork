import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * README, "Getting started": `cp .env.example .env`, fill it in, `pnpm keys:gen`, then
 * `pnpm accounts:prepare` and `pnpm db:migrate`. The template says to leave the host lines and
 * MIGRATION_DATABASE_URL empty. The app reads an empty line as "not set" (src/config/env.ts);
 * these commands have to do the same. No network: every way out is blocked in the child process.
 */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const NO_NET = `
import net from "node:net"; import tls from "node:tls"; import dns from "node:dns";
const no = () => { throw new Error("NO NETWORK IN THIS TEST"); };
globalThis.fetch = async () => no();
net.Socket.prototype.connect = no; net.connect = no; net.createConnection = no; tls.connect = no; dns.lookup = no;
`;

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "blank-env-"));
  writeFileSync(join(dir, "no-net.mjs"), NO_NET);
  const filled: Record<string, string> = {
    TW_API_KEY: "k".repeat(24),
    SESSION_SECRET: "s".repeat(64),
    ...Object.fromEntries(["PLATFORM_ADMIN_SECRET", "PLATFORM_OPS_SECRET", "DECISION_LEDGER_SECRET", "FUNDER_SECRET", "DISPUTE_RESOLVER_SECRET"].map((k) => [k, Keypair.random().secret()])),
  };
  const example = readFileSync(join(ROOT, ".env.example"), "utf8");
  writeFileSync(join(dir, "env"), example.replace(/^([A-Z_]+)=$/gm, (line, key: string) => (filled[key] ? `${key}=${filled[key]}` : line)));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The script as package.json starts it, with the env file above and nothing from this process but PATH. */
function run(script: string, ...args: string[]): string {
  const r = spawnSync(process.execPath, ["--conditions=react-server", `--env-file=${join(dir, "env")}`, "--import", join(dir, "no-net.mjs"), "--import", "tsx", `scripts/${script}`, ...args], {
    cwd: ROOT,
    env: { PATH: process.env["PATH"], HOME: process.env["HOME"] } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 60_000,
  });
  return `${r.stdout}\n${r.stderr}`;
}

describe("a .env made from .env.example, with the lines empty that the template says to leave empty", () => {
  it.each([
    ["pnpm accounts:prepare", "prepare-testnet-accounts.ts", []],
    ["pnpm spike", "escrow-spike.ts", []],
    ["pnpm escrow:close <contract> --no-record", "close-escrow.ts", [CONTRACT, "--no-record"]],
    ["pnpm escrow:close <contract> --record <tx>", "close-escrow.ts", [CONTRACT, "--record", "a".repeat(64)]],
    ["pnpm escrow:direct <contract>", "escrow-direct.ts", [CONTRACT]],
  ])("%s gets as far as the network", (_command, script, args) => {
    const said = run(script, ...args);
    expect(said).not.toMatch(/Invalid URL|invalid environment|issuer is invalid/i);
  }, 90_000);

  it("pnpm db:migrate falls back to DATABASE_URL, as the README says", async () => {
    vi.stubEnv("MIGRATION_DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL", "postgresql://user:password@host/proofwork?sslmode=require");
    const config = await import("../../drizzle.config").then(
      (m) => m.default as { dbCredentials?: { url?: string } },
      (e: Error) => e.message,
    );
    expect(config).toMatchObject({ dbCredentials: { url: "postgresql://user:password@host/proofwork?sslmode=require" } });
  });
});
