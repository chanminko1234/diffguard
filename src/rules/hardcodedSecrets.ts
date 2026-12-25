import { shouldIgnoreFile } from "../config/loadConfig.js";
import type { Finding } from "../types/findings.js";
import type { Rule, RuleContext } from "./types.js";

interface SecretPattern {
  title: string;
  regex: RegExp;
  reason: string;
  suggestion: string;
}

const KNOWN_SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    title: "Private key material committed in diff",
    regex:
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    reason:
      "Private keys in source control can be extracted from git history and used to impersonate services or decrypt traffic.",
    suggestion:
      "Remove the private key from the commit, rotate it immediately, and load keys from a secrets manager or runtime environment.",
  },
  {
    title: "Hardcoded AWS access key detected",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
    reason:
      "AWS access key IDs committed to source code expose cloud accounts to unauthorized access.",
    suggestion:
      "Remove the key, rotate it in AWS IAM, and use IAM roles or environment variables instead.",
  },
  {
    title: "Hardcoded GitHub token detected",
    regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,})\b/,
    reason:
      "GitHub personal access or OAuth tokens grant repository and API access if leaked.",
    suggestion:
      "Revoke the token in GitHub settings and inject credentials via CI secrets or environment variables.",
  },
  {
    title: "Hardcoded Stripe live key detected",
    regex: /\b(?:sk|rk)_live_[0-9a-zA-Z]{16,}\b/,
    reason:
      "Live Stripe secret or restricted keys allow unauthorized charges, refunds, or customer data access.",
    suggestion:
      "Roll the Stripe key immediately and read it from a secure environment variable.",
  },
  {
    title: "Hardcoded AI provider API key detected",
    regex: /\bsk-(?:ant-api03-|proj-)?[A-Za-z0-9_-]{20,}\b/,
    reason:
      "Hardcoded AI provider API keys can be abused for unauthorized billing and data access.",
    suggestion:
      "Revoke the exposed key and load it from an environment variable or secret store.",
  },
  {
    title: "Hardcoded Slack token detected",
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
    reason:
      "Slack tokens committed to git can be used to read messages or impersonate bots.",
    suggestion:
      "Rotate the Slack token and supply it via runtime configuration.",
  },
  {
    title: "Hardcoded Google API key detected",
    regex: /\bAIza[0-9A-Za-z_-]{35}\b/,
    reason:
      "Exposed Google API keys can incur unauthorized quota usage or access restricted services.",
    suggestion:
      "Restrict or rotate the key in Google Cloud Console and move it out of source code.",
  },
];

const BEARER_TOKEN_REGEX = /\bBearer\s+([A-Za-z0-9._~+/=-]{20,})\b/;

