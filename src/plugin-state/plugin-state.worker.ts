import { err, ok } from "@openclaw/normalization-core/result";
import { requestSessionEntriesCurrentAdmission } from "../config/sessions/session-entry-current-admission.worker.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { executeSqliteQuerySync, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import {
  SQLITE_WORKER_MAX_MESSAGE_BYTES,
  type SqliteWorkerCommand,
} from "../infra/sqlite-worker-contract.js";
import { captureOpenClawStateDatabaseReadAdmission } from "../state/openclaw-state-db-cache.js";
import type {
  OpenClawStateDatabase,
  OpenClawStateDatabaseOptions,
} from "../state/openclaw-state-db-contract.js";
import { hasOpenClawStateTablesBeyondStartupCheckpoint } from "../state/openclaw-state-db-schema-helpers.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import type {
  PluginStateOperationCommit,
  PluginStateOperationInput,
} from "./plugin-state-operation-contract.js";
import { executePluginStateOperation } from "./plugin-state-operation.kernel.js";
import { withPluginStateWorkerReceipt } from "./plugin-state-publication.js";
import { preparePluginStateReceiptInput } from "./plugin-state-receipt-input.js";
import {
  compareAndApplyPluginStateEntry,
  observePluginStateEntry,
} from "./plugin-state-store.comparison.worker.js";
import {
  isMissingPluginStateTableError,
  withPluginStateDatabaseReadOnly,
  wrapPluginStateError,
} from "./plugin-state-store.database.js";
import { registerPluginStateSequencedJournalEntryInDatabase } from "./plugin-state-store.journal.js";
import {
  createPluginStateError,
  deletePluginStateEntry,
  lookupPluginStateEntry,
  countLivePluginStateNamespaceEntries,
  getPluginStateKysely,
  PLUGIN_STATE_NAMESPACE_MAX_ROWS,
  pluginStateNamespaceRowBytes,
  selectLivePluginStateRows,
  type PluginStateDatabase,
  type PluginStateReadRow,
} from "./plugin-state-store.kernel.js";
import { movePluginStateEntries } from "./plugin-state-store.moves.worker.js";
import {
  clearPluginStateNamespace,
  consumePluginStateEntry,
  deletePluginStateEntryIfEqual,
  registerPluginStateEntryIfAbsent,
} from "./plugin-state-store.mutations.js";
import {
  listPluginStateEntries,
  listPluginStateEntriesInKeyRange,
  lookupPluginStateEntries,
} from "./plugin-state-store.reads.js";
import { replacePluginStateNamespace } from "./plugin-state-store.replacement.worker.js";
import { registerPluginStateEntry } from "./plugin-state-store.retention.js";
import type {
  PluginStateEntry,
  PluginStateOperationDefinitions,
  PluginStateOperationHandler,
} from "./plugin-state-store.types.js";
import {
  type PluginStateWriteOperations,
  type PluginStateReadCommand,
  type PluginStateReadResult,
  pluginStateWorkerOperations,
} from "./plugin-state-worker-contract.js";
import { capturePluginStateWorkerFailure } from "./plugin-state-worker-errors.js";
import {
  clearRuntimeHealthEntries,
  hasRuntimeHealthEntriesToClear,
} from "./runtime-health-store.kernel.js";

function listBoundedPluginStateEntries(
  store: PluginStateDatabase,
  scope: { pluginId: string; namespace: string },
): PluginStateEntry<unknown>[] {
  const params = { ...scope, now: Date.now() };
  return runSqliteReadSnapshotSync(store.db, () => {
    const [size] = executeSqliteQuerySync(
      store.db,
      selectLivePluginStateRows(store.db, params).select((eb) => [
        eb.fn.countAll<number>().as("row_count"),
        eb.fn.sum<number | null>(eb.fn("octet_length", ["entry_key"])).as("key_bytes"),
        eb.fn.sum<number | null>(eb.fn("octet_length", ["value_json"])).as("value_bytes"),
      ]),
    ).rows;
    const bytes =
      128 * (size?.row_count ?? 0) + 2 * ((size?.key_bytes ?? 0) + (size?.value_bytes ?? 0));
    if (bytes > SQLITE_WORKER_MAX_MESSAGE_BYTES) {
      throw createPluginStateError({
        code: "PLUGIN_STATE_LIMIT_EXCEEDED",
        operation: "entries",
        path: store.path,
        message:
          "Plugin state entries exceed the worker read limit. Read a bounded key range instead.",
      });
    }
    return listPluginStateEntries(store, params);
  });
}

