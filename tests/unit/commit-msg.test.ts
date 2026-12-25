import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** .githooks/commit-msg, which `pnpm install` switches on: no credit for a tool, and a conventional subject. */
const HOOK = fileURLToPath(new URL("../../.githooks/commit-msg", import.meta.url));
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "commit-msg-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function check(message: string) {
  const file = join(dir, "MSG");
  writeFileSync(file, message);
  const r = spawnSync("bash", [HOOK, file], { encoding: "utf8" });
  return { status: r.status, said: r.stderr };
}
const withTrailer = (trailer: string) => check(`fix: correct a date\n\n${trailer}\n`);

describe("commit-msg hook", () => {
  it.each(["Signed-off-by: Jane Doe <jane@gmail.com>", "Co-authored-by: Craig Miller <craig@example.org>", "Co-authored-by: Mert Kaya <mert@mailbox.org>", "Dates generated with a maintained table"])(
    "takes a person or a plain sentence: %s",
    (trailer) => {
      expect(withTrailer(trailer)).toEqual({ status: 0, said: "" });
    },
  );

  it.each([
    ["Co-Authored-By: Claude <noreply@", "anthropic.com>"],
    ["Co-authored-by: Copilot ", "<175728472+Copilot@users.noreply.github.com>"],
    ["Co-authored-by: ChatGPT ", "<x@example.org>"],
    ["Signed-off-by: AI ", "<x@example.org>"],
    ["Co-authored-by: some-ai ", "<x@example.org>"],
    ["Generated with ", "Claude Code"],
    ["generated with an AI ", "tool"],
  ])("refuses a tool: %s%s", (...parts) => {
    const r = withTrailer(parts.join(""));
    expect(r.status).toBe(1);
    expect(r.said).toContain("AI attribution is not allowed");
  });

  it("refuses a subject that is too long or not conventional", () => {
    expect(check(`fix: ${"x".repeat(68)}\n`).said).toContain("exceeds 72 characters");
    expect(check("Fixed the date\n").said).toContain("conventional commits");
    expect(check("feat(x)!: a breaking change\n")).toEqual({ status: 0, said: "" });
  });
});
