import { toUSVString } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { jsonArrayTextElement } from "../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  prepareSqliteQuerySync,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import {
  assertPluginStateKey,
  createPluginStateError,
  getPluginStateKysely,
  selectPluginStateEntriesInKeyRange,
  selectLivePluginStateRows,
  iteratePluginStateEntries,
  parseStoredJson,
  rowToEntry,
  type PluginStateDatabase,
  type PluginStateReadRow,
} from "./plugin-state-store.kernel.js";
import {
  PluginStateStoreError,
  type PluginStateEntry,
  type PluginStateKeyRangeParams,
} from "./plugin-state-store.types.js";

export function lookupPluginStateEntries(
  store: PluginStateDatabase,
  params: { pluginId: string; namespace: string; keys: readonly string[] },
): Array<Result<unknown, PluginStateStoreError>> {
  for (const key of params.keys) {
    assertPluginStateKey(store.db, key, "lookup");
  }
  const now = Date.now();
  const rows = executeSqliteQuerySync(
    store.db,
    selectLivePluginStateRows(store.db, { ...params, now })
      .select(["entry_key", "value_json"])
      .where("entry_key", "in", sqliteStringSet(params.keys)),
  ).rows;
  const values = new Map(rows.map((row) => [row.entry_key, row.value_json]));
  return decodePluginStateLookups(params.keys, (key) => values.get(key), store.path);
}

export function decodePluginStateLookups(
  keys: readonly string[],
  valueJson: (key: string) => string | undefined,
  path: string,
): Array<Result<unknown, PluginStateStoreError>> {
  return keys.map((key): Result<unknown, PluginStateStoreError> => {
    // Match node:sqlite text binding, including lone UTF-16 surrogates.
    const raw = valueJson(toUSVString(key));
    try {
      return ok(raw === undefined ? undefined : parseStoredJson(raw, "lookup", path));
    } catch (error) {
      // Let ordered readers stop before a later corrupt value, just as with lookup.
      if (error instanceof PluginStateStoreError && error.code === "PLUGIN_STATE_CORRUPT") {
        return err(error);
      }
      throw error;
    }
  });
}

export function listPluginStateEntries(
  store: PluginStateDatabase,
  params: { pluginId: string; namespace: string; now?: number },
): PluginStateEntry<unknown>[] {
  const rows = iteratePluginStateEntries(store.db, { ...params, now: params.now ?? Date.now() });
  const entries: PluginStateEntry<unknown>[] = [];
  let decodeFailure: { error: unknown } | undefined;
  for (const row of rows) {
    if (decodeFailure) {
      continue;
    }
    try {
      entries.push(rowToEntry(row, "entries", store.path));
    } catch (error) {
      // Finish the SQL read so a later step failure still precedes JSON errors.
      decodeFailure = { error };
    }
  }
  if (decodeFailure) {
    throw decodeFailure.error;
  }
  return entries;
}

