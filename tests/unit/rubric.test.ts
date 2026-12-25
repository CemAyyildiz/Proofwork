import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DISCLOSURE } from "@/domain/disclosure";
import { DISCLOSURE_GUIDANCE, evaluate, MAX_SIGNAL_SECONDS, PASS_THRESHOLD, REASON_LABELS, reasonCodeSchema, reasonLabel, RUBRIC_VERSION, secondsPerSignalSchema, SIGNALS, validateReason, type Signals } from "@/domain/rubric";
import { ledgerKey } from "@/ledger/canonical";

const allPass: Signals = {
  account_genuine: true,
  content_original: true,
  task_done: true,
  follows_brief: true,
  single_account: true,
  not_spam: true,
};

describe("rubric", () => {
  it("passes at 4 of 6 and fails at 3 of 6", () => {
    expect(evaluate(allPass).outcome).toBe("PASS");
    expect(evaluate({ ...allPass, not_spam: false, single_account: false }).outcome).toBe("PASS");
    expect(evaluate({ ...allPass, not_spam: false, single_account: false, task_done: false }).outcome).toBe("FAIL");
  });

  it("requires R00_PASS for a pass and a failed-signal code for a fail", () => {
    expect(validateReason(allPass, "R00_PASS").ok).toBe(true);
    expect(validateReason(allPass, "R06_SPAM").ok).toBe(false);
    const fail: Signals = { ...allPass, content_original: false, task_done: false, not_spam: false };
    expect(validateReason(fail, "R02_ORIGINAL").ok).toBe(true);
    expect(validateReason(fail, "R01_ACCOUNT").ok).toBe(false);
    expect(validateReason(fail, "R00_PASS").ok).toBe(false);
  });

  const readDoc = () => readFileSync(fileURLToPath(new URL("../../README.md", import.meta.url)), "utf8");

  it("keeps the README rubric in sync with the code", () => {
    const doc = readDoc();
    const phrases = new Set([
      ...SIGNALS.map((s) => `${s.label} · fail code \`${s.failCode}\``),
      ...reasonCodeSchema.options,
      ledgerKey("<id>", true),
    ]);
    const counts = [`${PASS_THRESHOLD} of ${SIGNALS.length}`, `${PASS_THRESHOLD - 1} or fewer`];
    const missing = [
      ...[...phrases].filter((item) => !doc.includes(item)),
      ...counts.filter((item) => !new RegExp(`\\b${item}\\b`).test(doc)),
    ];
    expect(missing, `missing from the README rubric: ${missing.join(", ")}`).toEqual([]);
  });

  it("takes each signal's question and fail text verbatim from the README rubric", () => {
    const doc = readDoc();
    // The question line and the start of the "Counts as fail" cell, exactly as the reviewer guide shows them.
    const missing = SIGNALS.flatMap((s) => [`*Question: ${s.question}*`, `| ${s.failsWhen} *E.g.`]).filter((t) => !doc.includes(t));
    expect(missing, `not verbatim in the README rubric: ${missing.join(" / ")}`).toEqual([]);
  });

  it("quotes the current version and each v2 guidance verbatim in the README rubric", () => {
    const doc = readDoc();
    expect(doc).toContain(`**Current version: ${RUBRIC_VERSION}.**`);
    expect(doc).toContain(`Full reviewer guide (${RUBRIC_VERSION})`);
    const guided = SIGNALS.filter((s) => s.v2Guidance !== null);
    expect(guided.map((s) => s.id)).toEqual(["account_genuine", "content_original", "single_account"]);
    const missing = guided.map((s) => `*Rubric v2: ${s.v2Guidance}*`).filter((t) => !doc.includes(t));
    expect(missing, `not verbatim in the README rubric: ${missing.join(" / ")}`).toEqual([]);
  });

  it("tells the reviewer what contributors are told about labelling the post, and that a missing label changes no answer by itself", () => {
    expect(DISCLOSURE_GUIDANCE).toContain(DISCLOSURE);
    expect(DISCLOSURE_GUIDANCE).toContain("A missing label is a reason to answer no only when the brief asks for one.");
    // The README guide quotes it under signal 4; once there, it must be this text.
    expect(readDoc()).toContain(`*${DISCLOSURE_GUIDANCE}*`);
  });

  it("labels every reason code and passes an unknown code through", () => {
    expect(Object.keys(REASON_LABELS).sort()).toEqual([...reasonCodeSchema.options].sort());
    expect(reasonLabel("R03_TASK")).toBe("R03_TASK · Task not done");
    expect(reasonLabel("R99_UNKNOWN")).toBe("R99_UNKNOWN");
  });
});

describe("secondsPerSignalSchema", () => {
  it("accepts rubric signal ids with whole seconds up to a day, and an empty map", () => {
    expect(secondsPerSignalSchema.parse({})).toEqual({});
    expect(secondsPerSignalSchema.parse({ account_genuine: 0, not_spam: MAX_SIGNAL_SECONDS })).toEqual({ account_genuine: 0, not_spam: MAX_SIGNAL_SECONDS });
  });

  it.each([
    ["an unknown key", { evil_key: 1 }],
    ["a negative value", { task_done: -1 }],
    ["a fraction", { task_done: 1.5 }],
    ["more than a day", { task_done: MAX_SIGNAL_SECONDS + 1 }],
    ["a string", { task_done: "5" }],
  ])("refuses %s", (_label, value) => {
    expect(secondsPerSignalSchema.safeParse(value).success).toBe(false);
  });

  it("never carries a __proto__ key through to what is stored", () => {
    const parsed = secondsPerSignalSchema.safeParse(JSON.parse('{"__proto__": 1}'));
    expect(parsed.success ? Object.keys(parsed.data) : []).toEqual([]);
  });
});
