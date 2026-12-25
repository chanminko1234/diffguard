import path from "node:path";
import type { Finding } from "../types/findings.js";
import type { Rule, RuleContext } from "./types.js";

const IGNORED_DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst"]);

const PURE_COMMENT_REGEX = /^\s*(?:\/\/|\/\*|\*|#)/;

const EVAL_CALL_REGEX = /(?<![.\w$])eval\s*\(/;

const NEW_FUNCTION_REGEX = /\bnew\s+Function\s*\(/;

const EXEC_INTERPOLATION_REGEX =
  /\b(?:exec|execSync)\s*\(\s*`[^`]*\$\{|\b(?:exec|execSync)\s*\(\s*(?:["'][^"']*["']\s*\+|[A-Za-z_$][\w$.]*\s*\+\s*["'])/;

const DISABLED_TLS_REGEX =
  /\brejectUnauthorized\s*:\s*false\b|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0["']?\b/;

const AUTH_BYPASS_FLAG_REGEX =
  /\b(?:skipAuth|bypassAuth|disableAuth|allowUnauthenticated|skipSignatureVerification|disableSignatureVerification|ignoreSignature)\s*[:=]\s*true\b/i;

const ALWAYS_TRUE_VERIFIER_REGEX =
  /\b(?:verify|validate|check)(?:Auth|Token|Jwt|Signature|Webhook|Hmac|Permission|Access)\w*\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*true\b/i;

const BYPASS_RETURN_COMMENT_REGEX =
  /\b(?:return\s+true|next\(\))\s*;?\s*\/\/.*\b(?:bypass|skip|disable|temp|temporary|hack)\b/i;

const DELETED_AUTH_CHECK_REGEX =
  /\b(?:verifySignature|validateSignature|verifyWebhook|verifyToken|verifyJwt|isValidSignature|checkAuth|requireAuth|timingSafeEqual)\b/i;

const ADDED_ALWAYS_ALLOW_REGEX = /^\s*(?:return\s+true\s*;?|return\s+next\(\)\s*;?|next\(\)\s*;?)\s*$/;

function isIgnoredDocFile(filePath: string): boolean {
  const ext = path.posix.extname(filePath).toLowerCase();
  return IGNORED_DOC_EXTENSIONS.has(ext);
}

export const unsafeExecutionAuthRule: Rule = {
  id: "unsafe-execution-auth",
  description:
    "Flags eval, new Function, shell exec with string interpolation, disabled TLS verification, and obvious auth/webhook signature bypasses.",

  isEnabled(config) {
    return config.rules.security && config.rules.unsafeExecutionAuth;
  },

  run(context: RuleContext): Finding[] {
    const findings: Finding[] = [];

    for (const file of context.files) {
      if (
        file.isBinary ||
        file.status === "deleted" ||
        isIgnoredDocFile(file.path)
      ) {
        continue;
      }

      for (const hunk of file.hunks) {
        const reportedLines = new Set<number>();

        for (const added of hunk.addedLines) {
          const line = added.content;
          if (PURE_COMMENT_REGEX.test(line)) {
            continue;
          }

          if (EVAL_CALL_REGEX.test(line)) {
            findings.push({
              ruleId: unsafeExecutionAuthRule.id,
              severity: "high",
              category: "injection",
              file: added.file,
              line: added.lineNumber,
              title: "Unsafe dynamic code execution via eval()",
              reason:
                "Calling eval() executes arbitrary JavaScript and creates severe code injection vulnerabilities if any input is untrusted.",
              suggestion:
                "Replace eval() with safe data parsing (e.g. JSON.parse) or an explicit dispatch map.",
              source: "deterministic",
            });
            reportedLines.add(added.lineNumber);
            continue;
          }

          if (NEW_FUNCTION_REGEX.test(line)) {
            findings.push({
              ruleId: unsafeExecutionAuthRule.id,
              severity: "high",
              category: "injection",
              file: added.file,
              line: added.lineNumber,
              title: "Unsafe dynamic code execution via new Function()",
              reason:
                "Constructing functions from strings behaves like eval() and can enable arbitrary code execution.",
              suggestion:
                "Avoid dynamic function generation and implement the logic with typed static functions.",
              source: "deterministic",
            });
            reportedLines.add(added.lineNumber);
            continue;
          }

          if (EXEC_INTERPOLATION_REGEX.test(line)) {
            findings.push({
              ruleId: unsafeExecutionAuthRule.id,
              severity: "high",
              category: "injection",
              file: added.file,
              line: added.lineNumber,
              title: "Potential command injection in child_process exec/execSync",
              reason:
                "Interpolating or concatenating values into a shell command string allows shell metacharacters to execute arbitrary commands.",
              suggestion:
                "Use execFile/execFileSync or spawn with an explicit argument array instead of invoking a shell.",
              source: "deterministic",
            });
            reportedLines.add(added.lineNumber);
            continue;
          }

          if (DISABLED_TLS_REGEX.test(line)) {
            findings.push({
              ruleId: unsafeExecutionAuthRule.id,
              severity: "high",
              category: "security",
              file: added.file,
              line: added.lineNumber,
              title: "TLS certificate verification disabled",
              reason:
                "Disabling TLS verification exposes HTTPS connections to man-in-the-middle attacks.",
              suggestion:
                "Keep TLS verification enabled and configure a trusted CA bundle if using internal certificates.",
              source: "deterministic",
            });
            reportedLines.add(added.lineNumber);
            continue;
          }

          if (
            AUTH_BYPASS_FLAG_REGEX.test(line) ||
            ALWAYS_TRUE_VERIFIER_REGEX.test(line) ||
            BYPASS_RETURN_COMMENT_REGEX.test(line)
          ) {
            findings.push({
              ruleId: unsafeExecutionAuthRule.id,
              severity: "high",
              category: "auth",
              file: added.file,
              line: added.lineNumber,
              title: "Potential authentication or webhook signature bypass",
              reason:
                "Disabling or short-circuiting authentication or signature verification allows unauthenticated requests to succeed.",
              suggestion:
                "Enforce full authentication and cryptographic signature verification on all protected paths.",
              source: "deterministic",
            });
            reportedLines.add(added.lineNumber);
          }
        }

        // Hunk-level check: deleted auth/signature verification replaced by unconditional allow
        const deletedAuthVerification = hunk.lines.some(
          (line) =>
            line.type === "delete" && DELETED_AUTH_CHECK_REGEX.test(line.content),
        );

        if (deletedAuthVerification) {
          const hasReplacementAuthCheck = hunk.addedLines.some((added) =>
            DELETED_AUTH_CHECK_REGEX.test(added.content),
          );

          if (!hasReplacementAuthCheck) {
            const allowLine = hunk.addedLines.find(
              (added) =>
                !reportedLines.has(added.lineNumber) &&
                ADDED_ALWAYS_ALLOW_REGEX.test(added.content),
            );

            if (allowLine !== undefined) {
              findings.push({
                ruleId: unsafeExecutionAuthRule.id,
                severity: "high",
                category: "auth",
                file: allowLine.file,
                line: allowLine.lineNumber,
                title:
                  "Auth or webhook signature verification replaced with unconditional allow",
                reason:
                  "This hunk removes an authentication or signature check and unconditionally returns true/next(), bypassing access controls.",
                suggestion:
                  "Restore proper authentication or HMAC/signature verification before merging.",
                source: "deterministic",
              });
            }
          }
        }
      }
    }

    return findings;
  },
};
