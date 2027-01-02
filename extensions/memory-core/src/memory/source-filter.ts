import type { MemorySource } from "openclaw/plugin-sdk/memory-core-host-engine-storage";

export type MemorySourceFilter = {
  sql: string;
  params: MemorySource[];
  excludedSessionPaths?: readonly string[];
  excludedMemoryPaths?: readonly string[];
};

export function buildMemorySourceFilter(
  alias: string | undefined,
  sources: readonly MemorySource[],
  excludedSessionPaths?: readonly string[],
  excludedMemoryPaths?: readonly string[],
): MemorySourceFilter {
  const column = alias ? `${alias}.source` : "source";
  const placeholders = sources.map(() => "?").join(", ");
  return {
    sql: sources.length ? ` AND ${column} IN (${placeholders})` : "",
    params: [...sources],
    ...(excludedSessionPaths?.length ? { excludedSessionPaths } : {}),
    ...(excludedMemoryPaths?.length ? { excludedMemoryPaths } : {}),
  };
}

export function listExcludedSourcePaths(
  filter: MemorySourceFilter,
): Array<{ source: MemorySource; paths: readonly string[] }> {
  return [
    { source: "sessions" as const, paths: filter.excludedSessionPaths ?? [] },
    { source: "memory" as const, paths: filter.excludedMemoryPaths ?? [] },
  ].filter(({ paths }) => paths.length > 0);
}

export function buildSqliteMemorySourceFilter(
  filter: MemorySourceFilter,
  alias?: string,
): { sql: string; params: string[] } {
  const excluded = listExcludedSourcePaths(filter);
  if (excluded.length === 0) {
    return filter;
  }
  const source = alias ? `${alias}.source` : "source";
  const path = alias ? `${alias}.path` : "path";
  return {
    sql:
      filter.sql +
      excluded
        .map(
          (entry) =>
            ` AND (${source} != '${entry.source}' OR ${path} NOT IN (SELECT value FROM json_each(?)))`,
        )
        .join(""),
    params: [...filter.params, ...excluded.map(({ paths }) => JSON.stringify(paths))],
  };
}
