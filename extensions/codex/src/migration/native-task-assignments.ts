import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { z } from "zod";
import { readCodexNativeSubagentRunId } from "../app-server/native-subagent-assignment.js";
import {
  codexNativeSubagentHistoryConnectionFingerprint,
  readCodexNativeSubagentHistoryOwner,
} from "../app-server/native-subagent-history-owner.js";
import {
  readNativePendingAssignments,
  type CodexNativeSubagentPendingAssignment,
} from "../app-server/native-subagent-pending-assignments.js";
import {
  CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
  CODEX_APP_SERVER_BINDING_NAMESPACE,
} from "../app-server/session-binding-meta.js";
import type { StoredCodexAppServerBinding } from "../app-server/session-binding-record.js";

const loadSessionBindingRecord = createLazyRuntimeModule(
  () => import("../app-server/session-binding-record.js"),
);
const loadSqliteRuntime = createLazyRuntimeModule(async () => {
  const {
    withSqliteReadOnlyInspection,
    executeSqliteQuerySync,
    getNodeSqliteKysely,
    openNodeSqliteDatabase,
    resolveExistingSqliteFileUri,
    runSqliteImmediateTransactionSync,
  } = await import("openclaw/plugin-sdk/sqlite-runtime");
  return {
    withSqliteReadOnlyInspection,
    executeSqliteQuerySync,
    getNodeSqliteKysely,
    openNodeSqliteDatabase,
    resolveExistingSqliteFileUri,
    runSqliteImmediateTransactionSync,
  };
});

type Params = Parameters<PluginDoctorStateMigration["migrateLegacyState"]>[0];
type AssignmentSessionStore = Pick<
  typeof import("openclaw/plugin-sdk/session-store-runtime"),
  "getSessionEntry" | "resolveStorePath"
>;
type LegacyTask = {
  task_id: string;
  runtime: string;
  task_kind: string | null;
  run_id: string | null;
  agent_id: string | null;
  requester_session_key: string | null;
  owner_key: string;
  scope_kind: string;
  status: string;
  delivery_status: string;
  ended_at: number | null;
  terminal_summary: string | null;
  error: string | null;
  detail_json: string | null;
};
type LegacyDatabase = {
  task_runs: LegacyTask;
  plugin_state_entries: {
    plugin_id: string;
    namespace: string;
    entry_key: string;
    value_json: string;
    expires_at: number | null;
  };
};
const importSchema = z
  .object({ version: z.literal(1), taskIds: z.array(z.string().min(1)) })
  .strict();
const detailSchema = z.object({ nativeTurnId: z.string().trim().min(1).optional() });
const taskColumns = [
  "task_id",
  "runtime",
  "task_kind",
  "run_id",
  "agent_id",
  "requester_session_key",
  "owner_key",
  "scope_kind",
  "status",
  "delivery_status",
  "ended_at",
  "terminal_summary",
  "error",
  "detail_json",
] as const;

class UnbindableRequesterError extends Error {}

function isTerminal(task: LegacyTask) {
  return task.status === "succeeded" || task.status === "failed" || task.status === "cancelled";
}

function databasePath(params: Pick<Params, "stateDir">) {
  return path.join(params.stateDir, "state", "openclaw.sqlite");
}

const missingOwnerMessage =
  "missing original requester session, lifecycle and connection facts (nativeHistory); inspect the original child in its native Codex account, or restore the pre-upgrade backup with its matching OpenClaw version to finish delivery";

function taskIdentity(task: LegacyTask) {
  try {
    const owner = readCodexNativeSubagentHistoryOwner(
      task.detail_json ? JSON.parse(task.detail_json) : {},
    );
    return task.agent_id && task.requester_session_key && owner
      ? {
          kind: "session" as const,
          agentId: task.agent_id,
          sessionKey: task.requester_session_key,
          sessionId: owner.sessionId,
        }
      : undefined;
  } catch {
    return undefined;
  }
}

