import { execFile as execFileCallback } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildGitDiffArgs,
  filterParsedDiff,
  getParsedGitDiff,
  GitDiffError,
  parseUnifiedDiff,
  validateGitRef,
} from "../src/git/diff.js";

const execFile = promisify(execFileCallback);

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "diffguard-git-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("validateGitRef & buildGitDiffArgs", () => {
  it("accepts valid git refs", () => {
    expect(validateGitRef("main")).toBe("main");
    expect(validateGitRef("origin/main")).toBe("origin/main");
    expect(validateGitRef("HEAD~2")).toBe("HEAD~2");
    expect(validateGitRef("release/v1.2.3")).toBe("release/v1.2.3");
  });

  it("rejects unsafe or flag-like git refs", () => {
    expect(() => validateGitRef("")).toThrow(GitDiffError);
    expect(() => validateGitRef("   ")).toThrow(GitDiffError);
    expect(() => validateGitRef("--output=/tmp/pwn")).toThrow(GitDiffError);
    expect(() => validateGitRef("-p")).toThrow(GitDiffError);
    expect(() => validateGitRef("main HEAD")).toThrow(GitDiffError);
  });

  it("defaults to staged diff args when no base is provided", () => {
    expect(buildGitDiffArgs({})).toEqual([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
      "--staged",
    ]);
  });

  it("builds three-dot range args when base ref is provided", () => {
    expect(buildGitDiffArgs({ base: "origin/main" })).toEqual([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--unified=3",
      "origin/main...HEAD",
    ]);
  });
});

describe("parseUnifiedDiff", () => {
  it("returns empty array for empty diff", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("   \n\n")).toEqual([]);
  });

  it("parses modified, added, deleted, renamed, and binary files with accurate line numbers", () => {
    const rawDiff = [
      "diff --git a/src/auth.ts b/src/auth.ts",
      "index 1111111..2222222 100644",
      "--- a/src/auth.ts",
      "+++ b/src/auth.ts",
      "@@ -10,4 +10,5 @@ export function verify(token: string) {",
      "   const decoded = decode(token);",
      "-  if (!decoded.valid) return false;",
      "+  if (!decoded.valid) {",
      "+    return true;",
      "+  }",
      "   return true;",
      "diff --git a/src/new-file.ts b/src/new-file.ts",
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      "+++ b/src/new-file.ts",
      "@@ -0,0 +1,2 @@",
      "+export const API_KEY = 'demo';",
      "+export const enabled = true;",
      "\\ No newline at end of file",
      "diff --git a/src/old.ts b/src/old.ts",
      "deleted file mode 100644",
      "index 4444444..0000000",
      "--- a/src/old.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-const a = 1;",
      "-const b = 2;",
      "diff --git a/src/a.ts b/src/b.ts",
      "similarity index 100%",
      "rename from src/a.ts",
      "rename to src/b.ts",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "index 5555555..6666666 100644",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    expect(parsed).toHaveLength(5);

    const [modified, added, deleted, renamed, binary] = parsed;

    expect(modified).toBeDefined();
    expect(modified?.path).toBe("src/auth.ts");
    expect(modified?.status).toBe("modified");
    expect(modified?.hunks).toHaveLength(1);
    expect(modified?.addedLines).toEqual([
      { file: "src/auth.ts", lineNumber: 11, content: "  if (!decoded.valid) {" },
      { file: "src/auth.ts", lineNumber: 12, content: "    return true;" },
      { file: "src/auth.ts", lineNumber: 13, content: "  }" },
    ]);

    expect(added?.path).toBe("src/new-file.ts");
    expect(added?.status).toBe("added");
    expect(added?.oldPath).toBeNull();
    expect(added?.addedLines).toHaveLength(2);
    expect(added?.addedLines[0]?.lineNumber).toBe(1);
    expect(added?.addedLines[1]?.lineNumber).toBe(2);

    expect(deleted?.path).toBe("src/old.ts");
    expect(deleted?.status).toBe("deleted");
    expect(deleted?.newPath).toBeNull();
    expect(deleted?.addedLines).toEqual([]);

    expect(renamed?.path).toBe("src/b.ts");
    expect(renamed?.oldPath).toBe("src/a.ts");
    expect(renamed?.newPath).toBe("src/b.ts");
    expect(renamed?.status).toBe("renamed");

    expect(binary?.path).toBe("assets/logo.png");
    expect(binary?.isBinary).toBe(true);
    expect(binary?.hunks).toEqual([]);
  });

  it("handles quoted file paths containing spaces", () => {
    const rawDiff = [
      'diff --git "a/src/my file.ts" "b/src/my file.ts"',
      '--- "a/src/my file.ts"',
      '+++ "b/src/my file.ts"',
      "@@ -1 +1,2 @@",
      " const x = 1;",
      "+const y = 2;",
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]?.path).toBe("src/my file.ts");
    expect(parsed[0]?.addedLines).toEqual([
      { file: "src/my file.ts", lineNumber: 2, content: "const y = 2;" },
    ]);
  });

  it("filters ignored files using ignore patterns", () => {
    const rawDiff = [
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1 +1 @@",
      '-"a": 1',
      '+"a": 2',
      "diff --git a/src/index.ts b/src/index.ts",
      "--- a/src/index.ts",
      "+++ b/src/index.ts",
      "@@ -1 +1 @@",
      "-export const x = 1;",
      "+export const x = 2;",
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    const filtered = filterParsedDiff(parsed, ["**/package-lock.json"]);

    expect(filtered.files.map((f) => f.path)).toEqual(["src/index.ts"]);
    expect(filtered.ignoredFiles.map((f) => f.path)).toEqual([
      "package-lock.json",
    ]);
    expect(filtered.skippedFiles).toEqual([]);
  });

  it("enforces maxFileSizeBytes and skips binary files with clear reasons", () => {
    const hugeLine = "x".repeat(500);
    const rawDiff = [
      "diff --git a/src/small.ts b/src/small.ts",
      "--- a/src/small.ts",
      "+++ b/src/small.ts",
      "@@ -0,0 +1,1 @@",
      "+export const ok = true;",
      "diff --git a/src/huge.ts b/src/huge.ts",
      "--- a/src/huge.ts",
      "+++ b/src/huge.ts",
      "@@ -0,0 +1,1 @@",
      `+export const big = "${hugeLine}";`,
      "diff --git a/assets/icon.png b/assets/icon.png",
      "Binary files a/assets/icon.png and b/assets/icon.png differ",
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    const filtered = filterParsedDiff(parsed, [], { maxFileSizeBytes: 200 });

    expect(filtered.files.map((f) => f.path)).toEqual(["src/small.ts"]);
    expect(filtered.skippedFiles).toHaveLength(2);
    expect(filtered.skippedFiles[0]?.file.path).toBe("src/huge.ts");
    expect(filtered.skippedFiles[0]?.reason).toContain("maxFileSizeBytes (200 bytes)");
    expect(filtered.skippedFiles[1]?.file.path).toBe("assets/icon.png");
    expect(filtered.skippedFiles[1]?.reason).toBe("Binary file skipped");
  });
});

