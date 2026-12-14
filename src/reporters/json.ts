import { sortFindings, type AuditResult } from "../types/findings.js";

export interface JsonReporterOptions {
  pretty?: boolean;
}

export function formatJsonReport(
  result: AuditResult,
  options: JsonReporterOptions = {},
): string {
  const pretty = options.pretty ?? true;
  const payload: AuditResult = {
    ...result,
    findings: sortFindings(result.findings),
  };

  return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
}
