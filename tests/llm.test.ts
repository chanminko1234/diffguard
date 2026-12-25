import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli.js";
import { getDefaultConfig } from "../src/config/loadConfig.js";
import { parseUnifiedDiff } from "../src/git/diff.js";
import {
  AnthropicReviewer,
  buildReviewPrompts,
  createLlmReviewer,
  deduplicateFindings,
  GeminiReviewer,
  LlmReviewError,
  loadProjectContext,
  OpenAiCompatibleReviewer,
  parseLlmJsonResponse,
  resolveLlmConfigFromEnv,
  type FetchLike,
  type LlmReviewer,
} from "../src/llm/index.js";
import type { AuditResult, Finding } from "../src/types/findings.js";

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "diffguard-llm-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const fakeStripeKey = ["sk", "live", "51Nx9AbCdEfGhIjKlMnOpQrStUv"].join("_");

const sampleRawDiff = [
  "diff --git a/src/orders.ts b/src/orders.ts",
  "--- a/src/orders.ts",
  "+++ b/src/orders.ts",
  "@@ -10,3 +10,5 @@ export async function chargeOrder(orderId: string) {",
  "   const order = await db.orders.find(orderId);",
  `+  const stripeKey = '${fakeStripeKey}';`,
  "+  await chargeWithoutIdempotency(order.total);",
  "   return order;",
].join("\n");

const sampleParsedFiles = parseUnifiedDiff(sampleRawDiff);

const validLlmJson = JSON.stringify({
  findings: [
    {
      severity: "medium",
      category: "dangerous-logic",
      file: "src/orders.ts",
      line: 12,
      title: "Missing idempotency key on payment charge",
      reason:
        "Retrying chargeWithoutIdempotency can double-charge the customer on transient network errors.",
      suggestion:
        "Pass a deterministic idempotency key derived from orderId to the payment provider.",
    },
  ],
});

function mockJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("resolveLlmConfigFromEnv", () => {
  it("skips gracefully with a clear notice when DIFFGUARD_API_KEY is not set", () => {
    const res = resolveLlmConfigFromEnv({});
    expect(res.config).toBeNull();
    expect(res.skipReason).toContain("DIFFGUARD_API_KEY");
  });

  it("resolves OpenAI, Anthropic, and Gemini configs from env vars", () => {
    const openai = resolveLlmConfigFromEnv({
      DIFFGUARD_API_KEY: "test-key",
    });
    expect(openai.config).toEqual({
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "test-key",
    });

    const anthropic = resolveLlmConfigFromEnv({
      DIFFGUARD_PROVIDER: "anthropic",
      DIFFGUARD_MODEL: "claude-3-7-sonnet-latest",
      DIFFGUARD_API_KEY: "ant-key",
    });
    expect(anthropic.config).toEqual({
      provider: "anthropic",
      model: "claude-3-7-sonnet-latest",
      apiKey: "ant-key",
    });

    const gemini = resolveLlmConfigFromEnv({
      DIFFGUARD_PROVIDER: "gemini",
      DIFFGUARD_API_KEY: "gem-key",
      DIFFGUARD_BASE_URL: "https://example.proxy/v1beta",
    });
    expect(gemini.config).toEqual({
      provider: "gemini",
      model: "gemini-2.5-flash",
      apiKey: "gem-key",
      baseUrl: "https://example.proxy/v1beta",
    });
  });

  it("throws LlmReviewError on unsupported provider", () => {
    expect(() =>
      resolveLlmConfigFromEnv({
        DIFFGUARD_PROVIDER: "unknown-llm",
        DIFFGUARD_API_KEY: "key",
      }),
    ).toThrow(LlmReviewError);
  });
});

describe("parseLlmJsonResponse", () => {
  it("validates strict JSON and attaches source='llm'", () => {
    const findings = parseLlmJsonResponse(validLlmJson);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.source).toBe("llm");
    expect(findings[0]?.severity).toBe("medium");
    expect(findings[0]?.line).toBe(12);
  });

  it("accepts JSON wrapped in markdown code fences", () => {
    const fenced = "```json\n" + validLlmJson + "\n```";
    const findings = parseLlmJsonResponse(fenced);
    expect(findings).toHaveLength(1);
  });

  it("rejects invalid JSON or schema violations", () => {
    expect(() => parseLlmJsonResponse("not json")).toThrow(LlmReviewError);
    expect(() =>
      parseLlmJsonResponse(
        JSON.stringify({
          findings: [
            {
              severity: "critical", // invalid enum
              category: "security",
              file: "a.ts",
              line: 1,
              title: "x",
              reason: "y",
              suggestion: "z",
            },
          ],
        }),
      ),
    ).toThrow(LlmReviewError);
  });
});

