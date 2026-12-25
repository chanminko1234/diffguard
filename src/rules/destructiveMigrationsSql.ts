import path from "node:path";
import type { AddedLine } from "../git/diff.js";
import type { Finding } from "../types/findings.js";
import type { Rule, RuleContext } from "./types.js";

const IGNORED_DOC_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".txt",
  ".rst",
  ".json",
  ".yml",
  ".yaml",
  ".lock",
]);

const MIGRATION_OR_SQL_PATH_REGEX =
  /(?:^|\/)(?:migrations?|migrate|sql|db|database|prisma|drizzle|knex|typeorm|sequelize|alembic|schema)(?:\/|\.|$)/i;

const PURE_COMMENT_REGEX = /^\s*(?:--|\/\/|\/\*|\*|#)/;

const DROP_TABLE_OR_SCHEMA_REGEX =
  /\bDROP\s+(?:TABLE|SCHEMA|DATABASE)\b|\b(?:dropTable|dropTableIfExists|dropSchema|drop_table)\s*\(/i;

const DROP_COLUMN_REGEX =
  /\bDROP\s+COLUMN\b|\bALTER\s+TABLE\s+[\w."`[\]]+\s+DROP\s+(?!CONSTRAINT\b|INDEX\b|FOREIGN\b|PRIMARY\b|CHECK\b)[\w"`[\]]+|\b(?:dropColumn|dropColumns|removeColumn|drop_column)\s*\(/i;

const TRUNCATE_REGEX = /\bTRUNCATE\s+(?:TABLE\s+)?[\w."`[\]]+|\.truncate\s*\(/i;

const DELETE_FROM_REGEX = /\bDELETE\s+FROM\s+[\w."`[\]]+/i;

const UPDATE_SET_REGEX = /\bUPDATE\s+[\w."`[\]]+\s+SET\b/i;

function isMigrationOrSqlFile(filePath: string): boolean {
  const ext = path.posix.extname(filePath).toLowerCase();
  if (ext === ".sql") {
    return true;
  }
  return MIGRATION_OR_SQL_PATH_REGEX.test(filePath);
}

function isIgnoredDocFile(filePath: string): boolean {
  const ext = path.posix.extname(filePath).toLowerCase();
  return IGNORED_DOC_EXTENSIONS.has(ext);
}

/**
 * Collects the SQL statement text starting at `startIndex` within a hunk's added lines,
 * stopping at the first semicolon or after up to 6 lines.
 */
function collectStatementWindow(
  addedLines: readonly AddedLine[],
  startIndex: number,
): string {
  const parts: string[] = [];
  const limit = Math.min(addedLines.length, startIndex + 6);

  for (let i = startIndex; i < limit; i += 1) {
    const line = addedLines[i];
    if (line === undefined) {
      break;
    }
    const content = line.content;
    const semicolonIndex = content.indexOf(";");
    if (semicolonIndex !== -1) {
      parts.push(content.slice(0, semicolonIndex + 1));
      break;
    }
    parts.push(content);
  }

  return parts.join(" ");
}

export const destructiveMigrationsSqlRule: Rule = {
  id: "destructive-migrations-sql",
  description:
    "Flags destructive SQL and migration operations such as DROP TABLE, DROP COLUMN, TRUNCATE, and bulk DELETE/UPDATE statements without a WHERE clause.",

  isEnabled(config) {
    return (
      config.rules.dangerousLogic && config.rules.destructiveMigrationsSql
    );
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

      const relevantFile = isMigrationOrSqlFile(file.path);

      for (const hunk of file.hunks) {
        const addedLines = hunk.addedLines;

        for (let i = 0; i < addedLines.length; i += 1) {
          const added = addedLines[i];
          if (added === undefined) {
            continue;
          }

          const line = added.content;
          if (PURE_COMMENT_REGEX.test(line)) {
            continue;
          }

          if (DROP_TABLE_OR_SCHEMA_REGEX.test(line)) {
            findings.push({
              ruleId: destructiveMigrationsSqlRule.id,
              severity: "high",
              category: "dangerous-logic",
              file: added.file,
              line: added.lineNumber,
              title: "Destructive DROP TABLE/SCHEMA/DATABASE operation",
              reason:
                "Dropping tables, schemas, or databases permanently deletes production data and can break running application instances.",
              suggestion:
                "Verify data has been backed up or migrated first, and prefer phased deprecation before dropping objects.",
              source: "deterministic",
            });
            continue;
          }

          if (DROP_COLUMN_REGEX.test(line)) {
            findings.push({
              ruleId: destructiveMigrationsSqlRule.id,
              severity: "high",
              category: "dangerous-logic",
              file: added.file,
              line: added.lineNumber,
              title: "Destructive DROP COLUMN schema change",
              reason:
                "Dropping a column permanently removes stored data and can break older application code during rolling deployments.",
              suggestion:
                "Stop reading/writing the column in application code first, back up data if needed, and drop it in a follow-up migration.",
              source: "deterministic",
            });
            continue;
          }

          if (TRUNCATE_REGEX.test(line)) {
            findings.push({
              ruleId: destructiveMigrationsSqlRule.id,
              severity: "high",
              category: "dangerous-logic",
              file: added.file,
              line: added.lineNumber,
              title: "Destructive TRUNCATE operation",
              reason:
                "TRUNCATE removes all rows from a table immediately and often cannot be rolled back cleanly.",
              suggestion:
                "Avoid TRUNCATE in migrations or runtime code; use a targeted DELETE with a WHERE clause if removing specific rows.",
              source: "deterministic",
            });
            continue;
          }

          // For bulk DELETE / UPDATE without WHERE, check migration/SQL/ORM files
          // and also catch obvious SQL strings in application code.
          if (DELETE_FROM_REGEX.test(line)) {
            const statement = collectStatementWindow(addedLines, i);
            if (!/\bWHERE\b/i.test(statement)) {
              findings.push({
                ruleId: destructiveMigrationsSqlRule.id,
                severity: "high",
                category: "dangerous-logic",
                file: added.file,
                line: added.lineNumber,
                title: "Bulk DELETE statement without WHERE clause",
                reason:
                  "A DELETE statement without a WHERE clause removes every row in the target table.",
                suggestion:
                  "Add an explicit WHERE filter (and verify indexed columns) before executing bulk deletes.",
                source: "deterministic",
              });
              continue;
            }
          }

          if (
            (relevantFile || /\bUPDATE\s+[\w."`[\]]+\s+SET\s+[\w."`[\]]+\s*=/i.test(line)) &&
            UPDATE_SET_REGEX.test(line)
          ) {
            const statement = collectStatementWindow(addedLines, i);
            if (!/\bWHERE\b/i.test(statement)) {
              findings.push({
                ruleId: destructiveMigrationsSqlRule.id,
                severity: "high",
                category: "dangerous-logic",
                file: added.file,
                line: added.lineNumber,
                title: "Bulk UPDATE statement without WHERE clause",
                reason:
                  "An UPDATE statement without a WHERE clause overwrites every row in the table and can cause table-wide locks or data corruption.",
                suggestion:
                  "Add a scoped WHERE clause or batch updates safely by primary key.",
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
