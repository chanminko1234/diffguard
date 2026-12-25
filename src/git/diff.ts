import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import { shouldIgnoreFile } from "../config/loadConfig.js";

const execFile = promisify(execFileCallback);

const MAX_GIT_BUFFER_BYTES = 20 * 1024 * 1024; // 20 MB

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffLine {
  type: "add" | "delete" | "context";
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface AddedLine {
  file: string;
  lineNumber: number;
  content: string;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
  addedLines: AddedLine[];
}

export interface ParsedDiffFile {
  path: string;
  oldPath: string | null;
  newPath: string | null;
  status: DiffFileStatus;
  isBinary: boolean;
  hunks: DiffHunk[];
  addedLines: AddedLine[];
}

export class GitDiffError extends Error {
  public override readonly name = "GitDiffError";

  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export interface GetGitDiffOptions {
  cwd?: string;
  staged?: boolean;
  base?: string;
}

/**
 * Validate a git ref argument to prevent flag injection (e.g., refs starting with `-`)
 * or control characters.
 */
export function validateGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    throw new GitDiffError("Base git ref cannot be empty.");
  }
  if (trimmed.startsWith("-")) {
    throw new GitDiffError(
      `Invalid git ref "${ref}": refs must not start with "-".`,
    );
  }
  if (/[\s\0\r\n]/.test(trimmed)) {
    throw new GitDiffError(
      `Invalid git ref "${ref}": refs must not contain whitespace or control characters.`,
    );
  }
  return trimmed;
}

export function buildGitDiffArgs(options: GetGitDiffOptions): string[] {
  const baseArgs = ["diff", "--no-color", "--no-ext-diff", "--unified=3"];

  if (options.base !== undefined) {
    const safeRef = validateGitRef(options.base);
    return [...baseArgs, `${safeRef}...HEAD`];
  }

  // Default to staged diff when neither --base nor --staged is explicitly provided.
  return [...baseArgs, "--staged"];
}

export async function getRawGitDiff(
  options: GetGitDiffOptions = {},
): Promise<string> {
  const args = buildGitDiffArgs(options);
  const cwd = options.cwd ?? process.cwd();

  try {
    const { stdout } = await execFile("git", args, {
      cwd,
      maxBuffer: MAX_GIT_BUFFER_BYTES,
      encoding: "utf8",
    });
    return stdout;
  } catch (error) {
    const stderr =
      error instanceof Error &&
      "stderr" in error &&
      typeof error.stderr === "string"
        ? error.stderr.trim()
        : "";

    const detail =
      stderr.length > 0
        ? stderr
        : error instanceof Error
          ? error.message
          : String(error);

    throw new GitDiffError(`Failed to run "git ${args.join(" ")}": ${detail}`, {
      cause: error,
    });
  }
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    return inner
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\t/g, "\t")
      .replace(/\\n/g, "\n");
  }
  return trimmed;
}

function stripDiffPrefix(rawPath: string): string | null {
  const unquoted = unquoteGitPath(rawPath);
  if (unquoted === "/dev/null") {
    return null;
  }
  if (unquoted.startsWith("a/") || unquoted.startsWith("b/")) {
    return unquoted.slice(2);
  }
  return unquoted;
}

