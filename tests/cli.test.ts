import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli, type AuditAnalyzer } from "../src/cli.js";
import { parseUnifiedDiff, type ParsedDiffFile } from "../src/git/diff.js";
import type { AuditResult, Finding } from "../src/types/findings.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "diffguard-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const mockDiffFiles: ParsedDiffFile[] = [
  {
    path: "src/app.ts",
    oldPath: "src/app.ts",
    newPath: "src/app.ts",
    status: "modified",
    isBinary: false,
    hunks: [],
    addedLines: [
      { file: "src/app.ts", lineNumber: 10, content: "const x = 1;" },
    ],
  },
];

describe("runCli", () => {
  it("defaults to staged diff and terminal output", async () => {
    const dir = await createTempDir();
    const out: string[] = [];
    const err: string[] = [];
    const getDiff = vi.fn().mockResolvedValue(mockDiffFiles);

    const code = await runCli(["node", "diffguard"], {
      cwd: dir,
      stdout: (m) => out.push(m),
      stderr: (m) => err.push(m),
      getDiff,
      color: false,
    });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(getDiff).toHaveBeenCalledWith({ cwd: dir, staged: true });
    expect(out.join("\n")).toContain("diffguard (staged diff)");
    expect(out.join("\n")).toContain("No findings detected.");
  });

  it("supports --base <ref> and --format json", async () => {
    const dir = await createTempDir();
    const out: string[] = [];
    const getDiff = vi.fn().mockResolvedValue(mockDiffFiles);

    const code = await runCli(
      ["node", "diffguard", "--base", "main", "--format", "json"],
      {
        cwd: dir,
        stdout: (m) => out.push(m),
        stderr: () => undefined,
        getDiff,
      },
    );

    expect(code).toBe(0);
    expect(getDiff).toHaveBeenCalledWith({ cwd: dir, base: "main" });
    const parsed = JSON.parse(out.join("\n")) as AuditResult;
    expect(parsed.mode).toBe("base");
    expect(parsed.baseRef).toBe("main");
    expect(parsed.filesScanned).toBe(1);
    expect(parsed.passed).toBe(true);
  });

  it("exits 0 on medium finding by default and 1 with --strict", async () => {
    const dir = await createTempDir();
    const mediumFinding: Finding = {
      severity: "medium",
      category: "security",
      file: "src/app.ts",
      line: 10,
      title: "Unvalidated redirect target",
      reason: "User-supplied URL used in redirect.",
      suggestion: "Validate redirect URL against an allowlist.",
      source: "deterministic",
    };
    const analyzer: AuditAnalyzer = () => [mediumFinding];
    const getDiff = vi.fn().mockResolvedValue(mockDiffFiles);

    const normalCode = await runCli(["node", "diffguard"], {
      cwd: dir,
      stdout: () => undefined,
      stderr: () => undefined,
      getDiff,
      analyzers: [analyzer],
      color: false,
    });
    expect(normalCode).toBe(0);

    const strictCode = await runCli(["node", "diffguard", "--strict"], {
      cwd: dir,
      stdout: () => undefined,
      stderr: () => undefined,
      getDiff,
      analyzers: [analyzer],
      color: false,
    });
    expect(strictCode).toBe(1);
  });

  it("exits 1 on high finding even without --strict", async () => {
    const dir = await createTempDir();
    const highFinding: Finding = {
      severity: "high",
      category: "secret",
      file: "src/app.ts",
      line: 10,
      title: "Private key committed",
      reason: "PEM private key detected in diff.",
      suggestion: "Remove key and rotate credentials immediately.",
      source: "deterministic",
    };
    const getDiff = vi.fn().mockResolvedValue(mockDiffFiles);

    const code = await runCli(["node", "diffguard"], {
      cwd: dir,
      stdout: () => undefined,
      stderr: () => undefined,
      getDiff,
      analyzers: [() => [highFinding]],
      color: false,
    });

    expect(code).toBe(1);
  });

  it("loads --config file and applies config defaults", async () => {
    const dir = await createTempDir();
    const configPath = path.join(dir, "custom.diffguard.json");
    await writeFile(
      configPath,
      JSON.stringify({
        format: "json",
        strict: true,
      }),
    );

    const out: string[] = [];
    const getDiff = vi.fn().mockResolvedValue(mockDiffFiles);

    const code = await runCli(["node", "diffguard", "--config", configPath], {
      cwd: dir,
      stdout: (m) => out.push(m),
      stderr: () => undefined,
      getDiff,
    });

    expect(code).toBe(0);
    const parsed = JSON.parse(out.join("\n")) as AuditResult;
    expect(parsed.configPath).toBe(configPath);
    expect(parsed.strict).toBe(true);
  });

  it("returns exit code 2 when --staged and --base are passed together", async () => {
    const err: string[] = [];
    const code = await runCli(
      ["node", "diffguard", "--staged", "--base", "main"],
      {
        stdout: () => undefined,
        stderr: (m) => err.push(m),
      },
    );

    expect(code).toBe(2);
    expect(err.join("\n")).toContain("Cannot use --staged and --base together");
  });

  it("returns exit code 2 on invalid --format value", async () => {
    const err: string[] = [];
    const code = await runCli(["node", "diffguard", "--format", "yaml"], {
      stdout: () => undefined,
      stderr: (m) => err.push(m),
    });

    expect(code).toBe(2);
    expect(err.join("\n")).toContain('Invalid --format "yaml"');
  });

  it("runs deterministic rules before custom/LLM analyzers and exits 1 on high findings", async () => {
    const dir = await createTempDir();
    const out: string[] = [];
    const order: string[] = [];

    const fakeStripeKey = ["sk", "live", "51Nx9AbCdEfGhIjKlMnOpQrStUv"].join(
      "_",
    );
    const rawDiff = [
      "diff --git a/src/payments.ts b/src/payments.ts",
      "--- a/src/payments.ts",
      "+++ b/src/payments.ts",
      "@@ -1,2 +1,3 @@",
      " export const mode = 'live';",
      `+export const stripeKey = '${fakeStripeKey}';`,
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    const getDiff = vi.fn().mockResolvedValue(parsed);
    const customAnalyzer: AuditAnalyzer = () => {
      order.push("llm-analyzer");
      return [];
    };

    const code = await runCli(["node", "diffguard", "--format", "json"], {
      cwd: dir,
      stdout: (m) => out.push(m),
      stderr: () => undefined,
      getDiff,
      analyzers: [customAnalyzer],
    });

    expect(code).toBe(1);
    expect(order).toEqual(["llm-analyzer"]);
    const report = JSON.parse(out.join("\n")) as AuditResult;
    expect(report.passed).toBe(false);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]?.source).toBe("deterministic");
    expect(report.findings[0]?.category).toBe("secret");
  });
});
