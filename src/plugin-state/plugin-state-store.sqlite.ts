import { err, ok, type Result } from "@openclaw/normalization-core/result";
import type { ExpressionBuilder } from "kysely";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { sqlPublicationAnchor } from "../infra/sql-connection.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { normalizeSqliteNumber } from "../infra/sqlite-number.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { openClawStateDatabaseCache } from "../state/openclaw-state-db-cache.js";
import { readTrackedStateDatabaseIdentity } from "../state/openclaw-state-db-handle.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabase,
  type OpenClawStateDatabaseOptions,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import {
  listResidentPluginStateEntries,
  livePluginStateRow,
  readPluginStateNamespace,
} from "./plugin-state-namespace-owner.js";
import { invalidatePluginStateMutation } from "./plugin-state-operation-epochs.js";
import {
  pluginStatePublication,
  recordPluginStateReadDependency,
} from "./plugin-state-publication.js";
import {
  runWriteTransaction,
  withPluginStateDatabaseReadOnly,
  wrapPluginStateError,
} from "./plugin-state-store.database.js";
import {
  assertPluginStateKey,
  parseStoredJson,
  getPluginStateKysely,
  selectPluginStateEntry,
  selectPluginStateEntriesInKeyRange,
  deletePluginStateEntry,
  deleteExpiredPluginStateEntries,
  countLivePluginStateNamespaceEntries,
  lookupPluginStateEntry,
  type PluginStateDatabase,
} from "./plugin-state-store.kernel.js";
import {
  clearPluginStateNamespace,
  consumePluginStateEntry,
  registerPluginStateEntryIfAbsent,
  updatePluginStateEntry,
} from "./plugin-state-store.mutations.js";
import {
  decodePluginStateLookups,
  listPluginStateEntries,
  lookupPluginStateEntries,
  validatePluginStateKeyRange,
} from "./plugin-state-store.reads.js";
import {
  countLivePluginStateEntries,
  readPluginStateRetention,
  registerPluginStateEntry,
  type PluginStateRegisterEntryParams,
} from "./plugin-state-store.retention.js";
import {
  PluginStateStoreError,
  type PluginStateEntry,
  type PluginStateStoreOperation,
} from "./plugin-state-store.types.js";

export { MAX_PLUGIN_STATE_VALUE_BYTES } from "./plugin-state-store.kernel.js";
export const MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES = 512;
export const PLUGIN_STATE_DOCTOR_IMPORT_BATCH_ROWS = 500;

export type PluginDoctorRawStateEntry = Omit<PluginStateEntry<unknown>, "value" | "expiresAt"> & {
  valueJson: string;
  value?: unknown;
  expiresAt: number | null;
};

function envOptions(env?: NodeJS.ProcessEnv): OpenClawStateDatabaseOptions {
  return env ? { env } : {};
}

function readPluginState<T>(
  operation: PluginStateStoreOperation,
  message: string,
  read: (store: PluginStateDatabase) => T,
  env?: NodeJS.ProcessEnv,
): T | undefined {
  const pathname = resolveOpenClawStateSqlitePath(env ?? process.env);
  try {
    return withPluginStateDatabaseReadOnly(operation, read, envOptions(env));
  } catch (error) {
    throw wrapPluginStateError(error, operation, "PLUGIN_STATE_READ_FAILED", message, pathname);
  }
}

function writePluginState<T>(
  operation: PluginStateStoreOperation,
  message: string,
  write: (store: PluginStateDatabase) => T,
  env?: NodeJS.ProcessEnv,
): T {
  try {
    return runWriteTransaction(operation, write, envOptions(env));
  } catch (error) {
    throw wrapPluginStateError(
      error,
      operation,
      operation === "consume" ? "PLUGIN_STATE_READ_FAILED" : "PLUGIN_STATE_WRITE_FAILED",
      message,
    );
  }
}

function residentNamespace(
  store: PluginStateDatabase,
  scope: { pluginId: string; namespace: string },
) {
  if (
    store.db.isTransaction ||
    openClawStateDatabaseCache.getCachedOpenClawStateDatabase(store.path)?.db !== store.db
  ) {
    return undefined;
  }
  const identity = readTrackedStateDatabaseIdentity(sqlPublicationAnchor(store.db))?.key;
  return identity ? readPluginStateNamespace(identity, scope) : undefined;
}

