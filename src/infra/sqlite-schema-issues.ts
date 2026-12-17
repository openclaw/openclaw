export class SqliteSchemaMismatchError extends Error {
  override name = "SqliteSchemaMismatchError";
}

export function isSqliteSchemaMismatchError(error: unknown): boolean {
  return error instanceof Error && error.name === "SqliteSchemaMismatchError";
}

export type SqliteSchemaIssueCode =
  | "column-definition-drift"
  | "missing-column"
  | "missing-or-drifted-index"
  | "missing-or-drifted-trigger"
  | "missing-or-drifted-view"
  | "missing-table"
  | "table-constraint-drift"
  | "table-definition-drift"
  | "table-options-drift"
  | "unexpected-column"
  | "unexpected-trigger"
  | "unexpected-unique-index"
  | "virtual-table-definition-drift";

export type SqliteSchemaIssue = {
  code: SqliteSchemaIssueCode;
  message: string;
  objectName: string;
};

export type SqliteSchemaCompatibility = {
  excludedTables?: readonly string[];
  excludedIndexes?: readonly string[];
  allowedMissingTables?: readonly string[];
  allowedMissingIndexes?: readonly string[];
  allowedMissingColumns?: readonly string[];
  allowedColumnDefinitions?: Readonly<Record<string, readonly string[]>>;
  allowCompatibleAdditiveColumns?: boolean;
  optionalCanonicalTriggerGroups?: readonly {
    optionalWhenTableMissing?: string;
    tableName: string;
    triggers: readonly {
      name: string;
      sql: string;
    }[];
  }[];
};

const ISSUE_DESCRIPTIONS = {
  "missing-table": "missing table",
  "missing-column": "column definitions differ for",
  "unexpected-column": "column definitions differ for",
  "column-definition-drift": "column definitions differ for",
  "table-constraint-drift": "table constraints differ for",
  "table-definition-drift": "table definition differs for",
  "missing-or-drifted-index": "missing or drifted index",
  "unexpected-unique-index": "unexpected unique index",
  "missing-or-drifted-trigger": "missing or drifted trigger",
  "missing-or-drifted-view": "missing or drifted view",
  "unexpected-trigger": "unexpected trigger",
  "virtual-table-definition-drift": "virtual table definition differs for",
  "table-options-drift": "table options differ for",
} satisfies Record<SqliteSchemaIssueCode, string>;

function isColumnIssue(code: SqliteSchemaIssueCode): boolean {
  return (
    code === "column-definition-drift" || code === "missing-column" || code === "unexpected-column"
  );
}

function defaultIssueMessage(code: SqliteSchemaIssueCode, objectName: string): string {
  const target = isColumnIssue(code) ? objectName.split(".", 1)[0] : objectName;
  return `${ISSUE_DESCRIPTIONS[code]} ${target}`;
}

export function createSqliteSchemaIssue(
  code: SqliteSchemaIssueCode,
  objectName: string,
  message?: string,
): SqliteSchemaIssue {
  return { code, objectName, message: message ?? defaultIssueMessage(code, objectName) };
}

export function legacySqliteSchemaIssueMessages(issues: readonly SqliteSchemaIssue[]): string[] {
  const columnIssueTables = new Set(
    issues
      .filter((issue) => isColumnIssue(issue.code))
      .map((issue) => issue.objectName.split(".", 1)[0]),
  );
  return [
    ...new Set(
      issues
        .filter(
          (issue) =>
            issue.code !== "table-constraint-drift" || !columnIssueTables.has(issue.objectName),
        )
        .map((issue) => issue.message),
    ),
  ];
}

export function throwSqliteSchemaMismatches(
  databaseLabel: string,
  mismatches: readonly string[],
): never {
  const shown = mismatches.slice(0, 8);
  if (mismatches.length > shown.length) {
    shown.push(`${mismatches.length - shown.length} additional mismatch(es)`);
  }
  throw new SqliteSchemaMismatchError(
    `SQLite schema is incomplete or noncanonical for ${databaseLabel}: ${shown.join("; ")}; run openclaw doctor --fix to repair it.`,
  );
}