async function inspect(params: Params) {
  const source = databasePath(params);
  try {
    await fs.access(source);
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
  const { bindingStoreKey, readStoredCodexAppServerBinding } = await loadSessionBindingRecord();
  const { withSqliteReadOnlyInspection } = await loadSqliteRuntime();
  const { executeSqliteQuerySync, getNodeSqliteKysely, tableExists } =
    await import("openclaw/plugin-sdk/sqlite-worker-runtime");
  return await withSqliteReadOnlyInspection(source, (db) => {
    if (!tableExists(db, "task_runs") || !tableExists(db, "plugin_state_entries")) {
      return [];
    }
    const sql = getNodeSqliteKysely<LegacyDatabase>(db);
    const rows = executeSqliteQuerySync(
      db,
      sql
        .selectFrom("task_runs")
        .select(taskColumns)
        .select((eb) =>
          eb
            .selectFrom("task_runs as all_runs")
            .select((count) => count.fn.countAll<number>().as("count"))
            .whereRef("all_runs.run_id", "=", "task_runs.run_id")
            .where("all_runs.runtime", "=", "subagent")
            .where("all_runs.task_kind", "=", "codex-native")
            .as("run_count"),
        )
        .where("runtime", "=", "subagent")
        .where("task_kind", "=", "codex-native")
        .where("delivery_status", "!=", "delivered")
        .where((eb) =>
          eb.or([
            eb("status", "in", ["queued", "running"]),
            eb("delivery_status", "=", "pending"),
            eb.and([
              eb("delivery_status", "=", "not_applicable"),
              eb("ended_at", ">=", Date.now() - 60_000),
            ]),
          ]),
        ),
    ).rows;
    const rowKeys = rows.map((row) => {
      const identity = taskIdentity(row);
      return {
        row,
        key: identity ? bindingStoreKey(identity) : undefined,
      };
    });
    const uniqueKeys = [...new Set(rowKeys.flatMap(({ key }) => (key !== undefined ? [key] : [])))];
    const bindingsByKey = new Map<string, string>();
    const now = Date.now();
    const bindingLookupChunkSize = 500;
    for (let index = 0; index < uniqueKeys.length; index += bindingLookupChunkSize) {
      const keyChunk = uniqueKeys.slice(index, index + bindingLookupChunkSize);
      const bindingRows = executeSqliteQuerySync(
        db,
        sql
          .selectFrom("plugin_state_entries")
          .select(["entry_key", "value_json"])
          .where("plugin_id", "=", "codex")
          .where("namespace", "=", CODEX_APP_SERVER_BINDING_NAMESPACE)
          .where("entry_key", "in", keyChunk)
          .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)])),
      ).rows;
      for (const bindingRow of bindingRows) {
        if (!bindingsByKey.has(bindingRow.entry_key)) {
          bindingsByKey.set(bindingRow.entry_key, bindingRow.value_json);
        }
      }
    }
    return rowKeys
      .filter(({ row, key }) => {
        if (key === undefined) {
          return true;
        }
        const valueJson = bindingsByKey.get(key);
        try {
          const stored =
            valueJson !== undefined
              ? readStoredCodexAppServerBinding(JSON.parse(valueJson))
              : undefined;
          const imported = importSchema.safeParse(stored?.nativeSubagentTaskImport);
          return !imported.success || !imported.data.taskIds.includes(row.task_id);
        } catch {
          return true;
        }
      })
      .map(({ row }) => row);
  });
}

function prepareAssignment(
  task: LegacyTask,
  stored: StoredCodexAppServerBinding | undefined,
  params: Params,
  { getSessionEntry, resolveStorePath }: AssignmentSessionStore,
) {
  const identity = taskIdentity(task);
  const native = readCodexNativeSubagentRunId(task.run_id ?? undefined);
  const detail: unknown = task.detail_json ? JSON.parse(task.detail_json) : {};
  const owner = readCodexNativeSubagentHistoryOwner(detail);
  if (!owner) {
    throw new Error(missingOwnerMessage);
  }
  const nativeTurnId = detailSchema.parse(detail).nativeTurnId ?? native?.turnId;
  if (
    !identity ||
    !native ||
    !task.run_id ||
    task.scope_kind !== "session" ||
    task.owner_key !== identity.sessionKey
  ) {
    throw new Error(
      "Task requester ownership or native locator is invalid; inspect the original child in its native Codex account",
    );
  }
  if (!stored) {
    throw new UnbindableRequesterError(
      "original requester binding is unavailable; inspect the child in its native Codex account",
    );
  }
  if (stored.state !== "active") {
    throw new UnbindableRequesterError(
      "original requester binding was cleared; inspect the child in its native Codex account",
    );
  }
  if (stored.binding.pendingSupervisionBranch) {
    throw new Error(
      "current requester binding is unavailable; reconnect the original requester and run openclaw doctor --fix",
    );
  }
  const session = getSessionEntry({
    agentId: identity.agentId,
    sessionKey: identity.sessionKey,
    env: params.env,
    storePath: resolveStorePath(params.config.session?.store, {
      agentId: identity.agentId,
      env: params.env,
    }),
    readConsistency: "latest",
  });
  if (
    !session ||
    session.sessionId !== owner.sessionId ||
    stored.sessionId !== owner.sessionId ||
    session.lifecycleRevision !== owner.lifecycleRevision ||
    (session.agentHarnessId !== undefined && session.agentHarnessId !== "codex") ||
    codexNativeSubagentHistoryConnectionFingerprint(stored.binding) !== owner.connectionFingerprint
  ) {
    throw new UnbindableRequesterError(
      "requester session, lifecycle, or connection ownership no longer matches; inspect the original child in its native Codex account",
    );
  }
  const assignment: CodexNativeSubagentPendingAssignment = {
    runId: task.run_id,
    childThreadId: native.threadId,
    ...(nativeTurnId ? { nativeTurnId } : {}),
    nativeParentThreadId: owner.parentThreadId,
    owner,
    ...((task.status === "succeeded" || task.status === "failed" || task.status === "cancelled") &&
    task.terminal_summary
      ? {
          recordedCompletion: {
            childThreadId: native.threadId,
            status: task.status,
            statusLabel: "recorded_task_result" as const,
            result: task.terminal_summary,
            ...(task.ended_at !== null ? { completedAt: task.ended_at } : {}),
          },
        }
      : {}),
  };
  return assignment;
}

