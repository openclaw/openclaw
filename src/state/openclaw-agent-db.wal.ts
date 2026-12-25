import fs from "node:fs";
import { createSessionWorkerExecutionSource } from "../config/sessions/session-worker-execution-source.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { flushLargeSqliteWal } from "../infra/sqlite-wal-flush.js";
import { registerSqliteWalWorkerMaintenance } from "../infra/sqlite-wal-write-admission.js";
import { EMERGENCY_SQLITE_WAL_BYTES } from "../infra/sqlite-wal.js";
import { createDeferredCore } from "../shared/deferred.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "./agent-database-admission-error.js";
import { retainAgentDatabase } from "./openclaw-agent-db-borrower.js";
import type { OpenClawAgentDatabase } from "./openclaw-agent-db-contract.js";
import {
  findOpenClawAgentDatabaseIdentity,
  readOpenClawAgentDatabaseIdentity,
} from "./openclaw-agent-db-identity.js";
import { agentDatabaseLifecycle } from "./openclaw-agent-db-lifecycle.js";
import { registerOpenClawAgentDatabaseAsyncResource } from "./openclaw-agent-db-resources.js";
import { runOpenClawAgentWorkerWrite } from "./openclaw-agent-write-admission.js";

async function readWalFileBytes(databasePath: string): Promise<number> {
  try {
    return (await fs.promises.stat(`${databasePath}-wal`)).size;
  } catch {
    return 0;
  }
}

export async function flushAgentDatabaseWal(
  agentId: string,
  pathname: string,
  db: OpenClawAgentDatabase["db"],
  admit: () => Promise<boolean>,
): Promise<void> {
  const owner = findOpenClawAgentDatabaseIdentity({ db });
  if (!owner) {
    return;
  }
  const expected = { key: `file:${owner.identity}`, birthtime: owner.birthtime };
  await flushLargeSqliteWal(pathname, expected, async () => {
    if (!(await admit()) || !db.isOpen) {
      return undefined;
    }
    const copied = createDeferredCore();
    const release = retainAgentDatabase(db);
    let unregister: () => void;
    try {
      unregister = registerOpenClawAgentDatabaseAsyncResource({
        agentId,
        path: pathname,
        revoke() {},
        close: () => copied.promise,
      });
    } catch (error) {
      release();
      if (error instanceof AgentDatabaseExecutionAdmissionClosedError) {
        return undefined;
      }
      throw error;
    }
    return () => {
      copied.resolve();
      unregister();
      release();
    };
  });
}

export function registerOpenClawAgentWalMaintenance(
  database: OpenClawAgentDatabase,
  env: NodeJS.ProcessEnv,
): void {
  if (isPostgresSqlConnection(database.db)) {
    return;
  }
  const options = { agentId: database.agentId, path: database.path, env };
  const identity = readOpenClawAgentDatabaseIdentity(database);
  const expectedIdentity = {
    kind: "file" as const,
    physicalIdentity: identity.identity,
    birthtime: identity.birthtime,
    nativeLocation: identity.filename,
  };
  const controller = new AbortController();
  let pending: Promise<unknown> | undefined;
  let unregister: (() => void) | undefined;
  const cancel = () => {
    controller.abort();
  };
  const assertCurrent = () => {
    controller.signal.throwIfAborted();
    if (agentDatabaseLifecycle.databases.get(database.path) !== database || !database.db.isOpen) {
      throw new Error("Agent WAL maintenance owner changed");
    }
  };
  registerSqliteWalWorkerMaintenance(
    database.db,
    async (request) => {
      if (controller.signal.aborted) {
        return undefined;
      }
      const release = retainAgentDatabase(database.db);
      try {
        const emergencyWalPressure =
          (request.checkpoint?.health.walBytes ?? 0) >= EMERGENCY_SQLITE_WAL_BYTES ||
          (await readWalFileBytes(database.path)) >= EMERGENCY_SQLITE_WAL_BYTES;
        if (controller.signal.aborted) {
          return undefined;
        }
        const active = runOpenClawAgentWorkerWrite(
          options,
          async () => {
            assertCurrent();
            unregister = registerOpenClawAgentDatabaseAsyncResource({
              ...options,
              revoke: cancel,
              async close() {
                cancel();
                await pending?.catch(() => {});
              },
            });
            const { captureOpenClawAgentDatabaseExecution } =
              await import("./openclaw-agent-execution.js");
            assertCurrent();
            const execution = captureOpenClawAgentDatabaseExecution(options, { expectedIdentity });
            try {
              const result = await execution.runExisting(
                createSessionWorkerExecutionSource(
                  assertCurrent,
                  "Agent WAL maintenance authority expired",
                ),
                (worker) =>
                  worker.execute({
                    type: "database.walMaintenance",
                    input: emergencyWalPressure ? { ...request, emergency: true } : request,
                  }),
              );
              assertCurrent();
              execution.assertCurrent();
              return result;
            } finally {
              await execution.release();
            }
          },
          undefined,
          controller.signal,
          emergencyWalPressure ? undefined : "background",
        );
        pending = active;
        return await active;
      } finally {
        release();
        pending = undefined;
        unregister?.();
        unregister = undefined;
      }
    },
    cancel,
  );
}
