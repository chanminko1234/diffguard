# Contributing to diffguard

Thank you for your interest in contributing to `diffguard`!

## Local Development Setup

Requires **Node.js 20+**.

```bash
npm install
npm run typecheck
npm test
npm run build
```

You can also run the CLI locally against your repository during development:

```bash
npm run dev -- --staged
npm run dev -- --base origin/main --format terminal
```

## Deterministic Rules (`src/rules/`)

Deterministic rules run on parsed git diff hunks (`ParsedDiffFile[]`) before any optional LLM semantic review. They are fast, offline, and produce normalized `Finding` objects with `source: "deterministic"`.

### How to Add a New Rule

1. **Create the rule module** in `src/rules/<ruleName>.ts` implementing the `Rule` interface from `src/rules/types.ts`:
   - `id`: kebab-case identifier (e.g., `unsafe-cookie-flags`)
   - `description`: concise explanation of what the rule catches
   - `isEnabled(config)`: checks the corresponding rule/category toggle in `DiffguardConfig`
   - `run({ files, repoRoot, config })`: inspects parsed diff hunks (`file.hunks` / `hunk.addedLines`) and returns `Finding[]` with `source: "deterministic"`
2. **Register the rule** in `BUILTIN_RULES` inside `src/rules/index.ts`.
3. **Add a config toggle** in `RulesConfigSchema` inside `src/config/loadConfig.ts` (defaulting to `true`) and document it in `.diffguard.example.json` and `README.md`.
4. **Write unit tests** in `tests/rules.test.ts` (or a dedicated `tests/<ruleName>.test.ts`) covering:
   - True positives (malicious/risky diffs that should produce findings with expected severity, category, and line numbers)
   - Clean diffs / false-positive guards (safe patterns, comments, or ignored files that should produce zero findings)
   - Config toggle behavior (disabling the rule via config)

## AI Semantic Review Providers (`src/llm/`)

Optional AI semantic review uses the provider-agnostic `LlmReviewer` interface in `src/llm/types.ts`. To add a new provider adapter:

1. Add the provider name to `LlmProviderSchema` in `src/llm/types.ts`.
2. Implement `LlmReviewer` in `src/llm/providers.ts` using `buildReviewPrompts()` and `parseLlmJsonResponse()` so all responses are strictly validated with `zod`.
3. Register the provider in `DEFAULT_MODELS`, `createLlmReviewer()`, and `resolveLlmConfigFromEnv()`.
4. Add unit tests with mocked `fetch` responses in `tests/llm.test.ts`.

## Pull Request Guidelines

- Keep pull requests focused and commits clean and descriptive.
- Ensure `npm run typecheck`, `npm test`, and `npm run build` all pass before opening or updating a PR.
- **Never commit real secrets or credentials** in tests or fixtures — always use synthetic/fake placeholder strings that match pattern shapes without exposing real keys.
- Update documentation (`README.md` or `.diffguard.example.json`) when changing CLI flags, config options, or rule behavior.
