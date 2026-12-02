import path from "node:path";

// These host-owned facts travel with prepared candidates and manifests across workers.
// Package-authored legacy IDs cannot establish a runtime export or a saved row binding.
type PackEntryFacts = { packEntryRuntimeId?: string; packEntryStoredId?: string };

export function recordPackEntryAlias<T extends object>(record: T, alias?: string): T {
  if (alias) {
    Object.assign(record, { packEntryRuntimeId: alias });
  }
  return record;
}

export function readPackEntryAlias(record: object): string | undefined {
  return (record as PackEntryFacts).packEntryRuntimeId;
}

/** Preserve the SQLite row key alongside a projected runtime identity. */
export function projectPackEntryRow<T extends { pluginId: string }>(
  row: T,
  id: string,
  runtimeId: string,
): T {
  return {
    ...row,
    pluginId: id,
    packEntryRuntimeId: runtimeId,
    ...(row.pluginId !== id ? { packEntryStoredId: row.pluginId } : {}),
  };
}

export function storedPackEntryId(row: { pluginId: string }): string {
  return (row as PackEntryFacts).packEntryStoredId ?? row.pluginId;
}

/** Runtime projections are never part of the on-disk record. */
export function storedPackEntryRow<T extends { pluginId: string }>(row: T): T {
  if (!readPackEntryAlias(row)) {
    return row;
  }
  const stored: T & PackEntryFacts = { ...row, pluginId: storedPackEntryId(row) };
  delete stored.packEntryRuntimeId;
  delete stored.packEntryStoredId;
  return stored;
}

export type PackEntryWriteTarget = { id: string; runtimeId: string; requestedId: string };

/** An explicit toggle updates the spelling(s) the operator actually authored. */
export function packEntryConfigKeys(
  entries: object | undefined,
  target: PackEntryWriteTarget,
): string[] {
  const keys = Object.keys(entries ?? {}).filter((key) => {
    const id = key.trim().toLowerCase();
    return id === target.id.toLowerCase() || id === target.runtimeId.toLowerCase();
  });
  return keys.length
    ? keys
    : [
        target.requestedId.toLowerCase() === target.runtimeId.toLowerCase()
          ? target.runtimeId
          : target.id,
      ];
}

/** Released IDs use the compiled file's stem within its package, independent of its directory. */
export function prepareStoredPackEntryIdLookup(
  previous: readonly { pluginId: string; rootDir: string; source?: string }[],
) {
  const byId = new Map(previous.map((row) => [storedPackEntryId(row), row]));
  return (
    id: string,
    runtimeId: string | undefined,
    rootDir: string,
    source: string | undefined,
  ) => {
    if (!runtimeId || byId.has(id)) {
      return id;
    }
    const old = byId.get(runtimeId);
    return old?.rootDir === rootDir &&
      old.source &&
      source &&
      path.parse(old.source).name === path.parse(source).name
      ? runtimeId
      : id;
  };
}

export function retainStoredPackEntryIds<
  T extends { pluginId: string; rootDir: string; source?: string },
>(
  rows: readonly T[],
  previous: readonly { pluginId: string; rootDir: string; source?: string }[] | undefined,
): readonly T[] {
  if (!previous?.length || !rows.some((row) => readPackEntryAlias(row))) {
    return rows;
  }
  const resolve = prepareStoredPackEntryIdLookup(previous);
  return rows.map((row) => {
    const runtimeId = readPackEntryAlias(row);
    if (!runtimeId) {
      return row;
    }
    const id = resolve(row.pluginId, runtimeId, row.rootDir, row.source);
    return id === storedPackEntryId(row)
      ? row
      : projectPackEntryRow({ ...storedPackEntryRow(row), pluginId: id }, row.pluginId, runtimeId);
  });
}
