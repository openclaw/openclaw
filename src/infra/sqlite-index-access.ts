const SQLITE_ROWID_ALIASES = ["_rowid_", "rowid", "oid"] as const;

export function resolveSqliteRowidAlias(columns: readonly { name?: unknown }[]): string | null {
  const declaredNames = new Set(
    columns.flatMap((column) =>
      typeof column.name === "string" ? [column.name.toLowerCase()] : [],
    ),
  );
  return SQLITE_ROWID_ALIASES.find((candidate) => !declaredNames.has(candidate)) ?? null;
}

export function sqliteIndexHintSql(indexIdentifier: string): string {
  return `INDEXED BY ${indexIdentifier}`;
}
