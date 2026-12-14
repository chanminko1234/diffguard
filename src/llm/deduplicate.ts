import type { Finding } from "../types/findings.js";

const LINE_PROXIMITY_THRESHOLD = 2;
const TITLE_SIMILARITY_THRESHOLD = 0.45;

function normalizeFilePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "").trim();
}

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word.length >= 3);
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }

  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) {
      intersection += 1;
    }
  }

  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function areLinesClose(lineA: number | null, lineB: number | null): boolean {
  if (lineA === null && lineB === null) {
    return true;
  }
  if (lineA === null || lineB === null) {
    return false;
  }
  return Math.abs(lineA - lineB) <= LINE_PROXIMITY_THRESHOLD;
}

export function isOverlappingFinding(a: Finding, b: Finding): boolean {
  if (normalizeFilePath(a.file) !== normalizeFilePath(b.file)) {
    return false;
  }

  if (!areLinesClose(a.line, b.line)) {
    return false;
  }

  if (a.category === b.category) {
    return true;
  }

  const titleSim = jaccardSimilarity(tokenize(a.title), tokenize(b.title));
  if (titleSim >= TITLE_SIMILARITY_THRESHOLD) {
    return true;
  }

  return false;
}

/**
 * Merges deterministic and LLM findings while removing overlapping duplicates.
 * Deterministic findings always take precedence over overlapping LLM findings.
 */
export function deduplicateFindings(
  deterministicFindings: readonly Finding[],
  llmFindings: readonly Finding[],
): Finding[] {
  const accepted: Finding[] = [];

  for (const finding of deterministicFindings) {
    const duplicate = accepted.some(
      (existing) =>
        normalizeFilePath(existing.file) === normalizeFilePath(finding.file) &&
        existing.line === finding.line &&
        existing.title === finding.title,
    );
    if (!duplicate) {
      accepted.push(finding);
    }
  }

  for (const llmFinding of llmFindings) {
    const overlapsExisting = accepted.some((existing) =>
      isOverlappingFinding(existing, llmFinding),
    );
    if (!overlapsExisting) {
      accepted.push(llmFinding);
    }
  }

  return accepted;
}