async function settleHistoricalDelivery(
  task: LegacyTask,
  key: string,
  observedBinding: unknown,
  params: Params,
  sessionStore: AssignmentSessionStore,
) {
  const {
    executeSqliteQuerySync,
    getNodeSqliteKysely,
    openNodeSqliteDatabase,
    resolveExistingSqliteFileUri,
    runSqliteImmediateTransactionSync,
  } = await loadSqliteRuntime();
  const { readStoredCodexAppServerBinding } = await loadSessionBindingRecord();
  const db = openNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath(params)));
  try {
    const sql = getNodeSqliteKysely<LegacyDatabase>(db);
    runSqliteImmediateTransactionSync(db, () => {
      const current = executeSqliteQuerySync(
        db,
        sql.selectFrom("task_runs").select(taskColumns).where("task_id", "=", task.task_id),
      ).rows[0];
      const count = executeSqliteQuerySync(
        db,
        sql
          .selectFrom("task_runs")
          .select((eb) => eb.fn.countAll<number>().as("count"))
          .where("runtime", "=", "subagent")
          .where("task_kind", "=", "codex-native")
          .where("run_id", "=", task.run_id),
      ).rows[0]?.count;
      const binding = executeSqliteQuerySync(
        db,
        sql
          .selectFrom("plugin_state_entries")
          .select("value_json")
          .where("plugin_id", "=", "codex")
          .where("namespace", "=", CODEX_APP_SERVER_BINDING_NAMESPACE)
          .where("entry_key", "=", key)
          .where((eb) => eb.or([eb("expires_at", "is", null), eb("expires_at", ">", Date.now())])),
      ).rows[0];
      const value: unknown = binding ? JSON.parse(binding.value_json) : undefined;
      if (
        !taskColumns.every((column) => current?.[column] === task[column]) ||
        count !== 1 ||
        !isDeepStrictEqual(value, observedBinding)
      ) {
        throw new Error(
          "Task or binding changed during settlement; run openclaw doctor --fix again",
        );
      }
      let reason: string;
      try {
        prepareAssignment(task, readStoredCodexAppServerBinding(value), params, sessionStore);
        throw new Error(
          "requester became available during settlement; run openclaw doctor --fix again",
        );
      } catch (error) {
        if (!(error instanceof UnbindableRequesterError)) {
          throw error;
        }
        reason = `Undeliverable historical delivery: ${error.message}`;
      }
      executeSqliteQuerySync(
        db,
        sql
          .updateTable("task_runs")
          .set({
            delivery_status: "failed",
            error: task.error ? `${task.error}\n${reason}` : reason,
          })
          .where("task_id", "=", task.task_id),
      );
    });
  } finally {
    db.close();
  }
}

