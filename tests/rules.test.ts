import { describe, expect, it } from "vitest";
import { getDefaultConfig, type DiffguardConfig } from "../src/config/loadConfig.js";
import { parseUnifiedDiff } from "../src/git/diff.js";
import {
  destructiveMigrationsSqlRule,
  hardcodedSecretsRule,
  runDeterministicRules,
  unsafeExecutionAuthRule,
} from "../src/rules/index.js";

function makeDiff(filePath: string, addedLines: string[], deletedLines: string[] = []): string {
  const body = [
    ...deletedLines.map((line) => `-${line}`),
    ...addedLines.map((line) => `+${line}`),
  ];

  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${deletedLines.length} +1,${addedLines.length} @@`,
    ...body,
  ].join("\n");
}

function makeConfig(overrides: Partial<DiffguardConfig["rules"]> = {}): DiffguardConfig {
  const base = getDefaultConfig();
  return {
    ...base,
    rules: {
      ...base.rules,
      ...overrides,
    },
  };
}

describe("hardcoded-secrets rule", () => {
  it("detects API keys, private keys, bearer tokens, DB URLs with creds, and high-entropy secrets", () => {
    const rawDiff = makeDiff("src/config.ts", [
      "const aws = 'AKIAIOSFODNN7EXAMPLE';",
      "const pem = '-----BEGIN RSA PRIVATE KEY-----';",
      "const header = 'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc123XYZ';",
      "const dbUrl = 'postgres://admin:S3cr3tP4ssw0rd!@prod-db.internal:5432/app';",
      "const webhookSecret = 'vK9mP2xQ8nR4tL7wZ1bC6yF3hJ5aD0eG';",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = hardcodedSecretsRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toHaveLength(5);
    expect(findings.every((f) => f.source === "deterministic")).toBe(true);
    expect(findings.every((f) => f.category === "secret")).toBe(true);
    expect(findings.every((f) => f.severity === "high")).toBe(true);
    expect(findings.map((f) => f.line)).toEqual([1, 2, 3, 4, 5]);
  });

  it("does not flag clean env lookups or obvious placeholders", () => {
    const rawDiff = makeDiff("src/config.ts", [
      "const apiKey = process.env.OPENAI_API_KEY ?? '';",
      "const dbUrl = 'postgres://user:${DB_PASSWORD}@localhost:5432/dev';",
      "const webhookSecret = 'your_webhook_secret_placeholder';",
      "const bearer = 'Bearer xxxxxxxxxxxxxxxxxxxxxxxx';",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = hardcodedSecretsRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toEqual([]);
  });

  it("respects ignoreTestFixtures configuration for test/example files", () => {
    const rawDiff = makeDiff("tests/fixtures/auth.test.ts", [
      "export const TEST_KEY = 'AKIAIOSFODNN7EXAMPLE';",
    ]);
    const files = parseUnifiedDiff(rawDiff);

    const defaultFindings = hardcodedSecretsRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig({ ignoreTestFixtures: false }),
    });
    expect(defaultFindings).toHaveLength(1);

    const ignoredFindings = hardcodedSecretsRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig({ ignoreTestFixtures: true }),
    });
    expect(ignoredFindings).toEqual([]);
  });
});

describe("destructive-migrations-sql rule", () => {
  it("flags DROP TABLE, DROP COLUMN, TRUNCATE, and bulk DELETE/UPDATE without WHERE", () => {
    const rawDiff = makeDiff("migrations/20261214_cleanup.sql", [
      "DROP TABLE legacy_users;",
      "ALTER TABLE accounts DROP COLUMN ssn;",
      "TRUNCATE TABLE audit_logs;",
      "DELETE FROM sessions;",
      "UPDATE users SET is_active = false;",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = destructiveMigrationsSqlRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toHaveLength(5);
    expect(findings.every((f) => f.source === "deterministic")).toBe(true);
    expect(findings.every((f) => f.severity === "high")).toBe(true);
  });

  it("flags destructive ORM schema drops in migration files", () => {
    const rawDiff = makeDiff("db/migrations/001_drop.ts", [
      "await knex.schema.dropTable('old_orders');",
      "table.dropColumn('legacy_token');",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = destructiveMigrationsSqlRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toHaveLength(2);
  });

  it("does not flag safe migrations with WHERE clauses or SQL comments", () => {
    const rawDiff = makeDiff("migrations/20261214_safe.sql", [
      "-- DROP TABLE old_table;",
      "CREATE TABLE invoices (id UUID PRIMARY KEY, amount INT NOT NULL);",
      "DELETE FROM sessions",
      "WHERE expires_at < NOW();",
      "UPDATE users",
      "SET last_notified_at = NOW()",
      "WHERE id = $1;",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = destructiveMigrationsSqlRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toEqual([]);
  });
});

describe("unsafe-execution-auth rule", () => {
  it("flags eval, new Function, exec interpolation, disabled TLS, and auth/webhook bypasses", () => {
    const rawDiff = makeDiff("src/server.ts", [
      "const result = eval(userFormula);",
      "const fn = new Function('a', userCode);",
      "exec(`git log ${branchName}`);",
      "const agent = new https.Agent({ rejectUnauthorized: false });",
      "const config = { skipSignatureVerification: true };",
      "const verifyWebhook = () => true;",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = unsafeExecutionAuthRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toHaveLength(6);
    expect(findings.every((f) => f.source === "deterministic")).toBe(true);
    expect(findings.every((f) => f.severity === "high")).toBe(true);
  });

  it("flags hunks that delete auth/signature verification and unconditionally allow", () => {
    const rawDiff = makeDiff(
      "src/webhook.ts",
      ["  return true;"],
      ["  if (!verifySignature(req.body, req.headers['x-sig'])) return false;"],
    );

    const files = parseUnifiedDiff(rawDiff);
    const findings = unsafeExecutionAuthRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toHaveLength(1);
    expect(findings[0]?.category).toBe("auth");
  });

  it("does not flag safe execFile, JSON.parse, or verified TLS/auth code", () => {
    const rawDiff = makeDiff("src/safe.ts", [
      "const data = JSON.parse(rawBody);",
      "await execFile('git', ['diff', '--staged']);",
      "const agent = new https.Agent({ rejectUnauthorized: true });",
      "if (!verifySignature(payload, sig)) { return res.status(401).end(); }",
    ]);

    const files = parseUnifiedDiff(rawDiff);
    const findings = unsafeExecutionAuthRule.run({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });

    expect(findings).toEqual([]);
  });
});

describe("runDeterministicRules", () => {
  it("runs all enabled rules and respects disabled rule flags", () => {
    const rawDiff = [
      makeDiff("src/a.ts", ["const key = 'AKIAIOSFODNN7EXAMPLE';"]),
      makeDiff("migrations/01.sql", ["DROP TABLE users;"]),
      makeDiff("src/b.ts", ["eval(input);"]),
    ].join("\n");

    const files = parseUnifiedDiff(rawDiff);

    const allFindings = runDeterministicRules({
      files,
      repoRoot: "/repo",
      config: makeConfig(),
    });
    expect(allFindings).toHaveLength(3);

    const disabledSecrets = runDeterministicRules({
      files,
      repoRoot: "/repo",
      config: makeConfig({ secrets: false }),
    });
    expect(disabledSecrets).toHaveLength(2);
    expect(disabledSecrets.some((f) => f.category === "secret")).toBe(false);
  });
});
