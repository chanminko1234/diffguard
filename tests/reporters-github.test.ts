import { describe, expect, it } from "vitest";
import {
  escapeGithubData,
  escapeGithubProperty,
  formatGithubReport,
} from "../src/reporters/github.js";
import type { AuditResult } from "../src/types/findings.js";

describe("github reporter", () => {
  it("escapes property and data characters per GitHub workflow command spec", () => {
    expect(escapeGithubProperty("a:b,c%d\ne\rf")).toBe(
      "a%3Ab%2Cc%25d%0Ae%0Df",
    );
    expect(escapeGithubData("100% fail\nline2\rline3")).toBe(
      "100%25 fail%0Aline2%0Dline3",
    );
  });

  it("formats high as ::error, medium as ::warning (or ::error in strict), and low as ::notice", () => {
    const baseResult: AuditResult = {
      mode: "base",
      baseRef: "origin/main",
      configPath: null,
      filesScanned: 2,
      filesIgnored: 0,
      skippedFiles: [
        {
          path: "dist/huge.js",
          reason: "Diff size (300000 bytes) exceeds maxFileSizeBytes (200000 bytes)",
        },
      ],
      addedLinesScanned: 10,
      findings: [
        {
          ruleId: "hardcoded-secrets",
          severity: "high",
          category: "secret",
          file: "src/auth.ts",
          line: 12,
          title: "Hardcoded key: prod, v1",
          reason: "Secret exposed\nin diff.",
          suggestion: "Use env var 100%.",
          source: "deterministic",
        },
        {
          severity: "medium",
          category: "dangerous-logic",
          file: "src/orders.ts",
          line: 25,
          title: "Missing idempotency key",
          reason: "May double charge.",
          suggestion: "Add idempotency key.",
          source: "llm",
        },
        {
          severity: "low",
          category: "other",
          file: "src/util.ts",
          line: null,
          title: "Minor note",
          reason: "FYI.",
          suggestion: "Consider cleanup.",
          source: "llm",
        },
      ],
      counts: { high: 1, medium: 1, low: 1, total: 3 },
      strict: false,
      passed: false,
      exitCode: 1,
    };

    const output = formatGithubReport(baseResult);
    expect(output).toContain(
      "::error file=src/auth.ts,line=12,title=[hardcoded-secrets] Hardcoded key%3A prod%2C v1::Secret exposed%0Ain diff. Suggestion: Use env var 100%25.",
    );
    expect(output).toContain(
      "::warning file=src/orders.ts,line=25,title=Missing idempotency key::May double charge. Suggestion: Add idempotency key.",
    );
    expect(output).toContain(
      "::notice file=src/util.ts,title=Minor note::FYI. Suggestion: Consider cleanup.",
    );
    expect(output).toContain(
      "::notice file=dist/huge.js,title=diffguard%20skipped%20file::Diff size (300000 bytes) exceeds maxFileSizeBytes (200000 bytes)",
    );
    expect(output).toContain(
      "::notice title=diffguard::diffguard FAIL — 1 high, 1 medium, 1 low",
    );

    const strictOutput = formatGithubReport({ ...baseResult, strict: true });
    expect(strictOutput).toContain(
      "::error file=src/orders.ts,line=25,title=Missing idempotency key::",
    );
  });
});
