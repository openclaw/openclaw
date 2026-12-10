import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  assertEngineStoreExecutionAllowed,
  installDatabaseProcessRole,
  withEngineStoreAdmission,
} from "../infra/database-engine/admission-scope.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { withPostgresConnection } from "../infra/database-engine/postgres-store-metadata.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { dropPostgresTestSchemas } from "../infra/postgres-sync/schema-cleanup.test-support.js";
import * as pluginLoaderRuntime from "../plugins/loader-runtime-load.js";
import { resolvePluginMetadataSnapshotAsync } from "../plugins/plugin-metadata-snapshot.js";
import * as migrationReadiness from "../plugins/plugin-state-migration-readiness.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { closeStateDatabaseForTest } from "../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveAgentDir } from "./agent-scope.js";
import {
  getPreparedModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";
import { closePreparedModelRuntimeSnapshots } from "./prepared-model-runtime.lifecycle.js";
import { loadAgentRuntimePluginRegistryHandle } from "./runtime-plugins.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;

it.skipIf(!connection)(
  "publishes a cold agent model runtime snapshot through real async PostgreSQL admission",
  async () => {
    installDatabaseProcessRole("gateway");
    expect(() => assertEngineStoreExecutionAllowed()).toThrow("must run in a worker");
    const schemaPrefix = `prep_cold_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const database = {
      families: { state: { engine: "postgres" as const } },
      postgres: { connection: connection!, schemaPrefix },
    };

    await withPostgresConnection(database.postgres, async (client) => {
      const asyncLoadSpy = vi.spyOn(pluginLoaderRuntime, "loadOpenClawPluginsAsync");
      const asyncReadinessSpy = vi.spyOn(
        migrationReadiness,
        "readPluginStateMigrationReadinessAsync",
      );
      const syncReadinessSpy = vi.spyOn(migrationReadiness, "readPluginStateMigrationReadiness");
      try {
        await withDatabaseEngineSelection(
          {
            effectiveEngines: resolveDatabaseFamilyEngines({ database }),
            postgres: database.postgres,
          },
          () =>
            withOpenClawTestState({ label: "prepared-cold-admission-postgres" }, async (state) => {
              const mainWorkspaceDir = path.join(state.root, "workspace-main");
              const coachWorkspaceDir = path.join(state.root, "workspace-coach");
              await fs.mkdir(mainWorkspaceDir, { recursive: true });
              await fs.mkdir(coachWorkspaceDir, { recursive: true });
              const mainWorkspace = await fs.realpath(mainWorkspaceDir);
              const coachWorkspace = await fs.realpath(coachWorkspaceDir);

              const config: OpenClawConfig = {
                database,
                plugins: { allow: [], slots: { memory: "none" } },
                models: {
                  providers: {
                    "proof-broker": {
                      baseUrl: "http://127.0.0.1:1/v1",
                      apiKey: "synthetic-proof-key",
                      api: "openai-completions",
                      models: [
                        {
                          id: "openai/gpt-5.4-proof",
                          name: "Proof Broker GPT 5.4",
                          reasoning: false,
                          input: ["text"],
                          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                          contextWindow: 128000,
                          maxTokens: 16384,
                        },
                      ],
                    },
                  },
                },
                agents: {
                  ownership: "explicit",
                  defaults: {
                    workspace: mainWorkspace,
                    models: {
                      "proof-broker/openai/gpt-5.4-proof": {},
                    },
                  },
                  entries: {
                    main: { workspace: mainWorkspace },
                    coach: {
                      workspace: coachWorkspace,
                      model: "proof-broker/openai/gpt-5.4-proof",
                    },
                  },
                },
              };

              await state.writeConfig(config);
              withEngineStoreAdmission(() => openOpenClawStateDatabase({ env: state.env }));
              const coachMetadataSnapshot = await resolvePluginMetadataSnapshotAsync({
                config,
                env: state.env,
                workspaceDir: coachWorkspace,
              });

              expect(() =>
                loadAgentRuntimePluginRegistryHandle({
                  config,
                  env: state.env,
                  workspaceDir: coachWorkspace,
                  metadataSnapshot: coachMetadataSnapshot,
                }),
              ).toThrow("must run in a worker");

              await refreshPreparedModelRuntimeSnapshots(config, {
                gatewayLifecycle: true,
                catalogMode: "static",
                allowGatewaySubagentBinding: true,
              });

              expect(asyncLoadSpy.mock.calls.map(([opts]) => opts?.workspaceDir)).toContain(
                coachWorkspace,
              );
              expect(asyncReadinessSpy).toHaveBeenCalled();
              expect(syncReadinessSpy).toHaveBeenCalledTimes(1);

              const snapshot = getPreparedModelRuntimeSnapshot({
                config,
                agentId: "coach",
                agentDir: resolveAgentDir(config, "coach"),
                workspaceDir: coachWorkspace,
                allowGatewaySubagentBinding: true,
              });
              expect(snapshot).toBeDefined();
              expect(snapshot?.agentId).toBe("coach");
              expect(
                snapshot?.modelCatalog.entries.some(
                  (entry) =>
                    entry.provider === "proof-broker" && entry.id === "openai/gpt-5.4-proof",
                ),
              ).toBe(true);
            }),
        );
      } finally {
        vi.restoreAllMocks();
        await closePreparedModelRuntimeSnapshots();
        await closeStateDatabaseForTest();
        await dropPostgresTestSchemas(client, schemaPrefix);
      }
    });
  },
);