function residentLookups(
  store: PluginStateDatabase,
  scope: { pluginId: string; namespace: string; keys: readonly string[] },
) {
  const rows = residentNamespace(store, scope);
  if (!rows) {
    return undefined;
  }
  for (const key of scope.keys) {
    assertPluginStateKey(store.db, key, "lookup");
  }
  const now = Date.now();
  return decodePluginStateLookups(
    scope.keys,
    (key) => livePluginStateRow(rows.get(key), now)?.value_json,
    store.path,
  );
}

type PluginStateRegisterParams = PluginStateRegisterEntryParams & { env?: NodeJS.ProcessEnv };

export function pluginStateRegister(params: PluginStateRegisterParams): void {
  invalidatePluginStateMutation(params);
  writePluginState(
    "register",
    "Failed to register plugin state entry.",
    (store) => registerPluginStateEntry(store, params),
    params.env,
  );
}

export function pluginStateImportBatch(
  params: Pick<
    PluginStateRegisterParams,
    "pluginId" | "namespace" | "maxEntries" | "overflowPolicy" | "env"
  >,
  entries: readonly Pick<
    PluginStateRegisterParams,
    "key" | "valueJson" | "createdAtMs" | "ttlMs"
  >[],
): void {
  if (entries.length === 0) {
    return;
  }
  if (entries.length > PLUGIN_STATE_DOCTOR_IMPORT_BATCH_ROWS) {
    throw new RangeError("Plugin state doctor import batch exceeds its row limit");
  }
  invalidatePluginStateMutation(params);
  try {
    const result = runWriteTransaction(
      "register",
      (store): Result<void, unknown> => {
        const retention = readPluginStateRetention(store.db, { ...params, now: Date.now() });
        for (const entry of entries) {
          try {
            runSqliteImmediateTransactionSync(store.db, () =>
              registerPluginStateEntry(store, { ...params, ...entry }, retention),
            );
          } catch (error) {
            if (!store.db.isOpen || !store.db.isTransaction || isSqliteCorruptionError(error)) {
              throw error;
            }
            return err(error);
          }
        }
        return ok(undefined);
      },
      envOptions(params.env),
    );
    if (!result.ok) {
      throw result.error;
    }
  } catch (error) {
    throw wrapPluginStateError(
      error,
      "register",
      "PLUGIN_STATE_WRITE_FAILED",
      "Failed to register plugin state entry.",
    );
  }
}

export function pluginStateRegisterIfAbsent(
  params: Omit<PluginStateRegisterParams, "createdAtMs">,
): boolean {
  invalidatePluginStateMutation(params);
  return writePluginState(
    "register",
    "Failed to register plugin state entry.",
    (store) => registerPluginStateEntryIfAbsent(store, params),
    params.env,
  );
}

export function pluginStateUpdate(
  params: Omit<PluginStateRegisterParams, "createdAtMs" | "valueJson" | "ttlMs"> & {
    updateValueJson: (current: unknown) => { valueJson: string; ttlMs?: number } | undefined;
  },
): boolean {
  invalidatePluginStateMutation(params);
  return writePluginState(
    "register",
    "Failed to update plugin state entry.",
    (store) => {
      const now = Date.now();
      deleteExpiredPluginStateEntries(store.db, now, {
        pluginId: params.pluginId,
        namespace: params.namespace,
      });
      const existing = selectPluginStateEntry(store.db, {
        pluginId: params.pluginId,
        namespace: params.namespace,
        key: params.key,
        now,
      });
      const next = params.updateValueJson(
        existing ? parseStoredJson(existing.value_json, "lookup", store.path) : undefined,
      );
      if (!next) {
        return false;
      }
      updatePluginStateEntry(
        store,
        {
          pluginId: params.pluginId,
          namespace: params.namespace,
          key: params.key,
          maxEntries: params.maxEntries,
          overflowPolicy: params.overflowPolicy,
          valueJson: next.valueJson,
          ttlMs: next.ttlMs,
        },
        now,
        existing !== undefined,
      );
      return true;
    },
    params.env,
  );
}

