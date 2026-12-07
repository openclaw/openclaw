import "../../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  capturePostgresBackupInWorker,
  preparePostgresRestoreInWorker,
} from "../../snapshot/database-backup.operations.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { readConfigMachineState } from "../../state/config-machine-state.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createUpdateRun } from "../update-run-ledger.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { withDatabaseEngineSelection } from "./context.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;

describe.skipIf(!connection)("PostgreSQL update rollback of update history", () => {
  const database = `history_restore_${randomUUID().replaceAll("-", "")}`;
  const databaseUrl = connection ? new URL(connection) : undefined;
  if (databaseUrl) {
    databaseUrl.pathname = `/${database}`;
  }
  const client = new Client({ connectionString: databaseUrl?.href });
  const admin = new Client({ connectionString: connection });
  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    await client.connect();
    await client.query(
      "CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector",
    );
  });
  afterAll(async () => {
    try {
      await client.end();
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  it("restores a state that never recorded an update and refuses drifted history", async () => {
    if (!databaseUrl) {
      throw new Error("PostgreSQL conformance connection is required");
    }
    const config = {
      plugins: { enabled: false },
      database: { engine: "postgres" as const, postgres: { connection: databaseUrl.href } },
    };
    const selection = {
      effectiveEngines: resolveDatabaseFamilyEngines(config),
      postgres: { connection: databaseUrl.href, schemaPrefix: "history_restore" },
    };
    await withOpenClawTestState({ label: "history-postgres-restore" }, async (state) => {
      await state.writeConfig(config);
      await withDatabaseEngineSelection(selection, async () => {
        const sourcePath = resolveOpenClawStateSqlitePath(state.env);
        const opened = new Set([sourcePath]);
        const admitted = <T>(run: () => T) => withEngineStoreAdmission(run);
        const historyTables = async (namespace: string) =>
          (
            await client.query(
              "SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename = 'update_runs'",
              [namespace],
            )
          ).rows;
        try {
          const facts = admitted(() =>
            getPostgresPhysicalFacts(openOpenClawStateDatabase({ env: state.env }).db),
          );
          if (!facts) {
            throw new Error("Fixture did not open the canonical PostgreSQL state owner");
          }
          admitted(() =>
            writeConfigMachineState(
              "history.fixture",
              { written: "before-capture" },
              { env: state.env },
            ),
          );
          await closeOpenClawStateDatabaseByPathAsync(sourcePath);
          // Update history is created on first use; this installation never recorded a run.
          expect(await historyTables(facts.namespace)).toEqual([]);
          const directory = state.path("capture");
          const manifest = await capturePostgresBackupInWorker({
            sourcePath,
            directory,
            config,
            profile: "exact",
            assertCurrent() {},
          });
          const restore = async (name: string) => {
            const anchorPath = state.path(name, "state", "openclaw.sqlite");
            await fs.mkdir(path.dirname(anchorPath), { recursive: true, mode: 0o700 });
            opened.add(anchorPath);
            return {
              anchorPath,
              result: await preparePostgresRestoreInWorker({
                directory,
                anchorPath,
                config,
                profile: "exact",
                expectedSource: manifest.source,
                preserveUpdateHistory: true,
                assertCurrent() {},
              }),
            };
          };

          const restored = await restore("restored");
          const options = { env: state.env, path: restored.anchorPath };
          expect(
            admitted(() => getPostgresPhysicalFacts(openOpenClawStateDatabase(options).db))
              ?.namespace,
          ).toBe(restored.result.namespace);
          expect(admitted(() => readConfigMachineState("history.fixture", options))).toEqual({
            written: "before-capture",
          });
          expect(await historyTables(restored.result.namespace)).toEqual([]);
          await closeOpenClawStateDatabaseByPathAsync(restored.anchorPath);

          // History that exists but no longer matches its contract still refuses the rollback.
          admitted(() => createUpdateRun({ trigger: "cli" }, { env: state.env }));
          await closeOpenClawStateDatabaseByPathAsync(sourcePath);
          await client.query(`ALTER TABLE "${facts.namespace}".update_runs ADD COLUMN drift TEXT`);
          await expect(restore("drifted")).rejects.toThrow(
            "PostgreSQL catalog differs from its generated contract",
          );
        } finally {
          for (const pathname of opened) {
            await closeOpenClawStateDatabaseByPathAsync(pathname);
          }
        }
      });
    });
  });
});
