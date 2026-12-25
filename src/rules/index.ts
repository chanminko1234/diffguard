import type { Finding } from "../types/findings.js";
import { destructiveMigrationsSqlRule } from "./destructiveMigrationsSql.js";
import { hardcodedSecretsRule } from "./hardcodedSecrets.js";
import { applyInlineSuppressions } from "./suppress.js";
import type { Rule, RuleContext } from "./types.js";
import { unsafeExecutionAuthRule } from "./unsafeExecutionAuth.js";

export type { Rule, RuleContext } from "./types.js";
export { destructiveMigrationsSqlRule } from "./destructiveMigrationsSql.js";
export {
  calculateShannonEntropy,
  hardcodedSecretsRule,
} from "./hardcodedSecrets.js";
export {
  applyInlineSuppressions,
  collectSuppressions,
  isFindingSuppressed,
  parseIgnoreNextLineDirective,
  type SuppressionMap,
  type SuppressionResult,
} from "./suppress.js";
export { unsafeExecutionAuthRule } from "./unsafeExecutionAuth.js";

export const BUILTIN_RULES: readonly Rule[] = [
  hardcodedSecretsRule,
  destructiveMigrationsSqlRule,
  unsafeExecutionAuthRule,
];

export function runDeterministicRules(
  context: RuleContext,
  rules: readonly Rule[] = BUILTIN_RULES,
): Finding[] {
  const findings: Finding[] = [];

  for (const rule of rules) {
    if (rule.isEnabled !== undefined && !rule.isEnabled(context.config)) {
      continue;
    }
    findings.push(...rule.run(context));
  }

  return applyInlineSuppressions(findings, context.files).findings;
}
