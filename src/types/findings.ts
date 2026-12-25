import { z } from "zod";

export const SeveritySchema = z.enum(["low", "medium", "high"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingCategorySchema = z.enum([
  "secret",
  "security",
  "dangerous-logic",
  "auth",
  "injection",
  "data-exposure",
  "other",
]);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const FindingSourceSchema = z.enum(["deterministic", "llm"]);
export type FindingSource = z.infer<typeof FindingSourceSchema>;

export const FindingSchema = z.object({
  ruleId: z.string().min(1).optional(),
  severity: SeveritySchema,
  category: FindingCategorySchema,
  file: z.string().min(1),
  line: z.number().int().positive().nullable(),
  title: z.string().min(1),
  reason: z.string().min(1),
  suggestion: z.string().min(1),
  source: FindingSourceSchema,
});
export type Finding = z.infer<typeof FindingSchema>;

/**
 * Schema for validating structured findings returned by future LLM analyzers.
 */
export const LlmFindingsResponseSchema = z.object({
  findings: z.array(FindingSchema),
});
export type LlmFindingsResponse = z.infer<typeof LlmFindingsResponseSchema>;

export interface FindingCounts {
  high: number;
  medium: number;
  low: number;
  total: number;
}

export type DiffMode = "staged" | "base";

export interface LlmReviewMetadata {
  status: "completed" | "skipped" | "error";
  provider?: string;
  model?: string;
  notice?: string;
}

export interface SkippedDiffFileInfo {
  path: string;
  reason: string;
}

export interface AuditResult {
  mode: DiffMode;
  baseRef?: string;
  configPath: string | null;
  filesScanned: number;
  filesIgnored: number;
  skippedFiles?: SkippedDiffFileInfo[];
  addedLinesScanned: number;
  findings: Finding[];
  counts: FindingCounts;
  strict: boolean;
  passed: boolean;
  exitCode: 0 | 1;
  llmReview?: LlmReviewMetadata;
}

const SEVERITY_RANK: Record<Severity, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const severityDelta = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (severityDelta !== 0) {
      return severityDelta;
    }

    const fileDelta = a.file.localeCompare(b.file);
    if (fileDelta !== 0) {
      return fileDelta;
    }

    const lineA = a.line ?? Number.MAX_SAFE_INTEGER;
    const lineB = b.line ?? Number.MAX_SAFE_INTEGER;
    if (lineA !== lineB) {
      return lineA - lineB;
    }

    return a.title.localeCompare(b.title);
  });
}

export function countFindings(findings: readonly Finding[]): FindingCounts {
  let high = 0;
  let medium = 0;
  let low = 0;

  for (const finding of findings) {
    if (finding.severity === "high") {
      high += 1;
    } else if (finding.severity === "medium") {
      medium += 1;
    } else {
      low += 1;
    }
  }

  return {
    high,
    medium,
    low,
    total: findings.length,
  };
}

/**
 * Determine whether the audit should fail (exit code 1).
 * - When `strict` is true: fail on any medium or high finding.
 * - When `strict` is false: fail only on high findings.
 */
export function shouldFailAudit(
  findings: readonly Finding[],
  strict: boolean,
): boolean {
  return findings.some((finding) =>
    strict
      ? finding.severity === "high" || finding.severity === "medium"
      : finding.severity === "high",
  );
}