export function pluginStateLookup(params: {
  pluginId: string;
  namespace: string;
  key: string;
  env?: NodeJS.ProcessEnv;
}): unknown {
  let opened = false;
  const dependency = { pluginId: params.pluginId, namespace: params.namespace, keys: [params.key] };
  const result = readPluginState(
    "lookup",
    "Failed to read plugin state entry.",
    (store) => {
      opened = true;
      recordPluginStateReadDependency({
        ...dependency,
        identity: readTrackedStateDatabaseIdentity(sqlPublicationAnchor(store.db))?.key,
      });
      const resident = residentLookups(store, { ...params, keys: [params.key] });
      if (!resident) {
        return lookupPluginStateEntry(store, params);
      }
      const lookup = resident[0]!;
      if (!lookup.ok) {
        throw lookup.error;
      }
      return lookup.value;
    },
    params.env,
  );
  if (!opened) {
    recordPluginStateReadDependency(dependency);
  }
  return result;
}

export function pluginStateLookupMany(params: {
  pluginId: string;
  namespace: string;
  keys: readonly string[];
  env?: NodeJS.ProcessEnv;
}): Array<Result<unknown, PluginStateStoreError>> {
  if (params.keys.length === 0) {
    return [];
  }
  let opened = false;
  const dependency = { pluginId: params.pluginId, namespace: params.namespace, keys: params.keys };
  const result = readPluginState(
    "lookup",
    "Failed to read plugin state entries.",
    (store) => {
      opened = true;
      recordPluginStateReadDependency({
        ...dependency,
        identity: readTrackedStateDatabaseIdentity(sqlPublicationAnchor(store.db))?.key,
      });
      return residentLookups(store, params) ?? lookupPluginStateEntries(store, params);
    },
    params.env,
  );
  if (!opened) {
    recordPluginStateReadDependency(dependency);
  }
  return result ?? params.keys.map(() => ok(undefined));
}

export function pluginStateConsume(params: {
  pluginId: string;
  namespace: string;
  key: string;
  env?: NodeJS.ProcessEnv;
}): unknown {
  invalidatePluginStateMutation(params);
  return writePluginState(
    "consume",
    "Failed to consume plugin state entry.",
    (store) => consumePluginStateEntry(store, params),
    params.env,
  );
}

export function pluginStateDelete(params: {
  pluginId: string;
  namespace: string;
  key: string;
  env?: NodeJS.ProcessEnv;
}): boolean {
  invalidatePluginStateMutation(params);
  return writePluginState(
    "delete",
    "Failed to delete plugin state entry.",
    ({ db }) => {
      return deletePluginStateEntry(db, params) > 0;
    },
    params.env,
  );
}

