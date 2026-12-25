import { describe, expect, it, vi } from "vitest";
import { runAudit } from "../src/cli.js";
import { getDefaultConfig } from "../src/config/loadConfig.js";
import { parseUnifiedDiff } from "../src/git/diff.js";
import type { LlmReviewer } from "../src/llm/index.js";
import {
  applyInlineSuppressions,
  parseIgnoreNextLineDirective,
  runDeterministicRules,
} from "../src/rules/index.js";
import type { Finding } from "../src/types/findings.js";

function makeDiff(filePath: string, addedLines: string[]): string {
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${addedLines.length} @@`,
    ...addedLines.map((line) => `+${line}`),
  ].join("\n");
}

describe("parseIgnoreNextLineDirective", () => {
  it("parses //, #, and -- comment prefixes with optional rule IDs", () => {
    expect(parseIgnoreNextLineDirective("// diffguard-ignore-next-line")).toBeNull();
    expect(parseIgnoreNextLineDirective("  # diffguard-ignore-next-line")).toBeNull();
    expect(parseIgnoreNextLineDirective("-- diffguard-ignore-next-line")).toBeNull();

    expect(
      parseIgnoreNextLineDirective(
        "// diffguard-ignore-next-line hardcoded-secrets",
      ),
    ).toEqual(["hardcoded-secrets"]);
    expect(
      parseIgnoreNextLineDirective(
        "# diffguard-ignore-next-line unsafe-execution-auth -- intentional local tool",
      ),
    ).toEqual(["unsafe-execution-auth"]);
    expect(
      parseIgnoreNextLineDirective(
        "-- diffguard-ignore-next-line destructive-migrations-sql (backfilled)",
      ),
    ).toEqual(["destructive-migrations-sql"]);

    expect(parseIgnoreNextLineDirective("const x = 1;")).toBeUndefined();
  });
});

describe("inline suppression & ruleId population", () => {
  it("populates ruleId on all built-in deterministic rules", () => {
    const rawDiff = [
      makeDiff("src/a.ts", ["const aws = 'AKIAIOSFODNN7EXAMPLE';"]),
      makeDiff("migrations/01.sql", ["DROP TABLE old_users;"]),
      makeDiff("src/b.ts", ["eval(userInput);"]),
    ].join("\n");

    const files = parseUnifiedDiff(rawDiff);
    const findings = runDeterministicRules({
      files,
      repoRoot: "/repo",
      config: getDefaultConfig(),
    });

    expect(findings.map((f) => f.ruleId)).toEqual([
      "hardcoded-secrets",
      "destructive-migrations-sql",
      "unsafe-execution-auth",
    ]);
  });

  it("suppresses only matching ruleId when rule-scoped, leaving unrelated findings intact", () => {
    const rawDiff = makeDiff("src/app.ts", [
      "// diffguard-ignore-next-line hardcoded-secrets",
      "const aws = 'AKIAIOSFODNN7EXAMPLE';",
      "// diffguard-ignore-next-line hardcoded-secrets",
      "const out = eval(userInput);",
      "const leaked = 'AKIAIOSFODNN7EXAMPLE';",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = runDeterministicRules({
      files,
      repoRoot: "/repo",
      config: getDefaultConfig(),
    });

    // Line 2 suppressed (hardcoded-secrets matches).
    // Line 4 NOT suppressed (unsafe-execution-auth does NOT match hardcoded-secrets).
    // Line 5 NOT suppressed (no suppression on line 4).
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => ({ line: f.line, ruleId: f.ruleId }))).toEqual([
      { line: 5, ruleId: "hardcoded-secrets" },
      { line: 4, ruleId: "unsafe-execution-auth" },
    ]);
  });

  it("supports SQL (--) and Python/shell (#) suppression comments", () => {
    const sqlDiff = makeDiff("migrations/01_cleanup.sql", [
      "-- diffguard-ignore-next-line destructive-migrations-sql",
      "DROP TABLE temp_import_staging;",
      "TRUNCATE TABLE audit_logs;",
    ]);
    const pyDiff = makeDiff("scripts/run.py", [
      "# diffguard-ignore-next-line",
      "token = 'AKIAIOSFODNN7EXAMPLE'",
    ]);

    const files = parseUnifiedDiff(`${sqlDiff}\n${pyDiff}`);
    const findings = runDeterministicRules({
      files,
      repoRoot: "/repo",
      config: getDefaultConfig(),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.file).toBe("migrations/01_cleanup.sql");
    expect(findings[0]?.line).toBe(3);
  });

  it("applies wildcard suppression to LLM findings without ruleId while ignoring rule-scoped suppression", () => {
    const rawDiff = makeDiff("src/orders.ts", [
      "// diffguard-ignore-next-line",
      "await charge(order);",
      "// diffguard-ignore-next-line hardcoded-secrets",
      "await chargeAgain(order);",
    ]);
    const files = parseUnifiedDiff(rawDiff);

    const llmFindings: Finding[] = [
      {
        severity: "medium",
        category: "dangerous-logic",
        file: "src/orders.ts",
        line: 2,
        title: "Missing idempotency key",
        reason: "Retries may double charge.",
        suggestion: "Pass idempotency key.",
        source: "llm",
      },
      {
        severity: "medium",
        category: "dangerous-logic",
        file: "src/orders.ts",
        line: 4,
        title: "Duplicate charge path",
        reason: "Can double charge.",
        suggestion: "Guard with transaction.",
        source: "llm",
      },
    ];

    const { findings, suppressed } = applyInlineSuppressions(llmFindings, files);
    expect(suppressed).toHaveLength(1);
    expect(suppressed[0]?.line).toBe(2);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.line).toBe(4);
  });

  it("runs suppression on post-filter hunks after maxFileSizeBytes skipping and preserves deduplication", async () => {
    const hugeLine = "x".repeat(250_000);
    const rawDiff = [
      // Oversized file (> default 200_000 maxFileSizeBytes) containing a secret — should be skipped, not scanned
      makeDiff("src/generated.ts", [
        `const huge = "${hugeLine}";`,
        "const aws = 'AKIAIOSFODNN7EXAMPLE';",
      ]),
      // Normal file with:
      // - line 2 suppressed for hardcoded-secrets
      // - line 3 unsuppressed secret (overlaps with LLM finding -> deduplicated once)
      // - line 4 unrelated LLM finding (kept)
      makeDiff("src/service.ts", [
        "// diffguard-ignore-next-line hardcoded-secrets",
        "const testAws = 'AKIAIOSFODNN7EXAMPLE';",
        "const prodAws = 'AKIAIOSFODNN7EXAMPLE';",
        "await transferMoney(amount);",
      ]),
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    const mockReviewer: LlmReviewer = {
      provider: "openai",
      model: "gpt-4o-mini",
      review: vi.fn().mockResolvedValue([
        // Overlaps with deterministic finding on line 3 -> must NOT double-count
        {
          severity: "high",
          category: "secret",
          file: "src/service.ts",
          line: 3,
          title: "Hardcoded AWS access key",
          reason: "AWS key committed.",
          suggestion: "Move to env.",
          source: "llm",
        },
        // Unrelated logic finding on line 4 -> must remain intact
        {
          severity: "medium",
          category: "dangerous-logic",
          file: "src/service.ts",
          line: 4,
          title: "Missing DB transaction on transfer",
          reason: "Partial update risk.",
          suggestion: "Wrap in transaction.",
          source: "llm",
        },
      ]),
    };

    const { result } = await runAudit({
      getDiff: vi.fn().mockResolvedValue(parsed),
      llmReviewer: mockReviewer,
    });

    expect(result.filesScanned).toBe(1);
    expect(result.skippedFiles).toHaveLength(1);
    expect(result.skippedFiles?.[0]?.path).toBe("src/generated.ts");
    expect(result.skippedFiles?.[0]?.reason).toContain("maxFileSizeBytes");

    // Only line 3 (deterministic, deduplicated) and line 4 (llm) remain — line 2 suppressed, generated.ts skipped
    expect(result.findings).toHaveLength(2);
    expect(
      result.findings.map((f) => ({
        file: f.file,
        line: f.line,
        source: f.source,
        ruleId: f.ruleId,
      })),
    ).toEqual([
      {
        file: "src/service.ts",
        line: 3,
        source: "deterministic",
        ruleId: "hardcoded-secrets",
      },
      {
        file: "src/service.ts",
        line: 4,
        source: "llm",
        ruleId: undefined,
      },
    ]);
  });
});
