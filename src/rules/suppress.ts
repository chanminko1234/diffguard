import type { ParsedDiffFile } from "../git/diff.js";
import type { Finding } from "../types/findings.js";

/**
 * Maps normalized file path -> target line number -> either:
 * - `null` (suppress ALL findings on that line), or
 * - `Set<string>` of lowercase rule IDs to suppress on that line.
 */
export type SuppressionMap = Map<string, Map<number, Set<string> | null>>;

const IGNORE_NEXT_LINE_REGEX =
  /^\s*(?:\/\/|#|--)\s*diffguard-ignore-next-line(?:\s+(.*))?$/i;

const RULE_ID_TOKEN_REGEX = /^[a-z0-9][a-z0-9_-]*$/i;

function normalizeFilePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

/**
 * Parses a single line of code to check whether it contains a
 * `diffguard-ignore-next-line [ruleId]` comment directive.
 *
 * Returns:
 * - `undefined` if the line is not a suppression directive
 * - `null` if it suppresses all findings on the next line
 * - `string[]` of lowercase rule IDs if rule-scoped
 */
export function parseIgnoreNextLineDirective(
  content: string,
): string[] | null | undefined {
  const match = IGNORE_NEXT_LINE_REGEX.exec(content);
  if (match === null) {
    return undefined;
  }

  const rawRest = match[1]?.trim() ?? "";
  if (rawRest.length === 0) {
    return null;
  }

  // Strip optional trailing explanation after ` -- `, `:`, or `(`
  const beforeReason = rawRest
    .split(/\s+--\s+|[:(]/, 1)[0]
    ?.trim() ?? "";

  if (beforeReason.length === 0) {
    return null;
  }

  const tokens = beforeReason
    .split(/[\s,]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && RULE_ID_TOKEN_REGEX.test(t));

  return tokens.length > 0 ? tokens : null;
}

export function collectSuppressions(
  files: readonly ParsedDiffFile[],
): SuppressionMap {
  const map: SuppressionMap = new Map();

  for (const file of files) {
    if (file.isBinary || file.status === "deleted") {
      continue;
    }

    const normalizedPath = normalizeFilePath(file.path);

    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.type === "delete" || line.newLineNumber === null) {
          continue;
        }

        const parsed = parseIgnoreNextLineDirective(line.content);
        if (parsed === undefined) {
          continue;
        }

        const targetLine = line.newLineNumber + 1;
        let fileMap = map.get(normalizedPath);
        if (fileMap === undefined) {
          fileMap = new Map();
          map.set(normalizedPath, fileMap);
        }

        if (parsed === null) {
          // Wildcard overrides any rule-specific set on the same target line.
          fileMap.set(targetLine, null);
        } else {
          const existing = fileMap.get(targetLine);
          if (existing === null) {
            continue;
          }
          const ruleSet = existing ?? new Set<string>();
          for (const ruleId of parsed) {
            ruleSet.add(ruleId);
          }
          fileMap.set(targetLine, ruleSet);
        }
      }
    }
  }

  return map;
}

export function isFindingSuppressed(
  finding: Finding,
  suppressions: SuppressionMap,
): boolean {
  if (finding.line === null) {
    return false;
  }

  const fileMap = suppressions.get(normalizeFilePath(finding.file));
  if (fileMap === undefined) {
    return false;
  }

  if (!fileMap.has(finding.line)) {
    return false;
  }

  const ruleFilter = fileMap.get(finding.line);
  if (ruleFilter === null) {
    return true;
  }

  if (ruleFilter === undefined || finding.ruleId === undefined) {
    return false;
  }

  return ruleFilter.has(finding.ruleId.toLowerCase());
}

export interface SuppressionResult {
  findings: Finding[];
  suppressed: Finding[];
}

export function applyInlineSuppressions(
  findings: readonly Finding[],
  files: readonly ParsedDiffFile[],
): SuppressionResult {
  const suppressions = collectSuppressions(files);
  const kept: Finding[] = [];
  const suppressed: Finding[] = [];

  for (const finding of findings) {
    if (isFindingSuppressed(finding, suppressions)) {
      suppressed.push(finding);
    } else {
      kept.push(finding);
    }
  }

  return { findings: kept, suppressed };
}