function parseDiffGitHeader(line: string): {
  oldPath: string;
  newPath: string;
} | null {
  // Format: diff --git a/path b/path  OR  diff --git "a/my path" "b/my path"
  const rest = line.slice("diff --git ".length);
  const tokens: string[] = [];
  let i = 0;

  while (i < rest.length && tokens.length < 2) {
    while (i < rest.length && rest[i] === " ") {
      i += 1;
    }
    if (i >= rest.length) {
      break;
    }

    if (rest[i] === '"') {
      let token = '"';
      i += 1;
      while (i < rest.length) {
        const ch = rest[i];
        token += ch;
        i += 1;
        if (ch === "\\" && i < rest.length) {
          token += rest[i];
          i += 1;
          continue;
        }
        if (ch === '"') {
          break;
        }
      }
      tokens.push(token);
    } else {
      const start = i;
      while (i < rest.length && rest[i] !== " ") {
        i += 1;
      }
      tokens.push(rest.slice(start, i));
    }
  }

  const [rawOld, rawNew] = tokens;
  if (rawOld === undefined || rawNew === undefined) {
    return null;
  }

  const oldPath = stripDiffPrefix(rawOld);
  const newPath = stripDiffPrefix(rawNew);
  if (oldPath === null || newPath === null) {
    return null;
  }

  return { oldPath, newPath };
}

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parseUnifiedDiff(rawDiff: string): ParsedDiffFile[] {
  if (rawDiff.trim().length === 0) {
    return [];
  }

  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const files: ParsedDiffFile[] = [];

  let currentFile: ParsedDiffFile | null = null;
  let currentHunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const finalizeCurrentFile = (): void => {
    if (currentFile !== null) {
      files.push(currentFile);
      currentFile = null;
      currentHunk = null;
    }
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      finalizeCurrentFile();
      const parsedHeader = parseDiffGitHeader(line);
      const oldPath = parsedHeader?.oldPath ?? null;
      const newPath = parsedHeader?.newPath ?? null;
      const effectivePath = newPath ?? oldPath ?? "";

      currentFile = {
        path: effectivePath,
        oldPath,
        newPath,
        status: "modified",
        isBinary: false,
        hunks: [],
        addedLines: [],
      };
      continue;
    }

    if (currentFile === null) {
      continue;
    }

    if (currentHunk === null) {
      if (line.startsWith("new file mode ")) {
        currentFile.status = "added";
        continue;
      }
      if (line.startsWith("deleted file mode ")) {
        currentFile.status = "deleted";
        continue;
      }
      if (line.startsWith("rename from ")) {
        currentFile.status = "renamed";
        currentFile.oldPath = unquoteGitPath(line.slice("rename from ".length));
        continue;
      }
      if (line.startsWith("rename to ")) {
        currentFile.status = "renamed";
        const renamedTo = unquoteGitPath(line.slice("rename to ".length));
        currentFile.newPath = renamedTo;
        currentFile.path = renamedTo;
        continue;
      }
      if (
        line.startsWith("Binary files ") ||
        line === "GIT binary patch"
      ) {
        currentFile.isBinary = true;
        continue;
      }
      if (line.startsWith("--- ")) {
        const oldPath = stripDiffPrefix(line.slice(4));
        currentFile.oldPath = oldPath;
        if (oldPath === null) {
          currentFile.status = "added";
        }
        continue;
      }
      if (line.startsWith("+++ ")) {
        const newPath = stripDiffPrefix(line.slice(4));
        currentFile.newPath = newPath;
        if (newPath === null) {
          currentFile.status = "deleted";
        } else {
          currentFile.path = newPath;
        }
        continue;
      }
    }

    if (line.startsWith("@@ ")) {
      const match = HUNK_HEADER_REGEX.exec(line);
      if (match !== null) {
        const oldStart = Number.parseInt(match[1] ?? "0", 10);
        const oldCount =
          match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
        const newStart = Number.parseInt(match[3] ?? "0", 10);
        const newCount =
          match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;

        currentHunk = {
          header: line,
          oldStart,
          oldCount,
          newStart,
          newCount,
          lines: [],
          addedLines: [],
        };
        currentFile.hunks.push(currentHunk);
        oldLine = oldStart;
        newLine = newStart;
        continue;
      }
    }

    if (currentHunk === null) {
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    if (line.startsWith("+")) {
      const content = line.slice(1);
      const diffLine: DiffLine = {
        type: "add",
        content,
        oldLineNumber: null,
        newLineNumber: newLine,
      };
      const addedLine: AddedLine = {
        file: currentFile.path,
        lineNumber: newLine,
        content,
      };
      currentHunk.lines.push(diffLine);
      currentHunk.addedLines.push(addedLine);
      currentFile.addedLines.push(addedLine);
      newLine += 1;
      continue;
    }

    if (line.startsWith("-")) {
      const content = line.slice(1);
      currentHunk.lines.push({
        type: "delete",
        content,
        oldLineNumber: oldLine,
        newLineNumber: null,
      });
      oldLine += 1;
      continue;
    }

    if (line.startsWith(" ")) {
      const content = line.slice(1);
      currentHunk.lines.push({
        type: "context",
        content,
        oldLineNumber: oldLine,
        newLineNumber: newLine,
      });
      oldLine += 1;
      newLine += 1;
      continue;
    }
  }

  finalizeCurrentFile();
  return files;
}

export async function getParsedGitDiff(
  options: GetGitDiffOptions = {},
): Promise<ParsedDiffFile[]> {
  const rawDiff = await getRawGitDiff(options);
  return parseUnifiedDiff(rawDiff);
}

export interface SkippedDiffFile {
  file: ParsedDiffFile;
  reason: string;
}

export interface FilteredDiff {
  files: ParsedDiffFile[];
  ignoredFiles: ParsedDiffFile[];
  skippedFiles: SkippedDiffFile[];
}

export interface FilterParsedDiffOptions {
  maxFileSizeBytes?: number;
}

export function calculateDiffFileBytes(file: ParsedDiffFile): number {
  let bytes = 0;
  for (const hunk of file.hunks) {
    bytes += Buffer.byteLength(hunk.header, "utf8") + 1;
    for (const line of hunk.lines) {
      bytes += Buffer.byteLength(line.content, "utf8") + 2;
    }
  }
  return bytes;
}

export function filterParsedDiff(
  files: readonly ParsedDiffFile[],
  ignorePatterns: readonly string[],
  options: FilterParsedDiffOptions = {},
): FilteredDiff {
  const included: ParsedDiffFile[] = [];
  const ignored: ParsedDiffFile[] = [];
  const skipped: SkippedDiffFile[] = [];

  for (const file of files) {
    if (shouldIgnoreFile(file.path, ignorePatterns)) {
      ignored.push(file);
      continue;
    }

    if (file.isBinary) {
      skipped.push({
        file,
        reason: "Binary file skipped",
      });
      continue;
    }

    if (options.maxFileSizeBytes !== undefined) {
      const byteSize = calculateDiffFileBytes(file);
      if (byteSize > options.maxFileSizeBytes) {
        skipped.push({
          file,
          reason: `Diff size (${byteSize} bytes) exceeds maxFileSizeBytes (${options.maxFileSizeBytes} bytes)`,
        });
        continue;
      }
    }

    included.push(file);
  }

  return {
    files: included,
    ignoredFiles: ignored,
    skippedFiles: skipped,
  };
}
