import type { Finding } from "../types/findings.js";
import { buildReviewPrompts, getReviewableDiffFiles } from "./context.js";
import {
  LlmProviderSchema,
  LlmRawResponseSchema,
  LlmReviewError,
  type LlmConfig,
  type LlmProvider,
  type LlmReviewer,
  type LlmReviewInput,
} from "./types.js";

export type FetchLike = typeof fetch;

export const DEFAULT_LLM_TIMEOUT_MS = 30_000;

export function buildRequestSignal(
  callerSignal?: AbortSignal,
  timeoutMs: number = DEFAULT_LLM_TIMEOUT_MS,
): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (callerSignal !== undefined) {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  providerLabel: string,
  callerSignal?: AbortSignal,
  timeoutMs: number = DEFAULT_LLM_TIMEOUT_MS,
): Promise<Response> {
  const signal = buildRequestSignal(callerSignal, timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new LlmReviewError(
        `${providerLabel} API request timed out after ${timeoutMs}ms.`,
        { cause: error },
      );
    }
    if (error instanceof Error && error.name === "AbortError") {
      throw new LlmReviewError(`${providerLabel} API request was aborted.`, {
        cause: error,
      });
    }
    throw new LlmReviewError(
      `${providerLabel} API network error: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export const DEFAULT_MODELS: Record<LlmProvider, string> = {
  openai: "gpt-4o-mini",
  anthropic: "claude-3-5-sonnet-latest",
  gemini: "gemini-2.5-flash",
};

const DEFAULT_BASE_URLS: Record<LlmProvider, string> = {
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
};

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed);
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  return trimmed;
}

export function parseLlmJsonResponse(rawText: string): Finding[] {
  const cleaned = stripCodeFences(rawText);
  let parsed: unknown;

  try {
    parsed = JSON.parse(cleaned);
  } catch (error) {
    throw new LlmReviewError(
      `LLM returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const validated = LlmRawResponseSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
      .join("; ");
    throw new LlmReviewError(
      `LLM response failed schema validation: ${issues}`,
    );
  }

  return validated.data.findings.map((item) => ({
    ...item,
    source: "llm" as const,
  }));
}

async function readErrorBody(response: Response): Promise<string> {
  try {
    const text = await response.text();
    return text.slice(0, 300);
  } catch {
    return "";
  }
}

export class OpenAiCompatibleReviewer implements LlmReviewer {
  public readonly provider = "openai";
  public readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  public constructor(config: LlmConfig, fetchImpl: FetchLike = fetch) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URLS.openai).replace(
      /\/+$/,
      "",
    );
    this.fetchImpl = fetchImpl;
  }

  public async review(input: LlmReviewInput): Promise<Finding[]> {
    if (getReviewableDiffFiles(input.files).length === 0) {
      return [];
    }

    const { systemPrompt, userPrompt } = buildReviewPrompts(input);
    const url = `${this.baseUrl}/chat/completions`;

    const response = await fetchWithTimeout(
      this.fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      },
      "OpenAI-compatible",
      input.signal,
      input.timeoutMs,
    );

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new LlmReviewError(
        `OpenAI-compatible API error (${response.status}): ${detail || response.statusText}`,
      );
    }

    const data = (await response.json()) as {
      output_text?: string;
      choices?: Array<{ message?: { content?: string | null } }>;
    };

    const content =
      data.choices?.[0]?.message?.content ?? data.output_text ?? null;
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new LlmReviewError(
        "OpenAI-compatible API returned an empty completion.",
      );
    }

    return parseLlmJsonResponse(content);
  }
}