export function pluginStateDeleteIf(params: {
  pluginId: string;
  namespace: string;
  key: string;
  predicate: (current: unknown) => boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  invalidatePluginStateMutation(params);
  return writePluginState(
    "delete",
    "Failed to conditionally delete plugin state entry.",
    ({ db, path: databasePath }) => {
      const row = selectPluginStateEntry(db, {
        pluginId: params.pluginId,
        namespace: params.namespace,
        key: params.key,
        now: Date.now(),
      });
      if (!row || !params.predicate(parseStoredJson(row.value_json, "delete", databasePath))) {
        return false;
      }
      return deletePluginStateEntry(db, params) > 0;
    },
    params.env,
  );
}

export function observedPluginStateRow(
  eb: ExpressionBuilder<Pick<DB, "plugin_state_entries">, "plugin_state_entries">,
  scope: { pluginId: string; namespace: string },
  entry: PluginDoctorRawStateEntry,
) {
  return eb
    .and({
      plugin_id: scope.pluginId,
      namespace: scope.namespace,
      entry_key: entry.key,
      value_json: entry.valueJson,
      created_at: entry.createdAt,
    })
    .and("expires_at", entry.expiresAt === null ? "is" : "=", entry.expiresAt);
}

export function pluginStateDeleteEntriesIfUnchanged(params: {
  pluginId: string;
  namespace: string;
  entries: readonly PluginDoctorRawStateEntry[];
  assertOwnedInTransaction: (database: EngineConnection) => void;
  env?: NodeJS.ProcessEnv;
}): { deleted: number; changed: number } {
  if (params.entries.length > MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES) {
    throw new RangeError(
      `Plugin state bulk deletion cannot exceed ${MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES} entries.`,
    );
  }
  if (params.entries.length === 0) {
    return { deleted: 0, changed: 0 };
  }
  const observed = params.entries.map(({ value: _value, ...entry }) => entry);
  invalidatePluginStateMutation(params);
  return runWriteTransaction(
    "delete",
    ({ db }) => {
      params.assertOwnedInTransaction(db);
      let deleted = 0;
      for (const entry of observed) {
        const query = getPluginStateKysely(db)
          .deleteFrom("plugin_state_entries")
          .where((eb) => observedPluginStateRow(eb, params, entry))
          .returning(["plugin_id", "namespace", "entry_key"]);
        const result = executeSqliteQuerySync(db, query);
        pluginStatePublication.stageDeletions(db, result.rows);
        deleted += result.rows.length;
      }
      return { deleted, changed: observed.length - deleted };
    },
    envOptions(params.env),
  );
}

export function pluginStateMoveEntriesForDoctor(params: {
  pluginId: string;
  namespace: string;
  moves: readonly { source: PluginDoctorRawStateEntry; targetKey: string }[];
  assertOwnedInTransaction: (database: EngineConnection) => void;
  env?: NodeJS.ProcessEnv;
}): { moved: number; changed: number } {
  if (params.moves.length > MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES) {
    throw new RangeError(
      `Plugin state bulk moves cannot exceed ${MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES} entries.`,
    );
  }
  if (params.moves.length === 0) {
    return { moved: 0, changed: 0 };
  }
  const sourceKeys = params.moves.map(({ source }) => source.key);
  const targetKeys = params.moves.map(({ targetKey }) => targetKey);
  if (
    new Set(sourceKeys).size !== sourceKeys.length ||
    new Set(targetKeys).size !== targetKeys.length ||
    targetKeys.some((key) => sourceKeys.includes(key))
  ) {
    throw new RangeError("Plugin state bulk moves require distinct source and target keys.");
  }
  for (const { targetKey } of params.moves) {
    assertPluginStateKey(true, targetKey, "register");
  }
  invalidatePluginStateMutation(params);
  return runWriteTransaction(
    "register",
    ({ db }) => {
      params.assertOwnedInTransaction(db);
      const now = Date.now();
      let moved = 0;
      let changed = 0;
      const kysely = getPluginStateKysely(db);
      for (const { source, targetKey } of params.moves) {
        const { value: _value, ...observed } = source;
        const existing = executeSqliteQuerySync(
          db,
          kysely
            .selectFrom("plugin_state_entries")
            .select("entry_key")
            .where((eb) => observedPluginStateRow(eb, params, observed))
            .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)])),
        ).rows.length;
        if (existing === 0) {
          changed += 1;
          continue;
        }
        const inserted = executeSqliteQuerySync(
          db,
          kysely
            .insertInto("plugin_state_entries")
            .columns([
              "plugin_id",
              "namespace",
              "entry_key",
              "value_json",
              "created_at",
              "expires_at",
            ])
            .expression(
              kysely
                .selectFrom("plugin_state_entries")
                .select((eb) => [
                  eb.val(params.pluginId).as("plugin_id"),
                  eb.val(params.namespace).as("namespace"),
                  eb.val(targetKey).as("entry_key"),
                  "value_json",
                  "created_at",
                  "expires_at",
                ])
                .where((eb) => observedPluginStateRow(eb, params, observed)),
            )
            .onConflict((conflict) =>
              conflict
                .columns(["plugin_id", "namespace", "entry_key"])
                .doUpdateSet({
                  value_json: (eb) => eb.ref("excluded.value_json"),
                  created_at: (eb) => eb.ref("excluded.created_at"),
                  expires_at: (eb) => eb.ref("excluded.expires_at"),
                })
                .where("plugin_state_entries.expires_at", "<=", now),
            )
            .returningAll(),
        );
        if (inserted.rows.length === 0) {
          changed += 1;
          continue;
        }
        for (const row of inserted.rows) {
          pluginStatePublication.stagePostimage(db, row);
        }
        const deleted = executeSqliteQuerySync(
          db,
          kysely
            .deleteFrom("plugin_state_entries")
            .where((eb) => observedPluginStateRow(eb, params, observed))
            .returning(["plugin_id", "namespace", "entry_key"]),
        );
        pluginStatePublication.stageDeletions(db, deleted.rows);
        if (deleted.rows.length === 0) {
          changed += 1;
          continue;
        }
        moved += deleted.rows.length;
      }
      params.assertOwnedInTransaction(db);
      return { moved, changed };
    },
    envOptions(params.env),
  );
}

