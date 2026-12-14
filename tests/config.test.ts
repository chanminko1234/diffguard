import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_IGNORE_PATTERNS,
  loadConfig,
  matchesIgnorePattern,
  shouldIgnoreFile,
} from "../src/config/loadConfig.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "diffguard-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("loadConfig", () => {
  it("returns defaults when no config file exists", async () => {
    const dir = await createTempDir();
    const loaded = await loadConfig({ cwd: dir });

    expect(loaded.configPath).toBeNull();
    expect(loaded.config.strict).toBe(false);
    expect(loaded.config.format).toBe("terminal");
    expect(loaded.config.ignore).toEqual([...DEFAULT_IGNORE_PATTERNS]);
    expect(loaded.config.rules).toMatchObject({
      secrets: true,
      security: true,
      dangerousLogic: true,
      hardcodedSecrets: true,
      destructiveMigrationsSql: true,
      unsafeExecutionAuth: true,
      ignoreTestFixtures: false,
    });
  });

  it("auto-discovers .diffguard.json", async () => {
    const dir = await createTempDir();
    const configFile = path.join(dir, ".diffguard.json");
    await writeFile(
      configFile,
      JSON.stringify({
        strict: true,
        format: "json",
        ignore: ["generated/**"],
      }),
    );

    const loaded = await loadConfig({ cwd: dir });
    expect(loaded.configPath).toBe(configFile);
    expect(loaded.config.strict).toBe(true);
    expect(loaded.config.format).toBe("json");
    expect(loaded.config.ignore).toEqual(["generated/**"]);
  });

  it("auto-discovers .diffguard.yml when .diffguard.json is absent", async () => {
    const dir = await createTempDir();
    const configFile = path.join(dir, ".diffguard.yml");
    await writeFile(
      configFile,
      ["strict: true", "format: terminal", "ignore:", "  - dist/**", "  - '*.snap'"].join(
        "\n",
      ),
    );

    const loaded = await loadConfig({ cwd: dir });
    expect(loaded.configPath).toBe(configFile);
    expect(loaded.config.strict).toBe(true);
    expect(loaded.config.ignore).toEqual(["dist/**", "*.snap"]);
  });

  it("throws ConfigError when explicit config path does not exist", async () => {
    const dir = await createTempDir();
    await expect(
      loadConfig({ cwd: dir, configPath: "missing.json" }),
    ).rejects.toThrow(ConfigError);
  });

  it("throws ConfigError on invalid schema or unknown keys", async () => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, ".diffguard.json"),
      JSON.stringify({
        format: "xml",
        unknownOption: true,
      }),
    );

    await expect(loadConfig({ cwd: dir })).rejects.toThrow(ConfigError);
  });
});

describe("ignore pattern matching", () => {
  it("matches glob patterns accurately", () => {
    expect(matchesIgnorePattern("package-lock.json", "**/package-lock.json")).toBe(
      true,
    );
    expect(
      matchesIgnorePattern("apps/web/package-lock.json", "**/package-lock.json"),
    ).toBe(true);
    expect(matchesIgnorePattern("dist/cli.js", "dist/**")).toBe(true);
    expect(matchesIgnorePattern("src/cli.ts", "dist/**")).toBe(false);
    expect(matchesIgnorePattern("src/__snapshots__/a.test.ts.snap", "**/*.snap")).toBe(
      true,
    );
    expect(matchesIgnorePattern("src/foo.snap", "*.snap")).toBe(true);
    expect(matchesIgnorePattern("src/generated/types.ts", "src/generated/")).toBe(
      true,
    );
  });

  it("evaluates arrays of patterns via shouldIgnoreFile", () => {
    expect(shouldIgnoreFile("dist/bundle.min.js", DEFAULT_IGNORE_PATTERNS)).toBe(
      true,
    );
    expect(shouldIgnoreFile("src/security/auth.ts", DEFAULT_IGNORE_PATTERNS)).toBe(
      false,
    );
  });
});