export class AnthropicReviewer implements LlmReviewer {
  public readonly provider = "anthropic";
  public readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  public constructor(config: LlmConfig, fetchImpl: FetchLike = fetch) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URLS.anthropic).replace(
      /\/+$/,
      "",
    );
    this.fetchImpl = fetchImpl;
  }

  public async review(input: LlmReviewInput): Promise<Finding[]> {
    if (getReviewableDiffFiles(input.files).length === 0) {
      return [];
    }

    const { systemPrompt, userPrompt } = buildReviewPrompts(input);
    const url = `${this.baseUrl}/messages`;

    const response = await fetchWithTimeout(
      this.fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: 2048,
          temperature: 0,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
      },
      "Anthropic",
      input.signal,
      input.timeoutMs,
    );

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new LlmReviewError(
        `Anthropic API error (${response.status}): ${detail || response.statusText}`,
      );
    }

    const data = (await response.json()) as {
      content?: Array<{ type?: string; text?: string }>;
    };

    const text = (data.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text ?? "")
      .join("\n")
      .trim();

    if (text.length === 0) {
      throw new LlmReviewError("Anthropic API returned an empty response.");
    }

    return parseLlmJsonResponse(text);
  }
}

export class GeminiReviewer implements LlmReviewer {
  public readonly provider = "gemini";
  public readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  public constructor(config: LlmConfig, fetchImpl: FetchLike = fetch) {
    this.model = config.model;
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? DEFAULT_BASE_URLS.gemini).replace(
      /\/+$/,
      "",
    );
    this.fetchImpl = fetchImpl;
  }

  public async review(input: LlmReviewInput): Promise<Finding[]> {
    if (getReviewableDiffFiles(input.files).length === 0) {
      return [];
    }

    const { systemPrompt, userPrompt } = buildReviewPrompts(input);
    const url = `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`;

    const response = await fetchWithTimeout(
      this.fetchImpl,
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt }],
          },
          contents: [
            {
              role: "user",
              parts: [{ text: userPrompt }],
            },
          ],
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
          },
        }),
      },
      "Gemini",
      input.signal,
      input.timeoutMs,
    );

    if (!response.ok) {
      const detail = await readErrorBody(response);
      throw new LlmReviewError(
        `Gemini API error (${response.status}): ${detail || response.statusText}`,
      );
    }

    const data = (await response.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.text ?? "")
      .join("\n")
      .trim();

    if (text.length === 0) {
      throw new LlmReviewError("Gemini API returned an empty response.");
    }

    return parseLlmJsonResponse(text);
  }
}

export interface EnvLlmResolution {
  config: LlmConfig | null;
  skipReason?: string;
}

export function resolveLlmConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): EnvLlmResolution {
  const apiKey = env.DIFFGUARD_API_KEY?.trim();
  if (apiKey === undefined || apiKey.length === 0) {
    return {
      config: null,
      skipReason: "AI semantic review skipped: DIFFGUARD_API_KEY is not set.",
    };
  }

  const rawProvider = (env.DIFFGUARD_PROVIDER?.trim() || "openai").toLowerCase();
  const normalizedProvider =
    rawProvider === "openai-compatible" ? "openai" : rawProvider;

  const parsedProvider = LlmProviderSchema.safeParse(normalizedProvider);
  if (!parsedProvider.success) {
    throw new LlmReviewError(
      `Unsupported DIFFGUARD_PROVIDER "${rawProvider}". Expected "openai", "anthropic", or "gemini".`,
    );
  }

  const provider = parsedProvider.data;
  const model = env.DIFFGUARD_MODEL?.trim() || DEFAULT_MODELS[provider];
  const baseUrl = env.DIFFGUARD_BASE_URL?.trim();

  return {
    config: {
      provider,
      model,
      apiKey,
      ...(baseUrl !== undefined && baseUrl.length > 0 ? { baseUrl } : {}),
    },
  };
}

export function createLlmReviewer(
  config: LlmConfig,
  fetchImpl: FetchLike = fetch,
): LlmReviewer {
  switch (config.provider) {
    case "openai":
      return new OpenAiCompatibleReviewer(config, fetchImpl);
    case "anthropic":
      return new AnthropicReviewer(config, fetchImpl);
    case "gemini":
      return new GeminiReviewer(config, fetchImpl);
  }
}
