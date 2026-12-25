import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import packageJson from "../package.json" with { type: "json" };
import {
  ConfigError,
  loadConfig,
  OutputFormatSchema,
  type DiffguardConfig,
  type OutputFormat,
} from "./config/loadConfig.js";
import {
  filterParsedDiff,
  getParsedGitDiff,
  GitDiffError,
  type GetGitDiffOptions,
  type ParsedDiffFile,
} from "./git/diff.js";
import { runInit } from "./init.js";
import {
  createLlmReviewer,
  deduplicateFindings,
  getReviewableDiffFiles,
  loadProjectContext,
  resolveLlmConfigFromEnv,
  type LlmReviewer,
} from "./llm/index.js";
import { formatGithubReport } from "./reporters/github.js";
import { formatJsonReport } from "./reporters/json.js";
import { formatTerminalReport } from "./reporters/terminal.js";
import {
  applyInlineSuppressions,
  BUILTIN_RULES,
  runDeterministicRules,
  type Rule,
} from "./rules/index.js";
import {
  countFindings,
  shouldFailAudit,
  sortFindings,
  type AuditResult,
  type DiffMode,
  type Finding,
  type LlmReviewMetadata,
} from "./types/findings.js";

export const CLI_VERSION: string = packageJson.version;

export interface CliOptions {
  staged?: boolean;
  base?: string;
  config?: string;
  format?: string;
  strict?: boolean;
  llm?: boolean;
}

export interface AuditContext {
  files: readonly ParsedDiffFile[];
  config: DiffguardConfig;
  mode: DiffMode;
  baseRef?: string;
}

export type AuditAnalyzer = (
  context: AuditContext,
) => Promise<Finding[]> | Finding[];

export interface CliRuntimeDeps {
  cwd?: string;
  env?: Record<string, string | undefined>;
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  getDiff?: (options: GetGitDiffOptions) => Promise<ParsedDiffFile[]>;
  rules?: readonly Rule[];
  llmReviewer?: LlmReviewer | null;
  analyzers?: readonly AuditAnalyzer[];
  color?: boolean;
}

export interface RunAuditParams {
  cwd?: string;
  env?: Record<string, string | undefined>;
  staged?: boolean;
  base?: string;
  configPath?: string;
  format?: OutputFormat;
  strict?: boolean;
  noLlm?: boolean;
  getDiff?: (options: GetGitDiffOptions) => Promise<ParsedDiffFile[]>;
  rules?: readonly Rule[];
  llmReviewer?: LlmReviewer | null;
  analyzers?: readonly AuditAnalyzer[];
}

export interface RunAuditOutput {
  result: AuditResult;
  format: OutputFormat;
}

