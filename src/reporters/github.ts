import {
  sortFindings,
  type AuditResult,
  type Finding,
} from "../types/findings.js";

/**
 * Escapes GitHub Actions workflow command property values (`file`, `title`).
 */
export function escapeGithubProperty(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A")
    .replaceAll(":", "%3A")
    .replaceAll(",", "%2C");
}

/**
 * Escapes GitHub Actions workflow command message data.
 */
export function escapeGithubData(value: string): string {
  return value
    .replaceAll("%", "%25")
    .replaceAll("\r", "%0D")
    .replaceAll("\n", "%0A");
}

function getAnnotationLevel(
  finding: Finding,
  strict: boolean,
): "error" | "warning" | "notice" {
  if (finding.severity === "high") {
    return "error";
  }
  if (finding.severity === "medium") {
    return strict ? "error" : "warning";
  }
  return "notice";
}

export function formatGithubReport(result: AuditResult): string {
  const lines: string[] = [];
  const sorted = sortFindings(result.findings);

  for (const finding of sorted) {
    const level = getAnnotationLevel(finding, result.strict);
    const props: string[] = [`file=${escapeGithubProperty(finding.file)}`];

    if (finding.line !== null) {
      props.push(`line=${finding.line}`);
    }

    const titlePrefix =
      finding.ruleId !== undefined ? `[${finding.ruleId}] ` : "";
    props.push(`title=${escapeGithubProperty(`${titlePrefix}${finding.title}`)}`);

    const message = `${finding.reason} Suggestion: ${finding.suggestion}`;
    lines.push(`::${level} ${props.join(",")}::${escapeGithubData(message)}`);
  }

  if (result.skippedFiles !== undefined) {
    for (const skipped of result.skippedFiles) {
      lines.push(
        `::notice file=${escapeGithubProperty(skipped.path)},title=diffguard%20skipped%20file::${escapeGithubData(skipped.reason)}`,
      );
    }
  }

  const summary = `diffguard ${result.passed ? "PASS" : "FAIL"} — ${result.counts.high} high, ${result.counts.medium} medium, ${result.counts.low} low`;
  lines.push(`::notice title=diffguard::${escapeGithubData(summary)}`);

  return lines.join("\n");
}