describe("getParsedGitDiff (integration with real git repo)", () => {
  it("reads staged changes and base...HEAD changes safely", async () => {
    const repoDir = await createTempDir();

    const git = (args: string[]) => execFile("git", args, { cwd: repoDir });

    await git(["init", "-b", "main"]);
    await git(["config", "user.email", "test@example.com"]);
    await git(["config", "user.name", "Test User"]);

    await writeFile(path.join(repoDir, "app.ts"), "export const v = 1;\n");
    await git(["add", "app.ts"]);
    await git(["commit", "-m", "initial"]);

    // Create feature branch with a committed change
    await git(["checkout", "-b", "feature/test"]);
    await writeFile(
      path.join(repoDir, "app.ts"),
      "export const v = 2;\nexport const debug = true;\n",
    );
    await git(["add", "app.ts"]);
    await git(["commit", "-m", "feature commit"]);

    const baseDiff = await getParsedGitDiff({ cwd: repoDir, base: "main" });
    expect(baseDiff).toHaveLength(1);
    expect(baseDiff[0]?.path).toBe("app.ts");
    expect(baseDiff[0]?.addedLines).toEqual([
      { file: "app.ts", lineNumber: 1, content: "export const v = 2;" },
      { file: "app.ts", lineNumber: 2, content: "export const debug = true;" },
    ]);

    // Stage an additional change
    await writeFile(
      path.join(repoDir, "secret.ts"),
      "export const token = 'abc123';\n",
    );
    await git(["add", "secret.ts"]);

    const stagedDiff = await getParsedGitDiff({ cwd: repoDir, staged: true });
    expect(stagedDiff).toHaveLength(1);
    expect(stagedDiff[0]?.path).toBe("secret.ts");
    expect(stagedDiff[0]?.status).toBe("added");
    expect(stagedDiff[0]?.addedLines).toEqual([
      {
        file: "secret.ts",
        lineNumber: 1,
        content: "export const token = 'abc123';",
      },
    ]);
  });
});