export function pluginStateDoctorEntriesInKeyRange(params: {
  pluginId: string;
  namespace: string;
  prefix: string;
  after?: string;
  limit: number;
  env?: NodeJS.ProcessEnv;
}): PluginDoctorRawStateEntry[] {
  if (
    !Number.isSafeInteger(params.limit) ||
    params.limit < 1 ||
    params.limit > MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES ||
    (params.after !== undefined && !params.after.startsWith(params.prefix))
  ) {
    throw new RangeError(
      `Plugin doctor state reads require a valid prefix and a limit of 1-${MAX_PLUGIN_STATE_BULK_DELETE_ENTRIES}.`,
    );
  }
  const range = {
    ...params,
    keyStartInclusive: params.after ?? params.prefix,
    keyEndExclusive: `${params.prefix}\uffff`,
  };
  validatePluginStateKeyRange(range);
  return (
    readPluginState(
      "entries",
      "Failed to list plugin state entries by key range.",
      ({ db }) =>
        selectPluginStateEntriesInKeyRange(db, {
          ...range,
          exclusiveStart: params.after !== undefined,
          order: "asc",
          now: Date.now(),
        }).map((row): PluginDoctorRawStateEntry => {
          const createdAt = normalizeSqliteNumber(row.created_at);
          const expiresAt = normalizeSqliteNumber(row.expires_at);
          const entry: PluginDoctorRawStateEntry = {
            key: row.entry_key,
            valueJson: row.value_json,
            createdAt: createdAt ?? 0,
            expiresAt: expiresAt ?? null,
          };
          if (
            !Number.isSafeInteger(createdAt) ||
            (createdAt ?? -1) < 0 ||
            (row.expires_at !== null && !Number.isSafeInteger(expiresAt))
          ) {
            return entry;
          }
          try {
            entry.value = JSON.parse(row.value_json) as unknown;
          } catch {}
          return entry;
        }),
      params.env,
    ) ?? []
  );
}

export function pluginStateCount(params: {
  pluginId: string;
  namespace: string;
  env?: NodeJS.ProcessEnv;
}): number {
  return (
    readPluginState(
      "count",
      "Failed to count plugin state entries.",
      (store) => {
        const rows = residentNamespace(store, params);
        const now = Date.now();
        return rows
          ? [...rows.values()].filter((row) => livePluginStateRow(row, now)).length
          : countLivePluginStateNamespaceEntries(store.db, { ...params, now });
      },
      params.env,
    ) ?? 0
  );
}

export function pluginStateEntries(params: {
  pluginId: string;
  namespace: string;
  env?: NodeJS.ProcessEnv;
}): PluginStateEntry<unknown>[] {
  return (
    readPluginState(
      "entries",
      "Failed to list plugin state entries.",
      (store) => {
        const rows = residentNamespace(store, params);
        return rows
          ? listResidentPluginStateEntries(rows, store.path)
          : listPluginStateEntries(store, params);
      },
      params.env,
    ) ?? []
  );
}

export function pluginStateClear(params: {
  pluginId: string;
  namespace: string;
  env?: NodeJS.ProcessEnv;
}): void {
  invalidatePluginStateMutation(params);
  writePluginState(
    "clear",
    "Failed to clear plugin state namespace.",
    ({ db }) => clearPluginStateNamespace(db, params),
    params.env,
  );
}

export function getPluginStateCapacity(
  pluginId: string,
  env?: NodeJS.ProcessEnv,
): { liveEntries: number; maxEntries: number } {
  return {
    liveEntries:
      readPluginState(
        "entries",
        "Failed to count plugin state entries.",
        ({ db }) => countLivePluginStateEntries(db, { pluginId, now: Date.now() }),
        env,
      ) ?? 0,
    maxEntries: Number.POSITIVE_INFINITY,
  };
}

export const closePluginStateDatabase: () => void = closeOpenClawStateDatabase;
