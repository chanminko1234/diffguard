import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const OutputFormatSchema = z.enum(["terminal", "json", "github"]);
export type OutputFormat = z.infer<typeof OutputFormatSchema>;

export const DEFAULT_IGNORE_PATTERNS: readonly string[] = [
  "**/package-lock.json",
  "**/pnpm-lock.yaml",
  "**/yarn.lock",
  "dist/**",
  "coverage/**",
  "**/*.min.js",
  "**/*.snap",
];

export const DEFAULT_TEST_FIXTURE_PATTERNS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/fixtures/**",
  "**/examples/**",
  "**/*.example.*",
  "**/*.sample.*",
];

const RulesConfigSchema = z.object({
  secrets: z.boolean().default(true),
  security: z.boolean().default(true),
  dangerousLogic: z.boolean().default(true),
  hardcodedSecrets: z.boolean().default(true),
  destructiveMigrationsSql: z.boolean().default(true),
  unsafeExecutionAuth: z.boolean().default(true),
  ignoreTestFixtures: z.boolean().default(false),
  testFixturePatterns: z
    .array(z.string().min(1))
    .default([...DEFAULT_TEST_FIXTURE_PATTERNS]),
});

export const DiffguardConfigSchema = z
  .object({
    strict: z.boolean().default(false),
    format: OutputFormatSchema.default("terminal"),
    ignore: z.array(z.string().min(1)).default([...DEFAULT_IGNORE_PATTERNS]),
    maxFileSizeBytes: z.number().int().positive().default(200_000),
    customRules: z.array(z.string().min(1)).default([]),
    rules: RulesConfigSchema.default({}),
  })
  .strict();

export type DiffguardConfig = z.infer<typeof DiffguardConfigSchema>;

export interface LoadedConfig {
  config: DiffguardConfig;
  configPath: string | null;
}

export class ConfigError extends Error {
  public override readonly name = "ConfigError";

  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export const DEFAULT_CONFIG_FILENAMES = [
  ".diffguard.json",
  ".diffguard.yml",
  ".diffguard.yaml",
] as const;

export function getDefaultConfig(): DiffguardConfig {
  return DiffguardConfigSchema.parse({});
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function parseRawConfig(raw: string, filePath: string): unknown {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".json") {
    try {
      return JSON.parse(raw);
    } catch (error) {
      throw new ConfigError(
        `Failed to parse JSON config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  if (ext === ".yml" || ext === ".yaml") {
    try {
      const parsed: unknown = parseYaml(raw);
      return parsed ?? {};
    } catch (error) {
      throw new ConfigError(
        `Failed to parse YAML config at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }

  // Fallback for extensionless or custom-named config files: try JSON, then YAML.
  try {
    return JSON.parse(raw);
  } catch {
    try {
      const parsed: unknown = parseYaml(raw);
      return parsed ?? {};
    } catch (error) {
      throw new ConfigError(
        `Failed to parse config at ${filePath} as JSON or YAML.`,
        { cause: error },
      );
    }
  }
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const key = issue.path.length > 0 ? issue.path.join(".") : "root";
      return `${key}: ${issue.message}`;
    })
    .join("; ");
}

export interface LoadConfigOptions {
  cwd?: string;
  configPath?: string;
}

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();

  let targetPath: string | null = null;
  let rawContent: string | null = null;

  if (options.configPath !== undefined) {
    const resolved = path.resolve(cwd, options.configPath);
    try {
      rawContent = await readFile(resolved, "utf8");
      targetPath = resolved;
    } catch (error) {
      if (isErrnoException(error) && error.code === "ENOENT") {
        throw new ConfigError(`Config file not found: ${resolved}`, {
          cause: error,
        });
      }
      throw new ConfigError(
        `Unable to read config file at ${resolved}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  } else {
    for (const filename of DEFAULT_CONFIG_FILENAMES) {
      const candidate = path.resolve(cwd, filename);
      try {
        rawContent = await readFile(candidate, "utf8");
        targetPath = candidate;
        break;
      } catch (error) {
        if (isErrnoException(error) && error.code === "ENOENT") {
          continue;
        }
        throw new ConfigError(
          `Unable to read config file at ${candidate}: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
  }

  if (targetPath === null || rawContent === null) {
    return {
      config: getDefaultConfig(),
      configPath: null,
    };
  }

  const parsed = parseRawConfig(rawContent, targetPath);
  const validated = DiffguardConfigSchema.safeParse(parsed);

  if (!validated.success) {
    throw new ConfigError(
      `Invalid config in ${targetPath}: ${formatZodIssues(validated.error)}`,
    );
  }

  return {
    config: validated.data,
    configPath: targetPath,
  };
}

function normalizePosixPath(value: string): string {
  return value.replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function globToRegExp(pattern: string): RegExp {
  let normalized = normalizePosixPath(pattern.trim());
  if (normalized.endsWith("/")) {
    normalized = `${normalized}**`;
  }

  let regexStr = "^";
  let i = 0;

  while (i < normalized.length) {
    const char = normalized[i];
    const next = normalized[i + 1];
    const afterNext = normalized[i + 2];

    if (char === "*" && next === "*") {
      if (afterNext === "/") {
        // `**/` matches zero or more directories
        regexStr += "(?:.*/)?";
        i += 3;
      } else {
        // `**` matches anything including path separators
        regexStr += ".*";
        i += 2;
      }
      continue;
    }

    if (char === "*") {
      regexStr += "[^/]*";
      i += 1;
      continue;
    }

    if (char === "?") {
      regexStr += "[^/]";
      i += 1;
      continue;
    }

    if (char !== undefined) {
      regexStr += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
    i += 1;
  }

  regexStr += "$";
  return new RegExp(regexStr);
}

export function matchesIgnorePattern(filePath: string, pattern: string): boolean {
  const trimmed = pattern.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const normalizedPath = normalizePosixPath(filePath);
  const regex = globToRegExp(trimmed);
  if (regex.test(normalizedPath)) {
    return true;
  }

  // If the pattern has no slash (e.g. "*.lock" or "package-lock.json"),
  // also match against the file basename.
  if (!trimmed.includes("/")) {
    const basename = path.posix.basename(normalizedPath);
    return regex.test(basename);
  }

  return false;
}

export function shouldIgnoreFile(
  filePath: string,
  patterns: readonly string[],
): boolean {
  return patterns.some((pattern) => matchesIgnorePattern(filePath, pattern));
}
