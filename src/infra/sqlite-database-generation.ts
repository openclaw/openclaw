// Revision counters each admission shares with its workers: named slots, then watched row slots.
export const SqliteDatabaseGenerationSlot = {
  schemaRevision: 0,
  factRevision: 1,
  publicationRevision: 2,
  retired: 3,
  writeRevision: 4,
  hostRevision: 5,
  unscopedWriteRevision: 6,
  writeScopeRevision: 7,
  sealPresent: 8,
  unknownRowRevision: 9,
} as const;
const ROW_REVISIONS_START = Object.keys(SqliteDatabaseGenerationSlot).length;
const SQLITE_ROW_REVISION_SLOTS = 1024;
export const SQLITE_DATABASE_GENERATION_LENGTH = ROW_REVISIONS_START + SQLITE_ROW_REVISION_SLOTS;

type SqliteDatabaseGeneration = { generation: SharedArrayBuffer };

export function readSqliteDatabaseGeneration(
  record: SqliteDatabaseGeneration,
  slot: keyof typeof SqliteDatabaseGenerationSlot,
): number {
  return Atomics.load(new Int32Array(record.generation), SqliteDatabaseGenerationSlot[slot]);
}

export function advanceSqliteDatabaseGeneration(
  record: SqliteDatabaseGeneration,
  slot: keyof typeof SqliteDatabaseGenerationSlot,
): number {
  return Atomics.add(new Int32Array(record.generation), SqliteDatabaseGenerationSlot[slot], 1);
}

// Rows share revision slots; a collision can only invalidate more, never less.
export function sqliteRowRevisionSlot(table: string, key: string): number {
  let hash = 0x811c9dc5;
  for (const character of `${table}\0${key}`) {
    hash = Math.imul(hash ^ character.codePointAt(0)!, 0x01000193);
  }
  return (hash >>> 0) % SQLITE_ROW_REVISION_SLOTS;
}

export function advanceSqliteDatabaseRowRevisions(
  record: SqliteDatabaseGeneration,
  rows: ReadonlySet<number> | undefined,
): void {
  if (!rows) {
    advanceSqliteDatabaseGeneration(record, "unknownRowRevision");
    return;
  }
  const generation = new Int32Array(record.generation);
  for (const row of rows) {
    Atomics.add(generation, ROW_REVISIONS_START + row, 1);
  }
}

export function readSqliteDatabaseRowRevision(
  record: SqliteDatabaseGeneration,
  row: number,
): number {
  return Atomics.load(new Int32Array(record.generation), ROW_REVISIONS_START + row);
}
