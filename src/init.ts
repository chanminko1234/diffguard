import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export type ProjectStack = "node" | "laravel" | "python" | "go";

export interface InitOptions {
  cwd?: string;
  force?: boolean;
}

export interface InitResult {
  detectedStacks: ProjectStack[];
  created: string[];
  skipped: string[];
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function detectProjectStacks(
  cwd: string,
): Promise<ProjectStack[]> {
  const stacks: ProjectStack[] = [];

  if (await fileExists(path.join(cwd, "package.json"))) {
    stacks.push("node");
  }
  if (await fileExists(path.join(cwd, "composer.json"))) {
    stacks.push("laravel");
  }
  if (
    (await fileExists(path.join(cwd, "pyproject.toml"))) ||
    (await fileExists(path.join(cwd, "requirements.txt")))
  ) {
    stacks.push("python");
  }
  if (await fileExists(path.join(cwd, "go.mod"))) {
    stacks.push("go");
  }

  return stacks;
}

function unique(items: readonly string[]): string[] {
  return [...new Set(items)];
}

export function buildStarterConfig(
  stacks: readonly ProjectStack[],
): Record<string, unknown> {
  const ignore: string[] = [
    "**/node_modules/**",
    "**/dist/**",
    "**/build/**",
    "coverage/**",
    "**/*.lock",
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "**/*.min.js",
    "**/*.snap",
  ];

  const testFixturePatterns: string[] = [
    "**/*.test.*",
    "**/*.spec.*",
    "**/__tests__/**",
    "**/fixtures/**",
    "**/examples/**",
    "**/*.example.*",
    "**/*.sample.*",
  ];

  if (stacks.includes("laravel")) {
    ignore.push("vendor/**", "storage/**", "bootstrap/cache/**");
    testFixturePatterns.push("tests/**", "database/seeders/**");
  }

  if (stacks.includes("python")) {
    ignore.push(".venv/**", "venv/**", "**/__pycache__/**", "**/*.pyc");
    testFixturePatterns.push("tests/**");
  }

  if (stacks.includes("go")) {
    ignore.push("vendor/**", "**/*.pb.go", "go.sum");
    testFixturePatterns.push("**/*_test.go", "**/testdata/**");
  }

  return {
    strict: false,
    format: "terminal",
    ignore: unique(ignore),
    maxFileSizeBytes: 200_000,
    customRules: [
      "Ensure all authenticated endpoints verify authorization before mutating state.",
      "Never log secrets, tokens, passwords, or raw authorization headers.",
    ],
    rules: {
      secrets: true,
      security: true,
      dangerousLogic: true,
      hardcodedSecrets: true,
      destructiveMigrationsSql: true,
      unsafeExecutionAuth: true,
      ignoreTestFixtures: true,
      testFixturePatterns: unique(testFixturePatterns),
    },
  };
}

export function buildStarterWorkflow(): string {
  return `name: diffguard PR Audit

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
  audit:
    name: Audit PR Diff
    runs-on: ubuntu-latest

    steps:
      - name: Checkout repository
        uses: actions/checkout@v7
        with:
          fetch-depth: 0

      - name: Set up Node.js
        uses: actions/setup-node@v7
        with:
          node-version: 22

      - name: Run diffguard audit
        env:
          BASE_REF: \${{ github.base_ref }}
          # Optional LLM credentials — omitted on fork PRs; falls back cleanly to --no-llm.
          DIFFGUARD_PROVIDER: \${{ secrets.DIFFGUARD_PROVIDER || vars.DIFFGUARD_PROVIDER }}
          DIFFGUARD_MODEL: \${{ secrets.DIFFGUARD_MODEL || vars.DIFFGUARD_MODEL }}
          DIFFGUARD_API_KEY: \${{ secrets.DIFFGUARD_API_KEY }}
          DIFFGUARD_BASE_URL: \${{ secrets.DIFFGUARD_BASE_URL || vars.DIFFGUARD_BASE_URL }}
        run: |
          if [ -z "\${DIFFGUARD_API_KEY}" ]; then
            npx --yes @chanminko/diffguard@latest --base "origin/\${BASE_REF}" --no-llm --format github
          else
            npx --yes @chanminko/diffguard@latest --base "origin/\${BASE_REF}" --format github
          fi
`;
}

export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const cwd = options.cwd ?? process.cwd();
  const force = options.force ?? false;
  const detectedStacks = await detectProjectStacks(cwd);

  const created: string[] = [];
  const skipped: string[] = [];

  const configRelPath = ".diffguard.json";
  const configFullPath = path.join(cwd, configRelPath);
  if (!force && (await fileExists(configFullPath))) {
    skipped.push(configRelPath);
  } else {
    const configContent = `${JSON.stringify(buildStarterConfig(detectedStacks), null, 2)}\n`;
    await writeFile(configFullPath, configContent, "utf8");
    created.push(configRelPath);
  }

  const workflowRelPath = path.posix.join(".github", "workflows", "diffguard.yml");
  const workflowFullPath = path.join(cwd, ".github", "workflows", "diffguard.yml");
  if (!force && (await fileExists(workflowFullPath))) {
    skipped.push(workflowRelPath);
  } else {
    await mkdir(path.dirname(workflowFullPath), { recursive: true });
    await writeFile(workflowFullPath, buildStarterWorkflow(), "utf8");
    created.push(workflowRelPath);
  }

  return {
    detectedStacks,
    created,
    skipped,
  };
}