/** Keep expired raw rows so a later clock correction has the same view as SQL. */
function loadPluginStateNamespaceRows(
  store: PluginStateDatabase,
  params: { pluginId: string; namespace: string; maxBytes: number },
): PluginStateReadRow[] | undefined {
  const query = getPluginStateKysely(store.db)
    .selectFrom("plugin_state_entries")
    .where("plugin_id", "=", params.pluginId)
    .where("namespace", "=", params.namespace)
    .limit(PLUGIN_STATE_NAMESPACE_MAX_ROWS + 1);
  const payload = query.select(["entry_key", "value_json", "created_at", "expires_at"]);
  if (isPostgresSqlConnection(store.db)) {
    // The PG adapter buffers results; size metadata bounds the payload before materialization.
    return runSqliteReadSnapshotSync(store.db, () => {
      const sizes = executeSqliteQuerySync(
        store.db,
        query.select((eb) => [
          eb.fn<number>("octet_length", ["entry_key"]).as("key_bytes"),
          eb.fn<number>("octet_length", ["value_json"]).as("value_bytes"),
        ]),
      ).rows;
      // UTF-8 byte lengths conservatively bound the retained UTF-16 strings.
      const bytes = sizes.reduce(
        (sum, row) => sum + 128 + 2 * (row.key_bytes + row.value_bytes),
        0,
      );
      if (sizes.length > PLUGIN_STATE_NAMESPACE_MAX_ROWS || bytes > params.maxBytes) {
        return undefined;
      }
      return executeSqliteQuerySync(store.db, payload).rows;
    });
  }
  const rows: PluginStateReadRow[] = [];
  let bytes = 0;
  for (const row of iterateSqliteQuerySync(store.db, payload)) {
    bytes += pluginStateNamespaceRowBytes(row);
    if (rows.length === PLUGIN_STATE_NAMESPACE_MAX_ROWS || bytes > params.maxBytes) {
      return undefined;
    }
    rows.push(row);
  }
  return rows;
}

export function readPluginStateCommand(
  store: PluginStateDatabase,
  command: PluginStateReadCommand,
): PluginStateReadResult {
  const description = pluginStateWorkerOperations[command.type];
  try {
    switch (command.type) {
      case "pluginState.lookup":
        return { type: command.type, result: ok(lookupPluginStateEntry(store, command.input)) };
      case "pluginState.lookupMany":
        return {
          type: command.type,
          result: ok(
            lookupPluginStateEntries(store, command.input).map((row) =>
              row.ok ? row : err(capturePluginStateWorkerFailure(row.error)),
            ),
          ),
        };
      case "pluginState.entries":
        return {
          type: command.type,
          result: ok(listBoundedPluginStateEntries(store, command.input)),
        };
      case "pluginState.entriesInKeyRange":
        return {
          type: command.type,
          result: ok(listPluginStateEntriesInKeyRange(store, command.input)),
        };
      default:
        return {
          type: command.type,
          result: ok(
            countLivePluginStateNamespaceEntries(store.db, { ...command.input, now: Date.now() }),
          ),
        };
    }
  } catch (error) {
    // Lease bootstrap precedes creation of the plugin-state table; other missing tables are damage.
    if (
      isMissingPluginStateTableError(error) &&
      !hasOpenClawStateTablesBeyondStartupCheckpoint(store.db)
    ) {
      switch (command.type) {
        case "pluginState.lookup":
          return { type: command.type, result: ok(undefined) };
        case "pluginState.count":
          return { type: command.type, result: ok(0) };
        case "pluginState.lookupMany":
          return { type: command.type, result: ok(command.input.keys.map(() => ok(undefined))) };
        default:
          return { type: command.type, result: ok([]) };
      }
    }
    return {
      type: command.type,
      result: {
        ok: false,
        error: capturePluginStateWorkerFailure(
          wrapPluginStateError(
            error,
            description.operation,
            description.code,
            description.message,
            store.path,
          ),
        ),
      },
    };
  }
}

const operationHandlers = new Map<
  string,
  PluginStateOperationHandler<PluginStateOperationDefinitions>
>();

