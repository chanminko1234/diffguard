# diffguard

Audit AI-generated git diffs and pull requests for security risks, leaked secrets, destructive migrations, and dangerous logic changes before commit or merge.

[![npm version](https://img.shields.io/npm/v/%40chanminko%2Fdiffguard)](https://www.npmjs.com/package/@chanminko/diffguard)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![CI](https://github.com/chanminko1234/diffguard/actions/workflows/diffguard.yml/badge.svg)](https://github.com/chanminko1234/diffguard/actions/workflows/diffguard.yml)

## How It Works

`diffguard` runs a two-stage audit pipeline on your git diff:

1. **Deterministic Rule Engine (always runs first)** — Fast, offline checks on parsed diff hunks before any LLM call:
   - `hardcoded-secrets`: API keys (AWS, GitHub, Stripe, OpenAI/Anthropic, Slack, Google), PEM private keys, Bearer tokens, database URLs with embedded credentials, and high-entropy secret assignments.
   - `destructive-migrations-sql`: `DROP TABLE`/`SCHEMA`/`DATABASE`, `DROP COLUMN`, `TRUNCATE`, ORM schema drops (`dropTable`, `dropColumn`), and bulk `DELETE`/`UPDATE` statements missing a `WHERE` clause.
   - `unsafe-execution-auth`: `eval()`, `new Function()`, `child_process` `exec`/`execSync` with string interpolation or concatenation, disabled TLS verification (`rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0`), and auth/webhook signature bypasses.
2. **Optional AI Semantic Review** — When `DIFFGUARD_API_KEY` is configured, sends only added/modified diff hunks plus auto-detected project context (`CLAUDE.md`, `AGENTS.md`, and `.diffguard.json` `customRules`) to your chosen LLM provider, validates structured JSON output with `zod`, and deduplicates overlapping findings against deterministic rules. If no API key is set, this stage is skipped gracefully with a clear notice.

## Quickstart

### Install & Run

```bash
# Scaffold .diffguard.json and GitHub Actions workflow automatically
npx @chanminko/diffguard init

# Run directly with npx (no global install needed)
npx @chanminko/diffguard --staged

# Fast local offline check (skip LLM even if DIFFGUARD_API_KEY is set)
npx @chanminko/diffguard --staged --no-llm

# Emit GitHub Actions inline PR annotations
npx @chanminko/diffguard --base origin/main --format github

# Or install globally / as a devDependency — exposes the `diffguard` binary
npm install -D @chanminko/diffguard
npx diffguard --staged
```

### Local Development Build

```bash
npm install
npm run build
```

### Audit Local Changes

```bash
# Audit staged changes (default when no diff flag is passed)
npm run dev -- --staged

# Audit current branch against origin/main
npm run dev -- --base origin/main

# Output structured JSON for CI or scripting
npm run dev -- --base origin/main --format json

# Strict mode: fail (exit code 1) on medium OR high findings
npm run dev -- --staged --strict

# Run the compiled CLI directly
node dist/cli.js --base origin/main --format terminal
```

## Demo

```text
$ npx @chanminko/diffguard --staged
diffguard (staged diff)
2 files scanned | 14 added lines | 1 ignored

[HIGH] Hardcoded Stripe live key detected (secret, hardcoded-secrets, deterministic)
  Location:   src/orders.ts:11
  Reason:     Live Stripe secret or restricted keys allow unauthorized charges, refunds, or customer data access.
  Suggestion: Roll the Stripe key immediately and read it from a secure environment variable.

[MEDIUM] Missing idempotency key on payment charge (dangerous-logic, llm)
  Location:   src/orders.ts:12
  Reason:     Retrying chargeWithoutIdempotency can double-charge the customer on transient network errors.
  Suggestion: Pass a deterministic idempotency key derived from orderId to the payment provider.

Summary: FAIL — 1 high, 1 medium, 0 low
AI Review: completed (openai/gpt-4o-mini)
# exits with code 1
```

*(If `DIFFGUARD_API_KEY` is omitted, the footer prints `Note: AI semantic review skipped: DIFFGUARD_API_KEY is not set.` and deterministic checks still enforce exit codes.)*

### CLI Options & Commands

| Command / Flag | Description | Default |
| --- | --- | --- |
| `init [--force]` | Auto-detect project stack (Node, Laravel/PHP, Python, Go) and generate `.diffguard.json` + `.github/workflows/diffguard.yml` (skips existing files unless `--force` is passed) | — |
| `--staged` | Audit staged changes (`git diff --staged`) | Enabled when `--base` is omitted |
| `--base <ref>` | Audit branch changes (`git diff <ref>...HEAD`) | — |
| `--config <path>` | Path to `.diffguard.json` or `.diffguard.yml` | Auto-discovers in repo root |
| `--format <terminal\|json\|github>` | Output format (`github` emits `::error`/`::warning`/`::notice` PR annotations) | `terminal` |
| `--strict` | Exit `1` on medium or high findings (default: high only) | `false` |
| `--no-llm` | Skip AI semantic review even when `DIFFGUARD_API_KEY` is set | `false` |

### Inline Suppression

To suppress a known safe line without ignoring the whole file, place a `diffguard-ignore-next-line` comment directly above it (`//`, `#`, or `--`). Pass a `ruleId` to suppress only that specific rule while keeping unrelated checks active:

```ts
// diffguard-ignore-next-line hardcoded-secrets
const dummyFixtureKey = "AKIAIOSFODNN7EXAMPLE";
```

```sql
-- diffguard-ignore-next-line destructive-migrations-sql
DROP TABLE temp_import_staging;
```

```python
# diffguard-ignore-next-line
fixture_token = "AKIAIOSFODNN7EXAMPLE"
```

### Exit Codes

- `0`: Audit passed (no high findings, or no medium/high findings in `--strict` mode).
- `1`: Policy violation found.
- `2`: Invalid CLI flags, configuration error, or git execution error.

## Configuration

Copy [.diffguard.example.json](.diffguard.example.json) to `.diffguard.json` (or generate one with `npx @chanminko/diffguard init`). Binary files and diffs exceeding `maxFileSizeBytes` are automatically skipped with an explicit reason in the report.

```json
{
  "strict": false,
  "format": "terminal",
  "ignore": [
    "**/package-lock.json",
    "**/pnpm-lock.yaml",
    "**/yarn.lock",
    "dist/**",
    "coverage/**",
    "**/*.min.js",
    "**/*.snap"
  ],
  "maxFileSizeBytes": 200000,
  "customRules": [
    "All external HTTP handlers must validate authentication and input schemas before accessing the database."
  ],
  "rules": {
    "secrets": true,
    "security": true,
    "dangerousLogic": true,
    "hardcodedSecrets": true,
    "destructiveMigrationsSql": true,
    "unsafeExecutionAuth": true,
    "ignoreTestFixtures": false
  }
}
```

### Environment Variables (Optional AI Review)

LLM API requests enforce a 30-second timeout (`AbortSignal.timeout`) so stalled providers never hang local commits or CI jobs.

| Variable | Description | Default |
| --- | --- | --- |
| `DIFFGUARD_API_KEY` | API key for the LLM provider. If unset, AI semantic review is skipped gracefully. | — |
| `DIFFGUARD_PROVIDER` | Provider adapter: `openai` (or `openai-compatible`), `anthropic`, or `gemini`. | `openai` |
| `DIFFGUARD_MODEL` | Model name to use for review. | `gpt-4o-mini` / `claude-3-5-sonnet-latest` / `gemini-2.5-flash` |
| `DIFFGUARD_BASE_URL` | Optional custom API base URL (e.g., OpenAI-compatible proxy or local endpoint). | Provider default |

## GitHub Actions CI

Run `npx @chanminko/diffguard init` to scaffold a fork-safe `.github/workflows/diffguard.yml` that checks out full git history (`fetch-depth: 0`), emits inline PR annotations via `--format github`, and automatically falls back to `--no-llm` on fork PRs where `DIFFGUARD_API_KEY` is unavailable. Add `DIFFGUARD_API_KEY` (and optionally `DIFFGUARD_PROVIDER` / `DIFFGUARD_MODEL`) in repository secrets or variables to enable the optional AI review stage in CI.

## JSON Output (`--format json`)

```json
{
  "mode": "base",
  "baseRef": "origin/main",
  "configPath": "/repo/.diffguard.json",
  "filesScanned": 2,
  "filesIgnored": 1,
  "addedLinesScanned": 14,
  "findings": [
    {
      "ruleId": "hardcoded-secrets",
      "severity": "high",
      "category": "secret",
      "file": "src/orders.ts",
      "line": 11,
      "title": "Hardcoded Stripe live key detected",
      "reason": "Live Stripe secret or restricted keys allow unauthorized charges, refunds, or customer data access.",
      "suggestion": "Roll the Stripe key immediately and read it from a secure environment variable.",
      "source": "deterministic"
    },
    {
      "severity": "medium",
      "category": "dangerous-logic",
      "file": "src/orders.ts",
      "line": 12,
      "title": "Missing idempotency key on payment charge",
      "reason": "Retrying chargeWithoutIdempotency can double-charge the customer on transient network errors.",
      "suggestion": "Pass a deterministic idempotency key derived from orderId to the payment provider.",
      "source": "llm"
    }
  ],
  "counts": {
    "high": 1,
    "medium": 1,
    "low": 0,
    "total": 2
  },
  "strict": false,
  "passed": false,
  "exitCode": 1,
  "llmReview": {
    "status": "completed",
    "provider": "openai",
    "model": "gpt-4o-mini"
  }
}
```