const DB_URL_CREDENTIAL_REGEX =
  /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis(?:s)?|amqp(?:s)?):\/\/([^:\s/@"'`]+):([^@\s/"'`]+)@[^\s"'`]+/i;

const SECRET_ASSIGNMENT_REGEX =
  /\b([A-Za-z0-9_.-]*(?:secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|password|passwd|jwt[_-]?secret|signing[_-]?key|webhook[_-]?secret|encryption[_-]?key)[A-Za-z0-9_.-]*)\s*[:=]\s*["'`]([^"'`\r\n]{16,})["'`]/i;

const PLACEHOLDER_SUBSTRINGS = [
  "example",
  "changeme",
  "placeholder",
  "your_",
  "your-",
  "replace_me",
  "replace-me",
  "dummy",
  "fake",
  "sample",
  "insert_",
  "todo",
  "localhost",
] as const;

export function calculateShannonEntropy(value: string): number {
  if (value.length === 0) {
    return 0;
  }

  const freq = new Map<string, number>();
  for (const ch of value) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }

  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isLikelyPlaceholder(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }

  // Template / env interpolation references
  if (
    trimmed.includes("${") ||
    trimmed.startsWith("$") ||
    trimmed.startsWith("<") ||
    trimmed.endsWith(">") ||
    trimmed.startsWith("env.") ||
    trimmed.startsWith("process.env")
  ) {
    return true;
  }

  // Repeated single character like "xxxxxxxxxxxxxxxxxxxx" or "0000000000000000"
  if (/^(.)\1{7,}$/.test(trimmed)) {
    return true;
  }

  const lower = trimmed.toLowerCase();
  return PLACEHOLDER_SUBSTRINGS.some((token) => lower.includes(token));
}

export const hardcodedSecretsRule: Rule = {
  id: "hardcoded-secrets",
  description:
    "Detects likely API keys, bearer tokens, private keys, database URLs with credentials, and high-entropy secret assignments in added lines.",

  isEnabled(config) {
    return config.rules.secrets && config.rules.hardcodedSecrets;
  },

  run(context: RuleContext): Finding[] {
    const findings: Finding[] = [];
    const { files, config } = context;

    for (const file of files) {
      if (file.isBinary || file.status === "deleted") {
        continue;
      }

      if (
        config.rules.ignoreTestFixtures &&
        shouldIgnoreFile(file.path, config.rules.testFixturePatterns)
      ) {
        continue;
      }

      const reportedLines = new Set<number>();

      for (const hunk of file.hunks) {
        for (const added of hunk.addedLines) {
          if (reportedLines.has(added.lineNumber)) {
            continue;
          }

          const line = added.content;
          let matched = false;

          // 1. Known high-confidence secret formats
          for (const pattern of KNOWN_SECRET_PATTERNS) {
            if (pattern.regex.test(line)) {
              findings.push({
                ruleId: hardcodedSecretsRule.id,
                severity: "high",
                category: "secret",
                file: added.file,
                line: added.lineNumber,
                title: pattern.title,
                reason: pattern.reason,
                suggestion: pattern.suggestion,
                source: "deterministic",
              });
              reportedLines.add(added.lineNumber);
              matched = true;
              break;
            }
          }
          if (matched) {
            continue;
          }

          // 2. Database URLs with embedded credentials
          const dbMatch = DB_URL_CREDENTIAL_REGEX.exec(line);
          if (dbMatch !== null) {
            const password = dbMatch[2] ?? "";
            if (!isLikelyPlaceholder(password)) {
              findings.push({
                ruleId: hardcodedSecretsRule.id,
                severity: "high",
                category: "secret",
                file: added.file,
                line: added.lineNumber,
                title: "Database URL with embedded credentials",
                reason:
                  "Connection strings containing plaintext usernames and passwords expose database access if committed.",
                suggestion:
                  "Move the database URL to an environment variable (e.g. DATABASE_URL) and rotate the exposed password.",
                source: "deterministic",
              });
              reportedLines.add(added.lineNumber);
              continue;
            }
          }

          // 3. Hardcoded Bearer tokens
          const bearerMatch = BEARER_TOKEN_REGEX.exec(line);
          if (bearerMatch !== null) {
            const token = bearerMatch[1] ?? "";
            if (
              !isLikelyPlaceholder(token) &&
              calculateShannonEntropy(token) >= 3.2
            ) {
              findings.push({
                ruleId: hardcodedSecretsRule.id,
                severity: "high",
                category: "secret",
                file: added.file,
                line: added.lineNumber,
                title: "Hardcoded Bearer token detected",
                reason:
                  "Static Bearer tokens in code can grant unauthorized API access to anyone with repository read access.",
                suggestion:
                  "Revoke the token and read authorization headers dynamically from environment variables or a token provider.",
                source: "deterministic",
              });
              reportedLines.add(added.lineNumber);
              continue;
            }
          }

          // 4. High-entropy secret assignments
          const assignMatch = SECRET_ASSIGNMENT_REGEX.exec(line);
          if (assignMatch !== null) {
            const keyName = assignMatch[1] ?? "secret";
            const rawValue = assignMatch[2] ?? "";
            if (
              !isLikelyPlaceholder(rawValue) &&
              !/^https?:\/\//i.test(rawValue) &&
              calculateShannonEntropy(rawValue) >= 3.5
            ) {
              findings.push({
                ruleId: hardcodedSecretsRule.id,
                severity: "high",
                category: "secret",
                file: added.file,
                line: added.lineNumber,
                title: `Possible hardcoded secret assigned to "${keyName}"`,
                reason:
                  "A high-entropy string literal is assigned to a secret-like identifier, which strongly indicates a hardcoded credential.",
                suggestion:
                  "Replace the literal with an environment variable lookup and rotate the value if it is real.",
                source: "deterministic",
              });
              reportedLines.add(added.lineNumber);
            }
          }
        }
      }
    }

    return findings;
  },
};
