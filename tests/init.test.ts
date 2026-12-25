import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.js";
import { DiffguardConfigSchema } from "../src/config/loadConfig.js";
import { detectProjectStacks, runInit } from "../src/init.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "diffguard-init-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("diffguard init", () => {
  it("auto-detects Node, Laravel, Python, and Go stacks", async () => {
    const dir = await createTempDir();
    await writeFile(path.join(dir, "package.json"), "{}");
    await writeFile(path.join(dir, "composer.json"), "{}");
    await writeFile(path.join(dir, "pyproject.toml"), "");
    await writeFile(path.join(dir, "go.mod"), "module example.com/app\n");

    const stacks = await detectProjectStacks(dir);
    expect(stacks).toEqual(["node", "laravel", "python", "go"]);
  });

  it("generates valid .diffguard.json and GitHub workflow tailored to detected stacks", async () => {
    const dir = await createTempDir();
    await writeFile(path.join(dir, "composer.json"), "{}");
    await writeFile(path.join(dir, "package.json"), "{}");

    const res = await runInit({ cwd: dir });
    expect(res.detectedStacks).toEqual(["node", "laravel"]);
    expect(res.created).toEqual([
      ".diffguard.json",
      ".github/workflows/diffguard.yml",
    ]);
    expect(res.skipped).toEqual([]);

    const rawConfig = await readFile(path.join(dir, ".diffguard.json"), "utf8");
    const parsedConfig = DiffguardConfigSchema.parse(JSON.parse(rawConfig));
    expect(parsedConfig.ignore).toContain("vendor/**");
    expect(parsedConfig.ignore).toContain("storage/**");
    expect(parsedConfig.rules.ignoreTestFixtures).toBe(true);

    const workflow = await readFile(
      path.join(dir, ".github/workflows/diffguard.yml"),
      "utf8",
    );
    expect(workflow).toContain("actions/checkout@v4");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain("--format github");
    expect(workflow).toContain("--no-llm");
    expect(workflow).toContain('if [ -z "${DIFFGUARD_API_KEY}" ]');
  });

  it("does not overwrite existing files unless --force is passed", async () => {
    const dir = await createTempDir();
    const customConfig = '{"strict": true}\n';
    await writeFile(path.join(dir, ".diffguard.json"), customConfig);

    const first = await runInit({ cwd: dir });
    expect(first.skipped).toEqual([".diffguard.json"]);
    expect(first.created).toEqual([".github/workflows/diffguard.yml"]);
    expect(await readFile(path.join(dir, ".diffguard.json"), "utf8")).toBe(
      customConfig,
    );

    const forced = await runInit({ cwd: dir, force: true });
    expect(forced.created).toEqual([
      ".diffguard.json",
      ".github/workflows/diffguard.yml",
    ]);
    expect(forced.skipped).toEqual([]);
    expect(await readFile(path.join(dir, ".diffguard.json"), "utf8")).not.toBe(
      customConfig,
    );
  });

  it("runs cleanly through the CLI `init` subcommand", async () => {
    const dir = await createTempDir();
    await writeFile(path.join(dir, "go.mod"), "module example.com/svc\n");
    const out: string[] = [];

    const exitCode = await runCli(["node", "diffguard", "init"], {
      cwd: dir,
      stdout: (m) => out.push(m),
      stderr: () => undefined,
    });

    expect(exitCode).toBe(0);
    expect(out.join("\n")).toContain("detected: go");
    expect(out.join("\n")).toContain("created: .diffguard.json");
    expect(out.join("\n")).toContain(
      "created: .github/workflows/diffguard.yml",
    );
  });
});
