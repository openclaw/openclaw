import type { Client } from "pg";
import { z } from "zod";
import { resolveStateDir } from "../config/paths.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { readBackupEngine } from "../infra/database-engine/physical-store.js";
import { postgresStoreNamespace } from "../infra/database-engine/postgres-schema.js";
import { withPostgresConnection } from "../infra/database-engine/postgres-store-metadata.js";
import { postgresWriterOperation } from "../infra/database-engine/writer-operation.js";
import { assertDatabasePortStartupAllowed } from "../infra/database-port-recovery.js";
import { formatErrorMessageWithCode } from "../infra/errors.js";
import { createGatewayPostgresCustody } from "../infra/gateway-postgres-custody.js";
import { acquireStateDatabaseSchemaLease } from "../infra/gateway-state-owner.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import { openExistingStatePostgresConnection } from "../state/openclaw-state-db-engine.js";
import { readStateSchemaContentVersion } from "../state/openclaw-state-db-schema-version.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  withOpenClawStateStartupMigrationCheckpointDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { readConfigSnapshotForEngineSelection } from "./config-preflight-snapshot.js";

class StatePreparationError extends Error {}

export const prepareDatabaseState = postgresWriterOperation(runPrepareDatabaseState);

async function runPrepareDatabaseState(options: {
  expectedStoreId: string;
  expectedNamespace: string;
}) {
  const expectedStoreId = z.uuid().parse(options.expectedStoreId);
  const expectedNamespace = z
    .string()
    .regex(/^[a-z_][a-z0-9_]*$/u)
    .parse(options.expectedNamespace);
  let phase = "core-configuration";
  try {
    const snapshot = await readConfigSnapshotForEngineSelection();
    const input = getDatabaseEngineInput("state");
    if (!snapshot.valid || !input) {
      throw new StatePreparationError(
        "Shared-state preparation requires valid PostgreSQL configuration.",
      );
    }
    const pathname = resolveOpenClawStateSqlitePath(process.env);
    assertDatabasePortStartupAllowed(resolveStateDir());
    if (
      postgresStoreNamespace(input.schemaPrefix, "state", expectedStoreId) !== expectedNamespace
    ) {
      throw new StatePreparationError(
        "Expected namespace does not match the configured shared-state identity.",
      );
    }
    phase = "schema-custody";
    const acquired = acquireStateDatabaseSchemaLease(pathname, { busyTimeoutMs: 0 });
    const postgres =
      input.reader && input.ownership === "installation" && !input.ownerLock
        ? createGatewayPostgresCustody()
        : undefined;
    const signal = postgres?.signal();
    await using lease = {
      ...acquired,
      assertCurrent() {
        acquired.assertCurrent();
        signal?.throwIfAborted();
      },
      async [Symbol.asyncDispose]() {
        try {
          await closeOpenClawStateDatabaseByPathAsync(pathname);
        } catch {
          throw new StatePreparationError(
            "Shared-state resources did not close; ownership remains retained.",
          );
        }
        await postgres?.release();
        acquired.release();
      },
    };
    lease.assertCurrent();
    phase = "anchor-validation";
    const anchor = readBackupEngine(pathname);
    if (
      anchor.engine !== "postgres" ||
      anchor.storeId !== expectedStoreId ||
      anchor.namespace !== expectedNamespace
    ) {
      throw new StatePreparationError(
        "Shared-state anchor does not match the expected store and namespace.",
      );
    }
    if (postgres) {
      phase = "installation-custody";
      await postgres.acquire();
      lease.assertCurrent();
    }
    phase = "namespace-inspection";
    const namespaceExists = async (client: Client) => {
      const result = await client.query(
        "SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1",
        [expectedNamespace],
      );
      return result.rows.length !== 0;
    };
    const exists = await withPostgresConnection(input, namespaceExists);
    lease.assertCurrent();
    if (!exists) {
      phase = "writable-bootstrap";
      lease.run(() =>
        withOpenClawStateStartupMigrationCheckpointDatabase(() => {}, {
          env: process.env,
          retireOnClose: true,
        }),
      );
    }
    phase = "ready-validation";
    lease.run(() => {
      const reader = openExistingStatePostgresConnection(pathname);
      if (!reader) {
        throw new StatePreparationError("Matching PostgreSQL shared state is unavailable.");
      }
      using readerCustody = {
        database: reader.database,
        [Symbol.dispose]() {
          if (!reader.close()) {
            throw new StatePreparationError("Shared-state reader did not close.");
          }
        },
      };
      const db = readerCustody.database.db;
      const validate = () => {
        lease.assertCurrent();
        if (readStateSchemaContentVersion(db) !== OPENCLAW_STATE_SCHEMA_VERSION) {
          throw new StatePreparationError("Shared state is not ready for this installed version.");
        }
      };
      if (input.reader) {
        db.runTransaction(validate);
      } else {
        validate();
      }
    });
    lease.assertCurrent();
    return {
      ok: true,
      status: exists ? "ready" : "prepared",
      path: pathname,
      storeId: expectedStoreId,
      namespace: expectedNamespace,
      schemaVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    };
  } catch (error) {
    if (error instanceof StatePreparationError) {
      throw error;
    }
    const detail = formatErrorMessageWithCode(error).slice(0, 2048);
    throw new StatePreparationError(`Shared-state preparation ${phase} failed: ${detail}`);
  }
}