export const codexNativeTaskAssignmentMigration = {
  id: "codex-native-task-assignments",
  label: "Codex native pending assignments",
  sqliteOnly: { family: "state" },
  collectBackupResources: (params) => [{ path: databasePath(params), kind: "sqlite" }],
  async detectLegacyState(params) {
    return (await inspect(params)).length > 0
      ? { preview: ["- Preserve native Codex child recovery before retiring Tasks"] }
      : null;
  },
  async migrateLegacyState(params) {
    const rows = await inspect(params);
    const warnings: string[] = [];
    if (rows.length === 0) {
      return { changes: [], warnings };
    }
    const { bindingStoreKey, readStoredCodexAppServerBinding } = await loadSessionBindingRecord();
    const { getSessionEntry, resolveStorePath } =
      await import("openclaw/plugin-sdk/session-store-runtime");
    const sessionStore: AssignmentSessionStore = { getSessionEntry, resolveStorePath };
    let imported = 0;
    let settled = 0;
    const store = params.context.openPluginStateKeyedStore<StoredCodexAppServerBinding>({
      namespace: CODEX_APP_SERVER_BINDING_NAMESPACE,
      maxEntries: CODEX_APP_SERVER_BINDING_MAX_ENTRIES,
      overflowPolicy: "reject-new",
      env: params.env,
    });
    for (const task of rows) {
      try {
        const identity = taskIdentity(task);
        if (!identity) {
          throw new Error(missingOwnerMessage);
        }
        if (!store.observe || !store.compareAndApply || !store.withCurrent) {
          throw new Error(
            "current requester identity or atomic binding storage is unavailable; run openclaw doctor --fix with the current version",
          );
        }
        if (task.run_count !== 1) {
          throw new Error(
            "duplicate native assignment identity; inspect the retained Task records before repairing them",
          );
        }
        const key = bindingStoreKey(identity);
        const observed = await store.observe(key);
        const stored = readStoredCodexAppServerBinding(observed.value);
        if (observed.value !== undefined && !stored) {
          throw new Error("original requester binding is invalid; inspect the retained binding");
        }
        const marker =
          stored?.nativeSubagentTaskImport === undefined
            ? { version: 1 as const, taskIds: [] }
            : importSchema.parse(stored.nativeSubagentTaskImport);
        if (marker.taskIds.includes(task.task_id)) {
          continue;
        }
        let assignment: CodexNativeSubagentPendingAssignment;
        try {
          assignment = prepareAssignment(task, stored, params, sessionStore);
        } catch (error) {
          if (
            !(error instanceof UnbindableRequesterError) ||
            !isTerminal(task) ||
            task.delivery_status !== "pending"
          ) {
            throw error;
          }
          await settleHistoricalDelivery(task, key, observed.value, params, sessionStore);
          settled += 1;
          continue;
        }
        if (stored?.state !== "active" || observed.value?.state !== "active") {
          continue;
        }
        const assignments =
          readNativePendingAssignments(stored.nativeSubagentAssignments)?.assignments ?? [];
        const existing = assignments.find((value) => value.runId === assignment.runId);
        if (existing && !isDeepStrictEqual(existing, assignment)) {
          throw new Error(
            "a newer binding assignment already owns this result; preserve both records for inspection",
          );
        }
        const next: StoredCodexAppServerBinding = {
          ...stored,
          ...observed.value,
          nativeSubagentAssignments: {
            version: 1,
            assignments: existing ? assignments : [...assignments, assignment],
          },
          nativeSubagentTaskImport: { version: 1, taskIds: [...marker.taskIds, task.task_id] },
        };
        const writer = store.withCurrent({
          assertCurrent: () => {
            prepareAssignment(task, stored, params, sessionStore);
          },
        });
        const result = await writer.compareAndApply(key, observed.comparison, {
          operation: "update",
          action: "set",
          value: next,
        });
        if (result.status === "conflict") {
          throw new Error("binding changed during import; run openclaw doctor --fix again");
        }
        imported += 1;
      } catch (error) {
        warnings.push(
          `Native Codex task ${task.task_id} (${task.run_id ?? "unknown child"}) was preserved without migration: ${String(error)}`,
        );
      }
    }
    return {
      changes: [
        ...(imported
          ? [`Preserved ${imported} native Codex assignment(s) in their existing parent bindings`]
          : []),
        ...(settled
          ? [
              `Settled ${settled} native Codex task(s) as undeliverable historical delivery; retained original results and ownership for inspection`,
            ]
          : []),
      ],
      warnings,
      ...(warnings.length ? { warningDisposition: "recoverable" as const } : {}),
    };
  },
} satisfies PluginDoctorStateMigration;