describe("project context and prompt construction", () => {
  it("auto-detects CLAUDE.md, AGENTS.md, and config.customRules", async () => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, "CLAUDE.md"),
      "Always enforce tenantId scoping on every DB query.",
    );
    await writeFile(
      path.join(dir, "AGENTS.md"),
      "Never bypass payment idempotency checks.",
    );

    const config = {
      ...getDefaultConfig(),
      customRules: ["All webhooks must verify HMAC signatures."],
    };

    const context = await loadProjectContext(dir, config);
    expect(context.map((c) => c.source)).toEqual([
      ".diffguard.json (customRules)",
      "CLAUDE.md",
      "AGENTS.md",
    ]);

    const prompts = buildReviewPrompts({
      files: sampleParsedFiles,
      repoRoot: dir,
      config,
      projectContext: context,
    });

    expect(prompts.userPrompt).toContain("tenantId scoping");
    expect(prompts.userPrompt).toContain("payment idempotency");
    expect(prompts.userPrompt).toContain("verify HMAC signatures");
    expect(prompts.userPrompt).toContain("FILE: src/orders.ts (modified)");
    expect(prompts.userPrompt).toContain("+12:   await chargeWithoutIdempotency");
  });
});

describe("provider adapters with mocked fetch", () => {
  it("OpenAiCompatibleReviewer sends chat completion request and parses findings", async () => {
    const mockFetch = vi.fn<FetchLike>().mockResolvedValue(
      mockJsonResponse({
        choices: [{ message: { content: validLlmJson } }],
      }),
    );

    const reviewer = createLlmReviewer(
      {
        provider: "openai",
        model: "gpt-4o-mini",
        apiKey: "sk-test",
        baseUrl: "https://api.example.com/v1",
      },
      mockFetch,
    );
    expect(reviewer).toBeInstanceOf(OpenAiCompatibleReviewer);

    const findings = await reviewer.review({
      files: sampleParsedFiles,
      repoRoot: "/repo",
      config: getDefaultConfig(),
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.example.com/v1/chat/completions");
    expect((init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer sk-test",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.source).toBe("llm");
  });

  it("AnthropicReviewer sends messages API request and parses findings", async () => {
    const mockFetch = vi.fn<FetchLike>().mockResolvedValue(
      mockJsonResponse({
        content: [{ type: "text", text: validLlmJson }],
      }),
    );

    const reviewer = createLlmReviewer(
      {
        provider: "anthropic",
        model: "claude-3-5-sonnet-latest",
        apiKey: "ant-test",
      },
      mockFetch,
    );
    expect(reviewer).toBeInstanceOf(AnthropicReviewer);

    const findings = await reviewer.review({
      files: sampleParsedFiles,
      repoRoot: "/repo",
      config: getDefaultConfig(),
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect((init?.headers as Record<string, string>)["x-api-key"]).toBe(
      "ant-test",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.source).toBe("llm");
  });

  it("GeminiReviewer sends generateContent request and parses findings", async () => {
    const mockFetch = vi.fn<FetchLike>().mockResolvedValue(
      mockJsonResponse({
        candidates: [
          {
            content: {
              parts: [{ text: validLlmJson }],
            },
          },
        ],
      }),
    );

    const reviewer = createLlmReviewer(
      {
        provider: "gemini",
        model: "gemini-2.5-flash",
        apiKey: "gem-test",
      },
      mockFetch,
    );
    expect(reviewer).toBeInstanceOf(GeminiReviewer);

    const findings = await reviewer.review({
      files: sampleParsedFiles,
      repoRoot: "/repo",
      config: getDefaultConfig(),
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect((init?.headers as Record<string, string>)["x-goog-api-key"]).toBe(
      "gem-test",
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.source).toBe("llm");
  });

  it("throws LlmReviewError on non-2xx API responses", async () => {
    const mockFetch = vi
      .fn<FetchLike>()
      .mockResolvedValue(new Response("Unauthorized", { status: 401 }));

    const reviewer = new OpenAiCompatibleReviewer(
      { provider: "openai", model: "gpt-4o-mini", apiKey: "bad" },
      mockFetch,
    );

    await expect(
      reviewer.review({
        files: sampleParsedFiles,
        repoRoot: "/repo",
        config: getDefaultConfig(),
      }),
    ).rejects.toThrow(LlmReviewError);
  });

  it("passes AbortSignal timeout and combines caller AbortSignal in fetch calls", async () => {
    const controller = new AbortController();
    const mockFetch = vi.fn<FetchLike>().mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        if (signal?.aborted) {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
          return;
        }
        signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const reviewer = new OpenAiCompatibleReviewer(
      { provider: "openai", model: "gpt-4o-mini", apiKey: "sk-test" },
      mockFetch,
    );

    const reviewPromise = reviewer.review({
      files: sampleParsedFiles,
      repoRoot: "/repo",
      config: getDefaultConfig(),
      signal: controller.signal,
      timeoutMs: 5_000,
    });

    controller.abort();

    await expect(reviewPromise).rejects.toThrow(/aborted/i);
  });
});

describe("deduplicateFindings", () => {
  it("drops overlapping LLM findings while keeping deterministic and unique LLM findings", () => {
    const deterministic: Finding[] = [
      {
        severity: "high",
        category: "secret",
        file: "src/orders.ts",
        line: 11,
        title: "Hardcoded Stripe live key detected",
        reason: "Live key committed.",
        suggestion: "Move to env.",
        source: "deterministic",
      },
    ];

    const llm: Finding[] = [
      {
        severity: "high",
        category: "secret",
        file: "./src/orders.ts",
        line: 11,
        title: "Stripe secret key hardcoded in source",
        reason: "Exposed key.",
        suggestion: "Rotate key.",
        source: "llm",
      },
      {
        severity: "medium",
        category: "dangerous-logic",
        file: "src/orders.ts",
        line: 12,
        title: "Missing idempotency key on payment charge",
        reason: "Retries may double-charge.",
        suggestion: "Add idempotency key.",
        source: "llm",
      },
    ];

    const merged = deduplicateFindings(deterministic, llm);
    expect(merged).toHaveLength(2);
    expect(merged[0]?.source).toBe("deterministic");
    expect(merged[1]?.source).toBe("llm");
    expect(merged[1]?.title).toContain("idempotency");
  });
});

describe("CLI integration with LLM review stage", () => {
  it("gracefully skips LLM review with clear notice when DIFFGUARD_API_KEY is missing", async () => {
    const dir = await createTempDir();
    const out: string[] = [];

    const code = await runCli(["node", "diffguard"], {
      cwd: dir,
      env: {},
      stdout: (m) => out.push(m),
      stderr: () => undefined,
      getDiff: vi.fn().mockResolvedValue([]),
      color: false,
    });

    expect(code).toBe(0);
    expect(out.join("\n")).toContain(
      "Note: AI semantic review skipped: DIFFGUARD_API_KEY is not set.",
    );
  });

  it("merges and deduplicates deterministic and mocked LLM findings in CLI output", async () => {
    const dir = await createTempDir();
    await writeFile(
      path.join(dir, "CLAUDE.md"),
      "Require idempotency keys for all payment charges.",
    );

    const mockReviewer: LlmReviewer = {
      provider: "openai",
      model: "gpt-4o-mini",
      review: vi.fn().mockResolvedValue([
        // Overlapping with deterministic Stripe key finding on line 11
        {
          severity: "high",
          category: "secret",
          file: "src/orders.ts",
          line: 11,
          title: "Hardcoded Stripe key",
          reason: "Secret committed.",
          suggestion: "Use env var.",
          source: "llm",
        },
        // Unique semantic finding on line 12
        {
          severity: "medium",
          category: "dangerous-logic",
          file: "src/orders.ts",
          line: 12,
          title: "Missing idempotency key on payment charge",
          reason: "Retries could double-charge customer.",
          suggestion: "Pass orderId as idempotency key.",
          source: "llm",
        },
      ]),
    };

    const out: string[] = [];
    const code = await runCli(["node", "diffguard", "--format", "json"], {
      cwd: dir,
      stdout: (m) => out.push(m),
      stderr: () => undefined,
      getDiff: vi.fn().mockResolvedValue(sampleParsedFiles),
      llmReviewer: mockReviewer,
    });

    expect(code).toBe(1);
    expect(mockReviewer.review).toHaveBeenCalledTimes(1);
    const reviewCallArg = vi.mocked(mockReviewer.review).mock.calls[0]?.[0];
    expect(
      reviewCallArg?.projectContext?.some((c) => c.source === "CLAUDE.md"),
    ).toBe(true);

    const report = JSON.parse(out.join("\n")) as AuditResult;
    expect(report.llmReview).toEqual({
      status: "completed",
      provider: "openai",
      model: "gpt-4o-mini",
    });
    expect(report.findings).toHaveLength(2);
    expect(report.findings[0]?.source).toBe("deterministic");
    expect(report.findings[1]?.source).toBe("llm");
  });

  it("skips LLM review when --no-llm is passed even if DIFFGUARD_API_KEY is set", async () => {
    const dir = await createTempDir();
    const mockReviewer: LlmReviewer = {
      provider: "openai",
      model: "gpt-4o-mini",
      review: vi.fn().mockResolvedValue([]),
    };
    const out: string[] = [];

    const code = await runCli(
      ["node", "diffguard", "--no-llm", "--format", "json"],
      {
        cwd: dir,
        env: { DIFFGUARD_API_KEY: "sk-should-not-be-used" },
        stdout: (m) => out.push(m),
        stderr: () => undefined,
        getDiff: vi.fn().mockResolvedValue([]),
        llmReviewer: mockReviewer,
      },
    );

    expect(code).toBe(0);
    expect(mockReviewer.review).not.toHaveBeenCalled();
    const report = JSON.parse(out.join("\n")) as AuditResult;
    expect(report.llmReview).toEqual({
      status: "skipped",
      notice: "AI semantic review skipped: disabled via --no-llm.",
    });
  });
});
