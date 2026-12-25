# Changelog

All notable changes to `diffguard` will be documented in this file.

## [0.2.0] - 2026-12-26

### Added
- **`diffguard init` subcommand**: Auto-detects Node/TS (`package.json`), Laravel/PHP (`composer.json`), Python (`pyproject.toml`/`requirements.txt`), and Go (`go.mod`) repositories and scaffolds `.diffguard.json` and a fork-safe `.github/workflows/diffguard.yml` (skipping existing files unless `--force` is passed).
- **Rule-scoped, multi-language inline suppression**: Added `diffguard-ignore-next-line [ruleId]` support for `//`, `#`, and `--` comments, plus `ruleId` metadata on deterministic findings.
- **GitHub Actions inline annotations (`--format github`)**: Emits escaped `::error`, `::warning`, and `::notice` workflow commands directly on PR diffs.
- **`--no-llm` CLI flag**: Allows skipping AI semantic review for fast offline/pre-commit checks even when `DIFFGUARD_API_KEY` is configured.
- **LLM request timeout**: Enforces a 30-second `AbortSignal.timeout` (combined with caller `AbortSignal` via `AbortSignal.any`) across OpenAI-compatible, Anthropic, and Gemini adapters.
- **`maxFileSizeBytes` enforcement**: Skips binary and oversized diffs exceeding `maxFileSizeBytes` before scanning and reports clear skip reasons in output.

## [0.1.1] - 2026-12-14

### Changed
- Scoped npm package name to `@chanminko/diffguard` with public publish config.
- Fixed `bin.diffguard` path (`dist/cli.js`) so npm preserves the CLI executable metadata cleanly on publish.
- Synced CLI `--version` output directly with `package.json`.
- Updated `README.md` badges, `npx @chanminko/diffguard` examples, and `CONTRIBUTING.md`.

## [0.1.0] - 2026-12-14

### Highlights

**`diffguard` v0.1.0** is a pre-commit and pull request security & logic guard CLI built for AI-assisted coding workflows. Instead of scanning entire repositories, it audits only your staged changes (`--staged`) or branch diffs (`--base <ref>`) using a fast, deterministic-first pipeline with optional repo-aware AI semantic review.

---

### Key Features

#### 1. Safe & Targeted Git Diff Auditing
- Parses unified diffs (`git diff --staged` or `git diff <base>...HEAD`) safely via `execFile` with git ref validation.
- Inspects per-file hunks and added lines while respecting ignore patterns configured in `.diffguard.json`, `.diffguard.yml`, or `.diffguard.yaml`.

#### 2. Deterministic Rule Engine (Zero Token Cost)
Runs fast static checks before making any external LLM API calls:
- **`hardcoded-secrets`**: Flags private keys, provider API keys/tokens (AWS, GitHub, Stripe, OpenAI/Anthropic, Slack, Google), Bearer tokens, database URLs with embedded credentials, and high-entropy secret assignments (with optional test fixture exclusions).
- **`destructive-migrations-sql`**: Catches `DROP TABLE`/`SCHEMA`/`DATABASE`, `DROP COLUMN`, `TRUNCATE`, ORM schema drops, and bulk `DELETE`/`UPDATE` queries missing a `WHERE` clause.
- **`unsafe-execution-auth`**: Detects `eval()`, `new Function()`, string-interpolated `exec()`/`execSync()`, disabled TLS verification (`rejectUnauthorized: false` / `NODE_TLS_REJECT_UNAUTHORIZED=0`), and auth or webhook signature check bypasses.

#### 3. Optional Repo-Aware AI Semantic Review
- Provider-agnostic adapters for **OpenAI-compatible**, **Anthropic**, and **Gemini** APIs (`DIFFGUARD_PROVIDER`, `DIFFGUARD_MODEL`, `DIFFGUARD_API_KEY`, optional `DIFFGUARD_BASE_URL`).
- Gracefully skips AI review when no API key is configured so local pre-commit hooks and fork PRs continue working cleanly.
- Automatically detects `CLAUDE.md`, `AGENTS.md`, and `customRules` from `.diffguard.json` to audit diffs against your project conventions.
- Deduplicates overlapping findings between deterministic rules and LLM output.

#### 4. CI-Ready Outputs & Exit Policies
- Supports human-readable colored `terminal` output and machine-readable `json` output (`--format <terminal|json>`).
- Configurable exit codes: exits `1` on `high`-severity findings by default, or on both `medium` and `high` findings with `--strict`.
- Includes a ready-to-use GitHub Actions PR workflow (`.github/workflows/diffguard.yml`).

---

### Quickstart

```bash
# Audit staged changes before committing
npx @chanminko/diffguard --staged

# Audit changes against main in strict mode
npx @chanminko/diffguard --base main --strict

# Output structured JSON for CI or scripts
npx @chanminko/diffguard --staged --format json
```
