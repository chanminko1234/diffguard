import type { DiffguardConfig } from "../config/loadConfig.js";
import type { ParsedDiffFile } from "../git/diff.js";
import type { Finding } from "../types/findings.js";

export interface RuleContext {
  files: readonly ParsedDiffFile[];
  repoRoot: string;
  config: DiffguardConfig;
}

export interface Rule {
  readonly id: string;
  readonly description: string;
  isEnabled?(config: DiffguardConfig): boolean;
  run(context: RuleContext): Finding[];
}
