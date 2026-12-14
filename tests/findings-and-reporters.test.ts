import { describe, expect, it } from "vitest";
import { formatJsonReport } from "../src/reporters/json.js";
import { formatTerminalReport } from "../src/reporters/terminal.js";
import {
  countFindings,
  FindingSchema,
  LlmFindingsResponseSchema,
  shouldFailAudit,
  sortFindings,
  type AuditResult,
  type Finding,
} from "../src/types/findings.js";

const sampleFindings: Finding[] = [
  {
    severity: "low",
    category: "other",
    file: "src/z.ts",
    line: 5,
    title: "Debug log left in code",
    reason: "Console logging may leak internal state.",
    suggestion: "Remove console.log or use a structured logger.",
    source: "deterministic",
  },
  {
    severity: "high",
    category: "secret",
    file: "src/config.ts",
    line: 12,
    title: "Hardcoded API key",
    reason: "Credentials committed to git can be extracted from history.",
    suggestion: "Load the API key from environment variables.",
    source: "deterministic",
  },
  {
    severity: "medium",
    category: "dangerous-logic",
    file: "src/auth.ts",
    line: 42,
    title: "Auth check bypassed on fallback",
    reason: "Fallback branch returns true without verifying signature.",
    suggestion: "Default to denying access when verification fails.",
    source: "llm",
  },
];

describe("findings schema and helpers", () => {
  it("validates findings and LLM responses with zod", () => {
    for (const finding of sampleFindings) {
      expect(FindingSchema.parse(finding)).toEqual(finding);
    }

    const llmPayload = { findings: sampleFindings };
    expect(LlmFindingsResponseSchema.parse(llmPayload)).toEqual(llmPayload);
  });

  it("sorts findings by severity descending, then file and line", () => {
    const sorted = sortFindings(sampleFindings);
    expect(sorted.map((f) => f.severity)).toEqual(["high", "medium", "low"]);
  });

  it("counts findings by severity", () => {
    expect(countFindings(sampleFindings)).toEqual({
      high: 1,
      medium: 1,
      low: 1,
      total: 3,
    });
  });

  it("enforces strict vs default exit criteria", () => {
    const mediumOnly = sampleFindings.filter((f) => f.severity === "medium");
    const lowOnly = sampleFindings.filter((f) => f.severity === "low");

    expect(shouldFailAudit(sampleFindings, false)).toBe(true);
    expect(shouldFailAudit(mediumOnly, false)).toBe(false);
    expect(shouldFailAudit(mediumOnly, true)).toBe(true);
    expect(shouldFailAudit(lowOnly, true)).toBe(false);
  });
});

describe("reporters", () => {
  const result: AuditResult = {
    mode: "base",
    baseRef: "main",
    configPath: null,
    filesScanned: 2,
    filesIgnored: 1,
    addedLinesScanned: 18,
    findings: sortFindings(sampleFindings),
    counts: countFindings(sampleFindings),
    strict: true,
    passed: false,
    exitCode: 1,
  };

  it("formats readable terminal output without ANSI codes when color=false", () => {
    const output = formatTerminalReport(result, { color: false });

    expect(output).toContain("diffguard (base main...HEAD)");
    expect(output).toContain("2 files scanned | 18 added lines | 1 ignored");
    expect(output).toContain("[HIGH] Hardcoded API key (secret, deterministic)");
    expect(output).toContain("Location:   src/config.ts:12");
    expect(output).toContain(
      "Summary: FAIL — 1 high, 1 medium, 1 low (strict mode)",
    );
  });

  it("formats valid JSON output", () => {
    const json = formatJsonReport(result);
    const parsed = JSON.parse(json) as AuditResult;

    expect(parsed.mode).toBe("base");
    expect(parsed.baseRef).toBe("main");
    expect(parsed.findings).toHaveLength(3);
    expect(parsed.findings[0]?.severity).toBe("high");
    expect(parsed.exitCode).toBe(1);
  });
});
