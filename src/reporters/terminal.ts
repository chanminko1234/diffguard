import pc from "picocolors";
import {
  sortFindings,
  type AuditResult,
  type Finding,
  type Severity,
} from "../types/findings.js";

export interface TerminalReporterOptions {
  color?: boolean;
}

function createStylizer(useColor: boolean) {
  if (!useColor) {
    const identity = (text: string): string => text;
    return {
      bold: identity,
      dim: identity,
      red: identity,
      yellow: identity,
      cyan: identity,
      green: identity,
      gray: identity,
    };
  }

  return {
    bold: pc.bold,
    dim: pc.dim,
    red: pc.red,
    yellow: pc.yellow,
    cyan: pc.cyan,
    green: pc.green,
    gray: pc.gray,
  };
}

function formatSeverityBadge(
  severity: Severity,
  style: ReturnType<typeof createStylizer>,
): string {
  switch (severity) {
    case "high":
      return style.bold(style.red("[HIGH]"));
    case "medium":
      return style.bold(style.yellow("[MEDIUM]"));
    case "low":
      return style.bold(style.cyan("[LOW]"));
  }
}

function formatLocation(finding: Finding): string {
  return finding.line !== null ? `${finding.file}:${finding.line}` : finding.file;
}

export function formatTerminalReport(
  result: AuditResult,
  options: TerminalReporterOptions = {},
): string {
  const useColor = options.color ?? pc.isColorSupported;
  const style = createStylizer(useColor);
  const lines: string[] = [];

  const scopeLabel =
    result.mode === "base" && result.baseRef !== undefined
      ? `base ${result.baseRef}...HEAD`
      : "staged diff";

  lines.push(`${style.bold("diffguard")} ${style.dim(`(${scopeLabel})`)}`);

  const scanParts = [
    `${result.filesScanned} file${result.filesScanned === 1 ? "" : "s"} scanned`,
    `${result.addedLinesScanned} added line${result.addedLinesScanned === 1 ? "" : "s"}`,
  ];
  if (result.filesIgnored > 0) {
    scanParts.push(`${result.filesIgnored} ignored`);
  }
  if (result.skippedFiles !== undefined && result.skippedFiles.length > 0) {
    scanParts.push(`${result.skippedFiles.length} skipped`);
  }
  lines.push(style.dim(scanParts.join(" | ")));
  lines.push("");

  const sorted = sortFindings(result.findings);

  if (sorted.length === 0) {
    lines.push(style.green("No findings detected."));
  } else {
    for (const finding of sorted) {
      const badge = formatSeverityBadge(finding.severity, style);
      const location = formatLocation(finding);
      const meta =
        finding.ruleId !== undefined
          ? `${finding.category}, ${finding.ruleId}, ${finding.source}`
          : `${finding.category}, ${finding.source}`;
      lines.push(
        `${badge} ${style.bold(finding.title)} ${style.dim(`(${meta})`)}`,
      );
      lines.push(`  ${style.gray("Location:")}   ${location}`);
      lines.push(`  ${style.gray("Reason:")}     ${finding.reason}`);
      lines.push(`  ${style.gray("Suggestion:")} ${finding.suggestion}`);
      lines.push("");
    }
  }

  const summaryCounts = `${result.counts.high} high, ${result.counts.medium} medium, ${result.counts.low} low`;
  const statusLabel = result.passed
    ? style.bold(style.green("PASS"))
    : style.bold(style.red("FAIL"));
  const strictSuffix = result.strict ? " (strict mode)" : "";

  if (sorted.length === 0) {
    lines.push("");
  }
  lines.push(`Summary: ${statusLabel} — ${summaryCounts}${strictSuffix}`);

  if (result.skippedFiles !== undefined && result.skippedFiles.length > 0) {
    for (const skipped of result.skippedFiles) {
      lines.push(style.dim(`Skipped ${skipped.path}: ${skipped.reason}`));
    }
  }

  if (result.llmReview !== undefined) {
    if (result.llmReview.status === "completed") {
      lines.push(
        style.dim(
          `AI Review: completed (${result.llmReview.provider ?? "llm"}/${result.llmReview.model ?? "default"})`,
        ),
      );
    } else if (result.llmReview.notice !== undefined) {
      const noticeLine =
        result.llmReview.status === "error"
          ? style.yellow(`Warning: ${result.llmReview.notice}`)
          : style.dim(`Note: ${result.llmReview.notice}`);
      lines.push(noticeLine);
    }
  }

  return lines.join("\n");
}