export async function runAudit(
  params: RunAuditParams = {},
): Promise<RunAuditOutput> {
  const cwd = params.cwd ?? process.cwd();
  const loaded = await loadConfig({
    cwd,
    ...(params.configPath !== undefined ? { configPath: params.configPath } : {}),
  });

  const format: OutputFormat = params.format ?? loaded.config.format;
  const strict: boolean = params.strict ?? loaded.config.strict;

  const mode: DiffMode = params.base !== undefined ? "base" : "staged";
  const diffOptions: GetGitDiffOptions = {
    cwd,
    ...(params.base !== undefined ? { base: params.base } : { staged: true }),
  };

  const fetchDiff = params.getDiff ?? getParsedGitDiff;
  const parsedFiles = await fetchDiff(diffOptions);
  const { files, ignoredFiles, skippedFiles } = filterParsedDiff(
    parsedFiles,
    loaded.config.ignore,
    { maxFileSizeBytes: loaded.config.maxFileSizeBytes },
  );

  const addedLinesScanned = files.reduce(
    (sum, file) => sum + file.addedLines.length,
    0,
  );

  const deterministicFindings = runDeterministicRules(
    {
      files,
      repoRoot: cwd,
      config: loaded.config,
    },
    params.rules ?? BUILTIN_RULES,
  );

  const llmFindings: Finding[] = [];
  let llmReview: LlmReviewMetadata;

  if (params.noLlm === true) {
    llmReview = {
      status: "skipped",
      notice: "AI semantic review skipped: disabled via --no-llm.",
    };
  } else {
    try {
      let reviewer: LlmReviewer | null = null;
      let skipReason: string | undefined;

      if (params.llmReviewer !== undefined) {
        reviewer = params.llmReviewer;
        if (reviewer === null) {
          skipReason = "AI semantic review skipped.";
        }
      } else {
        const resolved = resolveLlmConfigFromEnv(params.env ?? process.env);
        if (resolved.config !== null) {
          reviewer = createLlmReviewer(resolved.config);
        } else {
          skipReason = resolved.skipReason;
        }
      }

      if (reviewer === null) {
        llmReview = {
          status: "skipped",
          ...(skipReason !== undefined ? { notice: skipReason } : {}),
        };
      } else if (getReviewableDiffFiles(files).length === 0) {
        llmReview = {
          status: "skipped",
          provider: reviewer.provider,
          model: reviewer.model,
          notice:
            "AI semantic review skipped: no added or modified diff hunks to review.",
        };
      } else {
        const projectContext = await loadProjectContext(cwd, loaded.config);
        const aiFindings = await reviewer.review({
          files,
          repoRoot: cwd,
          config: loaded.config,
          projectContext,
        });
        llmFindings.push(...aiFindings);
        llmReview = {
          status: "completed",
          provider: reviewer.provider,
          model: reviewer.model,
        };
      }
    } catch (error) {
      llmReview = {
        status: "error",
        notice: `AI semantic review failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const analyzers = params.analyzers ?? [];
  const context: AuditContext = {
    files,
    config: loaded.config,
    mode,
    ...(params.base !== undefined ? { baseRef: params.base } : {}),
  };

  const extraDeterministic: Finding[] = [];
  const extraLlm: Finding[] = [];

  for (const analyzer of analyzers) {
    const findings = await analyzer(context);
    for (const finding of findings) {
      if (finding.source === "llm") {
        extraLlm.push(finding);
      } else {
        extraDeterministic.push(finding);
      }
    }
  }

  const mergedFindings = deduplicateFindings(
    [...deterministicFindings, ...extraDeterministic],
    [...llmFindings, ...extraLlm],
  );
  const unsuppressedFindings = applyInlineSuppressions(
    mergedFindings,
    files,
  ).findings;

  const sortedFindings = sortFindings(unsuppressedFindings);
  const counts = countFindings(sortedFindings);
  const failed = shouldFailAudit(sortedFindings, strict);

  const skippedFilesInfo = skippedFiles.map((entry) => ({
    path: entry.file.path,
    reason: entry.reason,
  }));

  const result: AuditResult = {
    mode,
    ...(params.base !== undefined ? { baseRef: params.base } : {}),
    configPath: loaded.configPath,
    filesScanned: files.length,
    filesIgnored: ignoredFiles.length,
    ...(skippedFilesInfo.length > 0 ? { skippedFiles: skippedFilesInfo } : {}),
    addedLinesScanned,
    findings: sortedFindings,
    counts,
    strict,
    passed: !failed,
    exitCode: failed ? 1 : 0,
    llmReview,
  };

  return { result, format };
}

export function createProgram(): Command {
  const program = new Command();

  program
    .name("diffguard")
    .description(
      "Audit AI-generated git diffs and pull requests for security risks, secrets, and dangerous logic changes before commit or merge.",
    )
    .version(CLI_VERSION)
    .option(
      "--staged",
      "Audit staged git changes (git diff --staged). Default when --base is omitted.",
    )
    .option(
      "--base <ref>",
      "Audit changes between <ref> and HEAD (git diff <ref>...HEAD).",
    )
    .option(
      "--config <path>",
      "Path to optional .diffguard.json or .diffguard.yml config file.",
    )
    .option(
      "--format <format>",
      "Output format: terminal, json, or github.",
    )
    .option(
      "--strict",
      "Exit with code 1 on medium or high findings (default: high findings only).",
    )
    .option(
      "--no-llm",
      "Skip AI semantic review even if DIFFGUARD_API_KEY is set.",
    );

  return program;
}

export async function runCli(
  argv: string[] = process.argv,
  deps: CliRuntimeDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((msg: string) => console.log(msg));
  const stderr = deps.stderr ?? ((msg: string) => console.error(msg));

  const program = createProgram();
  let initHandled = false;
  let initExitCode = 0;

  // Register a root action so Commander allows running `diffguard [options]`
  // directly alongside the `init` subcommand.
  program.action(() => undefined);

  program
    .command("init")
    .description(
      "Generate starter .diffguard.json and .github/workflows/diffguard.yml for this repository.",
    )
    .option(
      "-f, --force",
      "Overwrite existing .diffguard.json or workflow files.",
    )
    .action(async (initOpts: { force?: boolean }) => {
      initHandled = true;
      try {
        const res = await runInit({
          ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
          ...(initOpts.force !== undefined ? { force: initOpts.force } : {}),
        });
        const stackText =
          res.detectedStacks.length > 0
            ? res.detectedStacks.join(", ")
            : "generic";
        const lines: string[] = [`diffguard init (detected: ${stackText})`];
        for (const file of res.created) {
          lines.push(`  created: ${file}`);
        }
        for (const file of res.skipped) {
          lines.push(`  skipped (already exists): ${file}`);
        }
        stdout(lines.join("\n"));
        initExitCode = 0;
      } catch (error) {
        stderr(
          `Error: ${error instanceof Error ? error.message : String(error)}`,
        );
        initExitCode = 2;
      }
    });

  program.exitOverride();
  program.configureOutput({
    writeOut: (str) => stdout(str.replace(/\n$/, "")),
    writeErr: (str) => stderr(str.replace(/\n$/, "")),
  });

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode;
    }
    throw error;
  }

  if (initHandled) {
    return initExitCode;
  }

  const opts = program.opts<CliOptions>();

  if (opts.staged === true && opts.base !== undefined) {
    stderr("Error: Cannot use --staged and --base together. Choose one diff source.");
    return 2;
  }

  let format: OutputFormat | undefined;
  if (opts.format !== undefined) {
    const parsedFormat = OutputFormatSchema.safeParse(opts.format);
    if (!parsedFormat.success) {
      stderr(
        `Error: Invalid --format "${opts.format}". Expected "terminal", "json", or "github".`,
      );
      return 2;
    }
    format = parsedFormat.data;
  }

  try {
    const { result, format: resolvedFormat } = await runAudit({
      ...(deps.cwd !== undefined ? { cwd: deps.cwd } : {}),
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(opts.staged !== undefined ? { staged: opts.staged } : {}),
      ...(opts.base !== undefined ? { base: opts.base } : {}),
      ...(opts.config !== undefined ? { configPath: opts.config } : {}),
      ...(format !== undefined ? { format } : {}),
      ...(opts.strict !== undefined ? { strict: opts.strict } : {}),
      ...(opts.llm === false ? { noLlm: true } : {}),
      ...(deps.getDiff !== undefined ? { getDiff: deps.getDiff } : {}),
      ...(deps.rules !== undefined ? { rules: deps.rules } : {}),
      ...(deps.llmReviewer !== undefined
        ? { llmReviewer: deps.llmReviewer }
        : {}),
      ...(deps.analyzers !== undefined ? { analyzers: deps.analyzers } : {}),
    });

    const output =
      resolvedFormat === "json"
        ? formatJsonReport(result)
        : resolvedFormat === "github"
          ? formatGithubReport(result)
          : formatTerminalReport(result, {
              ...(deps.color !== undefined ? { color: deps.color } : {}),
            });

    stdout(output);
    return result.exitCode;
  } catch (error) {
    if (error instanceof ConfigError || error instanceof GitDiffError) {
      stderr(`Error: ${error.message}`);
      return 2;
    }
    stderr(
      `Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 2;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    const resolvedEntry = realpathSync(path.resolve(entry));
    const resolvedSelf = realpathSync(fileURLToPath(import.meta.url));
    return resolvedEntry === resolvedSelf;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const exitCode = await runCli(process.argv);
  process.exitCode = exitCode;
}