export function validatePluginStateKeyRange(params: PluginStateKeyRangeParams): void {
  if (!Number.isSafeInteger(params.limit) || params.limit < 1) {
    throw createPluginStateError({
      code: "PLUGIN_STATE_INVALID_INPUT",
      operation: "entries",
      message: "Plugin state key-range limit must be a positive safe integer.",
    });
  }
  if (
    typeof params.keyStartInclusive !== "string" ||
    typeof params.keyEndExclusive !== "string" ||
    Buffer.compare(Buffer.from(params.keyStartInclusive), Buffer.from(params.keyEndExclusive)) >= 0
  ) {
    throw createPluginStateError({
      code: "PLUGIN_STATE_INVALID_INPUT",
      operation: "entries",
      message: "Plugin state key range must have an increasing exclusive upper bound.",
    });
  }
  if (params.order !== undefined && params.order !== "asc" && params.order !== "desc") {
    throw createPluginStateError({
      code: "PLUGIN_STATE_INVALID_INPUT",
      operation: "entries",
      message: "Plugin state key-range order must be asc or desc.",
    });
  }
  if (
    params.valueFilter &&
    (typeof params.valueFilter.path !== "string" ||
      !/^\$(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/u.test(params.valueFilter.path) ||
      typeof params.valueFilter.equals !== "string")
  ) {
    throw createPluginStateError({
      code: "PLUGIN_STATE_INVALID_INPUT",
      operation: "entries",
      message: "Plugin state value filters require a JSON object path and a string value.",
    });
  }
}

export function listPluginStateEntriesInKeyRange(
  store: PluginStateDatabase,
  params: PluginStateKeyRangeParams,
): PluginStateEntry<unknown>[] {
  const range = {
    ...params,
    order: params.order ?? ("asc" as const),
    now: Date.now(),
  };
  const filter = params.valueFilter;
  if (!filter) {
    return selectPluginStateEntriesInKeyRange(store.db, range).map((row) =>
      rowToEntry(row, "entries", store.path),
    );
  }
  const fields = filter.path.slice(2).split(".");
  const matches: PluginStateEntry<unknown>[] = [];
  while (matches.length < params.limit) {
    const rows = selectPluginStateEntriesInKeyRange(store.db, range);
    for (const row of rows) {
      const entry = rowToEntry(row, "entries", store.path);
      const value = fields.reduce<unknown>((parent, key) => {
        const obj = asOptionalRecord(parent);
        return obj && Object.hasOwn(obj, key) ? obj[key] : undefined;
      }, entry.value);
      if (value === filter.equals) {
        matches.push(entry);
      }
    }
    const last = rows.at(-1);
    if (!last || rows.length < range.limit) {
      break;
    }
    if (range.order === "asc") {
      range.keyStartInclusive = last.entry_key;
      range.exclusiveStart = true;
    } else {
      range.keyEndExclusive = last.entry_key;
    }
    range.limit = params.limit - matches.length;
  }
  return matches;
}

type PluginStateBatchParams = { pluginId: string; entriesJson: string; now: number };
const pluginStateBatchQuery = createSqliteQueryCache((db: EngineConnection) =>
  prepareSqliteQuerySync<PluginStateBatchParams, PluginStateReadRow & { position: number }>(
    db,
    (parameter) =>
      getPluginStateKysely(db)
        .selectFrom(sqliteStringSetEntries(parameter((value) => value.entriesJson)).as("requested"))
        // Keep requested keys outermost so each row seeks the complete primary key.
        .crossJoin("plugin_state_entries")
        .where(
          "plugin_id",
          "=",
          parameter((value) => value.pluginId),
        )
        .where((eb) => eb("namespace", "=", jsonArrayTextElement(db, eb.ref("requested.value"), 0)))
        .where((eb) => eb("entry_key", "=", jsonArrayTextElement(db, eb.ref("requested.value"), 1)))
        .select([
          "requested.key as position",
          "entry_key",
          "value_json",
          "created_at",
          "expires_at",
        ])
        .where((eb) =>
          eb.or([
            eb("expires_at", "is", null),
            eb(
              "expires_at",
              ">",
              parameter((value) => value.now),
            ),
          ]),
        ),
  ),
);

export function selectPluginStateBatchRows(
  store: PluginStateDatabase,
  entries: readonly { pluginId: string; namespace: string; key: string }[],
  now: number,
): Array<PluginStateReadRow | undefined> {
  const first = entries[0];
  if (!first) {
    return [];
  }
  for (const entry of entries) {
    assertPluginStateKey(store.db, entry.key, "lookup");
  }
  const rows = new Map(
    pluginStateBatchQuery(store.db)({
      pluginId: first.pluginId,
      entriesJson: JSON.stringify(entries.map(({ namespace, key }) => [namespace, key])),
      now,
    }).rows.map((row) => [row.position, row]),
  );
  return entries.map((_, index) => rows.get(index));
}