function operationHandlerKey(
  input: Extract<PluginStateOperationInput, { exportName: string }>,
): string {
  return JSON.stringify([input.module.modulePath, input.module.boundaryRoot, input.exportName]);
}

/** Load plugin code before entering any native read or write transaction. */
export async function preparePluginStateOperation(input: PluginStateOperationInput): Promise<void> {
  if ("deleteKeys" in input) {
    return;
  }
  const key = operationHandlerKey(input);
  if (operationHandlers.has(key)) {
    return;
  }
  const { loadValidatedPublicSurfaceModule } = await import("../plugins/public-surface-loader.js");
  const loaded = loadValidatedPublicSurfaceModule({
    ...input.module,
    surfaceLabel: "plugin state operation",
    capturedSource: true,
  });
  const handler: unknown = Reflect.get(loaded, input.exportName);
  if (typeof handler !== "function") {
    throw new Error("Plugin state operation module must export a synchronous handler");
  }
  operationHandlers.set(
    key,
    // SAFETY: The registered plugin owns its operation input/output contract; runtime enforces sync settlement.
    handler as PluginStateOperationHandler<PluginStateOperationDefinitions>,
  );
}

export function executePluginStateCommand<Key extends keyof PluginStateWriteOperations>(
  command: { type: Key; input: PluginStateWriteOperations[Key]["input"] },
  options: OpenClawStateDatabaseOptions & { path: string },
  openDatabase: () => OpenClawStateDatabase,
  hasRetainedDatabase: boolean,
): PluginStateWriteOperations[Key]["output"];
export function executePluginStateCommand(
  command: SqliteWorkerCommand<PluginStateWriteOperations>,
  options: OpenClawStateDatabaseOptions & { path: string },
  openDatabase: () => OpenClawStateDatabase,
  hasRetainedDatabase: boolean,
): PluginStateWriteOperations[keyof PluginStateWriteOperations]["output"] {
  const description = pluginStateWorkerOperations[command.type];
  const submitted = preparePluginStateReceiptInput(command);
  // Initial grants may wait for the host, so request them before taking the writer.
  // Commit grants still recheck session authority inside the transaction.
  const admit = (stage: "transaction" | "commit") =>
    requestSessionEntriesCurrentAdmission(command.input?.sessionEntryCurrentSources, {
      stage,
      facts: undefined,
    });
  const failure = (error: unknown) =>
    err(
      capturePluginStateWorkerFailure(
        wrapPluginStateError(
          error,
          description.operation,
          description.code,
          description.message,
          options.path,
        ),
      ),
    );
  if (command.type === "pluginState.loadNamespace") {
    try {
      return ok(
        withPluginStateDatabaseReadOnly(
          description.operation,
          (store) => loadPluginStateNamespaceRows(store, command.input),
          options,
        ),
      );
    } catch (error) {
      return failure(error);
    }
  }
  if (command.type === "pluginState.executeOperation") {
    try {
      const operationInput = command.input;
      const handler: PluginStateOperationHandler<PluginStateOperationDefinitions> | undefined =
        "deleteKeys" in operationInput
          ? (_command, tx) => {
              for (const key of operationInput.deleteKeys) {
                for (const index of operationInput.writeStores) {
                  tx.delete(index, key);
                }
              }
            }
          : operationHandlers.get(operationHandlerKey(operationInput));
      if (!handler) {
        throw new Error("Plugin state operation was not prepared");
      }
      if (command.input.writeStores.length === 0) {
        const run = (store: PluginStateDatabase | undefined) => {
          let emptyShortcut = false;
          const result = executePluginStateOperation(
            store,
            command.input,
            (input, tx) => {
              const shortcut = command.input.ifEmpty;
              emptyShortcut = shortcut !== undefined && tx.entries(shortcut.store).length === 0;
              return emptyShortcut ? shortcut!.value : handler(input, tx);
            },
            options.path,
            getDatabaseEngineInput("state") !== undefined,
          );
          return emptyShortcut ? { ...result, emptyShortcut: true as const } : result;
        };
        if (command.input.namespaceSnapshots) {
          return ok(run(undefined));
        }
        const result = withPluginStateDatabaseReadOnly(
          "lookup",
          (store) => runSqliteReadSnapshotSync(store.db, () => run(store)),
          options,
        );
        if (!result) {
          throw new Error("Plugin state operation source is no longer available");
        }
        return ok(result);
      }
      const database = openDatabase();
      admit("transaction");
      return ok(
        runOpenClawStateWriteTransaction(
          (store) => {
            const result = withPluginStateWorkerReceipt(
              store.db,
              submitted,
              () => executePluginStateOperation(store, command.input, handler),
              (): PluginStateOperationCommit => ({
                pluginStateOperation: {
                  receiptId: command.input.receiptId,
                },
              }),
            );
            admit("commit");
            return result;
          },
          { ...options, database },
        ),
      );
    } catch (error) {
      return failure(error);
    }
  }
  if (command.type === "pluginState.clearRuntimeHealth") {
    try {
      // An absent health mirror must not open or upgrade a native-only state database.
      // A positive observation still rereads current rows inside the write transaction.
      const present = withPluginStateDatabaseReadOnly(
        "entries",
        (store) => hasRuntimeHealthEntriesToClear(store, command.input),
        options,
      );
      if (!present) {
        return ok(undefined);
      }
    } catch (error) {
      return failure(error);
    }
  }
  let database: OpenClawStateDatabase;
  try {
    database = openDatabase();
  } catch (error) {
    return err(
      capturePluginStateWorkerFailure(
        wrapPluginStateError(
          error,
          description.operation,
          hasRetainedDatabase ? description.code : "PLUGIN_STATE_OPEN_FAILED",
          hasRetainedDatabase ? description.message : "Failed to open the plugin state database.",
          options.path,
        ),
      ),
    );
  }
  try {
    if (command.type === "pluginState.observe" && isPostgresSqlConnection(database.db)) {
      // Observe has no postimage. Keep its authority checks and identity, while letting
      // PostgreSQL read the committed row without taking the shared advisory writer lock.
      admit("transaction");
      return ok(
        runSqliteReadSnapshotSync(database.db, () => {
          const source = captureOpenClawStateDatabaseReadAdmission(database.path);
          source.assertCurrent();
          const result = observePluginStateEntry(database, command.input, source.identity.key);
          source.assertCurrent();
          admit("commit");
          return result;
        }),
      );
    }
    if (command.type === "pluginState.replaceEntry") {
      // Replacing an approval first revokes its predecessor, even if registration fails.
      admit("transaction");
      runOpenClawStateWriteTransaction(
        (store) => {
          withPluginStateWorkerReceipt(store.db, submitted, () =>
            deletePluginStateEntry(store.db, command.input),
          );
          admit("commit");
        },
        { ...options, database },
      );
    }
    admit("transaction");
    return ok(
      runOpenClawStateWriteTransaction(
        (store) => {
          const result = withPluginStateWorkerReceipt(store.db, submitted, () => {
            switch (command.type) {
              case "pluginState.appendJournal":
                return registerPluginStateSequencedJournalEntryInDatabase(store, command.input);
              case "pluginState.observe":
                return observePluginStateEntry(
                  store,
                  command.input,
                  captureOpenClawStateDatabaseReadAdmission(store.path).identity.key,
                );
              case "pluginState.compareUpdate":
              case "pluginState.compareDelete":
                return compareAndApplyPluginStateEntry(
                  store,
                  command.input,
                  captureOpenClawStateDatabaseReadAdmission(store.path).identity.key,
                );
              case "pluginState.moveEntries":
                return movePluginStateEntries(store, command.input);
              case "pluginState.register":
              case "pluginState.replaceEntry":
                return registerPluginStateEntry(store, command.input);
              case "pluginState.replace":
                return replacePluginStateNamespace(store, command.input);
              case "pluginState.registerIfAbsent":
                return registerPluginStateEntryIfAbsent(store, command.input);
              case "pluginState.deleteIfEqual":
                return deletePluginStateEntryIfEqual(store, command.input);
              case "pluginState.consume":
                return consumePluginStateEntry(store, command.input);
              case "pluginState.delete":
                return deletePluginStateEntry(store.db, command.input) > 0;
              case "pluginState.clear":
                return clearPluginStateNamespace(store.db, command.input);
              case "pluginState.clearRuntimeHealth":
                return clearRuntimeHealthEntries(store, command.input);
              default:
                throw new Error("Plugin-state read command entered its write path");
            }
          });
          admit("commit");
          return result;
        },
        { ...options, database },
      ),
    );
  } catch (error) {
    return failure(error);
  }
}
