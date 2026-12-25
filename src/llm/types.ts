import { z } from "zod";
import type { DiffguardConfig } from "../config/loadConfig.js";
import type { ParsedDiffFile } from "../git/diff.js";
import {
  FindingCategorySchema,
  SeveritySchema,
  type Finding,
} from "../types/findings.js";

export const LlmProviderSchema = z.enum(["openai", "anthropic", "gemini"]);
export type LlmProvider = z.infer<typeof LlmProviderSchema>;

/**
 * Strict schema enforced on individual findings returned by an LLM.
 * `source` is assigned deterministically as `"llm"` after validation.
 */
export const LlmRawFindingSchema = z
  .object({
    severity: SeveritySchema,
    category: FindingCategorySchema,
    file: z.string().min(1),
    line: z.number().int().positive().nullable(),
    title: z.string().min(1),
    reason: z.string().min(1),
    suggestion: z.string().min(1),
  })
  .strict();

export const LlmRawResponseSchema = z
  .object({
    findings: z.array(LlmRawFindingSchema),
  })
  .strict();

export type LlmRawResponse = z.infer<typeof LlmRawResponseSchema>;

export interface LlmConfig {
  provider: LlmProvider;
  model: string;
  apiKey: string;
  baseUrl?: string;
}

export interface ProjectContextSnippet {
  source: string;
  content: string;
}

export interface LlmReviewInput {
  files: readonly ParsedDiffFile[];
  repoRoot: string;
  config: DiffguardConfig;
  projectContext?: readonly ProjectContextSnippet[];
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface LlmReviewer {
  readonly provider: string;
  readonly model: string;
  review(input: LlmReviewInput): Promise<Finding[]>;
}

export class LlmReviewError extends Error {
  public override readonly name = "LlmReviewError";

  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}
