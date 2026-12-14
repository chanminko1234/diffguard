import { readFile } from "node:fs/promises";
import path from "node:path";
import type { DiffguardConfig } from "../config/loadConfig.js";
import type { ParsedDiffFile } from "../git/diff.js";
import type { LlmReviewInput, ProjectContextSnippet } from "./types.js";

export const PROJECT_CONTEXT_FILES = ["CLAUDE.md", "AGENTS.md"] as const;

const MAX_CONTEXT_FILE_CHARS = 2_000;
const MAX_TOTAL_CONTEXT_CHARS = 4_000;
const MAX_DIFF_PROMPT_CHARS = 24_000;

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function truncateText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars).trimEnd()}\n...[truncated]`;
}

export async function loadProjectContext(
  repoRoot: string,
  config: DiffguardConfig,
): Promise<ProjectContextSnippet[]> {
  const snippets: ProjectContextSnippet[] = [];
  let remaining = MAX_TOTAL_CONTEXT_CHARS;

  if (config.customRules.length > 0) {
    const rulesText = truncateText(
      config.customRules.map((rule, idx) => `${idx + 1}. ${rule}`).join("\n"),
      Math.min(MAX_CONTEXT_FILE_CHARS, remaining),
    );
    if (rulesText.length > 0) {
      snippets.push({
        source: ".diffguard.json (customRules)",
        content: rulesText,
      });
      remaining -= rulesText.length;
    }
  }

  for (const filename of PROJECT_CONTEXT_FILES) {
    if (remaining <= 100) {
      break;
    }

    const fullPath = path.join(repoRoot, filename);
    try {
      const raw = await readFile(fullPath, "utf8");
      const content = truncateText(
        raw,
        Math.min(MAX_CONTEXT_FILE_CHARS, remaining),
      );
      if (content.length > 0) {
        snippets.push({ source: filename, content });
        remaining -= content.length;
      }
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        continue;
      }
      // Ignore unreadable optional context files rather than failing the audit.
    }
  }

  return snippets;
}

export function getReviewableDiffFiles(
  files: readonly ParsedDiffFile[],
): ParsedDiffFile[] {
  return files.filter(
    (file) =>
      !file.isBinary &&
      file.status !== "deleted" &&
      file.hunks.some((hunk) => hunk.addedLines.length > 0),
  );
}

export function formatDiffHunksForPrompt(
  files: readonly ParsedDiffFile[],
  maxChars: number = MAX_DIFF_PROMPT_CHARS,
): string {
  const reviewable = getReviewableDiffFiles(files);
  const chunks: string[] = [];
  let usedChars = 0;
  let truncated = false;

  for (const file of reviewable) {
    const fileLines: string[] = [`FILE: ${file.path} (${file.status})`];

    for (const hunk of file.hunks) {
      if (hunk.addedLines.length === 0) {
        continue;
      }
      fileLines.push(hunk.header);
      for (const line of hunk.lines) {
        if (line.type === "add") {
          fileLines.push(`+${line.newLineNumber ?? ""}: ${line.content}`);
        } else if (line.type === "delete") {
          fileLines.push(`- ${line.content}`);
        } else {
          fileLines.push(`  ${line.content}`);
        }
      }
    }

    const block = fileLines.join("\n");
    if (usedChars + block.length > maxChars) {
      const budget = maxChars - usedChars;
      if (budget > 200) {
        chunks.push(truncateText(block, budget));
      }
      truncated = true;
      break;
    }

    chunks.push(block);
    usedChars += block.length + 2;
  }

  if (truncated) {
    chunks.push("[Additional diff hunks omitted due to prompt size limit.]");
  }

  return chunks.join("\n\n");
}

export interface ReviewPrompts {
  systemPrompt: string;
  userPrompt: string;
}

export function buildReviewPrompts(input: LlmReviewInput): ReviewPrompts {
  const systemPrompt = [
    "You are diffguard, a strict security and reliability code reviewer auditing git diff hunks.",
    "Focus ONLY on subtle logic bugs, auth/permission flaws, race conditions, data loss risks, architecture/convention violations, and reliability issues that simple regex checks miss.",
    "Ignore formatting, naming nitpicks, or speculative style preferences.",
    "Return ONLY valid JSON matching this exact schema (no markdown fences, no commentary):",
    '{"findings":[{"severity":"low"|"medium"|"high","category":"secret"|"security"|"dangerous-logic"|"auth"|"injection"|"data-exposure"|"other","file":"string","line":number|null,"title":"string","reason":"string","suggestion":"string"}]}',
    'If there are no meaningful issues, return {"findings":[]}.',
  ].join("\n");

  const sections: string[] = [];

  if (input.projectContext !== undefined && input.projectContext.length > 0) {
    const contextBody = input.projectContext
      .map((snippet) => `### ${snippet.source}\n${snippet.content}`)
      .join("\n\n");
    sections.push(`Project conventions and rules:\n${contextBody}`);
  }

  const diffText = formatDiffHunksForPrompt(input.files);
  sections.push(`Git diff hunks to audit:\n${diffText}`);

  return {
    systemPrompt,
    userPrompt: sections.join("\n\n"),
  };
}
