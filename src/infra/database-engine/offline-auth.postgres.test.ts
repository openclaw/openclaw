import "../../commands/models/auth.js";
import "../../commands/models/auth-list.js";
import "../../commands/models/auth-order.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { getEnvironmentData } from "node:worker_threads";
import { Command } from "commander";
import type pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadAuthProfileStoreForRuntimeAsync,
  loadAuthProfileStoreWithoutExternalProfilesAsync,
} from "../../agents/auth-profiles/store-runtime.js";
import { prepareCliDatabaseEngine } from "../../cli/database-engine-selection.js";
import {
  prepareGatewayRunBootstrap,
  reloadTrustedGatewayRunEnvironment,
  selectGatewayRunEnvironment,
} from "../../cli/gateway-cli/pre-bootstrap.js";
import { registerModelsCli } from "../../cli/models-cli.js";
import { ensureConfigReady } from "../../cli/program/config-guard.js";
import { agentsDeleteCommand } from "../../commands/agents.commands.delete.js";
import { assertCronStateSchemaSupportedAsync } from "../../commands/doctor/cron/schema-safety.js";
import { inspectCronOwnerRowsForDoctor } from "../../commands/doctor/cron/store-inventory.js";
import {
  collectStaleConfiguredAuthOrderWarnings,
  maybeRepairStaleConfiguredAuthOrders,
} from "../../commands/doctor/shared/stale-auth-order.js";
import { saveModelProviderApiKey } from "../../commands/models/auth-api-key.js";
import { runStartupConfigPreflight } from "../../commands/startup-config-preflight.js";
import { captureConfigHealthStateStore } from "../../config/io.health-state.js";
import { resetConfigRuntimeState } from "../../config/runtime-snapshot.js";
import { saveCronJobsStore } from "../../cron/store.js";
import { createReloadCronJob } from "../../cron/store.test-support.js";
import { cronStoreKey } from "../../cron/store/key.js";
import {
  inspectCronJobsReadOnly,
  loadCronJobsStoreWithConfigJobsReadOnly,
} from "../../cron/store/read-only.js";
import type { CronStoreFile } from "../../cron/types.js";
import {
  createPluginCache,
  retirePluginCache,
  runOutsidePluginCache,
  withPluginCache,
} from "../../plugins/plugin-cache.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { recordAgentDatabaseAdmissions } from "../../state/agent-database-admission.js";
import {
  withArtifactPreservingStateReads,
  withExistingOpenClawStateDatabaseArtifactPreservingReadOnly,
} from "../../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { installDatabaseProcessRole, withEngineStoreAdmission } from "./admission-scope.js";
import { installDatabaseEngineSelection } from "./context.js";
import { resetDatabaseEngineSelectionForTest } from "./context.test-support.js";
import { withPostgresConnection } from "./postgres-store-metadata.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const password = vi.hoisted(() => vi.fn(async () => "sk-synthetic-offline-cli-key"));
vi.mock("@clack/prompts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clack/prompts")>()),
  password,
}));
// mock-isolation: This offline proof must not send credential-refresh RPCs to a running Gateway.
vi.mock("../../commands/models/auth-refresh.js", () => ({
  refreshRunningGatewayAuthState: async () => "unavailable",
}));

afterEach(async () => {
  await closeStateDatabaseForTest();
  resetConfigRuntimeState();
  resetDatabaseEngineSelectionForTest();
  vi.restoreAllMocks();
});

async function withDatabase(
  label: string,
  run: (client: pg.Client, prefix: string) => Promise<void>,
) {
  const prefix = `${label}_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  await withPostgresConnection(
    { connection: connection!, schemaPrefix: prefix },
    async (client) => {
      try {
        await run(client, prefix);
      } finally {
        await closeStateDatabaseForTest();
        resetDatabaseEngineSelectionForTest();
        const schemas = await client.query<{ nspname: string }>(
          "SELECT nspname FROM pg_namespace WHERE starts_with(nspname, $1)",
          [`${prefix}_`],
        );
        for (const { nspname } of schemas.rows) {
          await client.query(`DROP SCHEMA "${nspname}" CASCADE`);
        }
      }
    },
  );
}

describe.skipIf(!connection)("offline CLI on PostgreSQL", () => {
  it("repairs a stale auth order only for the current PostgreSQL agent owner", async () => {
    await withDatabase("doctor_order", async (client, prefix) => {
      await withOpenClawTestState({ label: "postgres-doctor-order" }, async (state) => {
        installDatabaseProcessRole("cli-oneshot");
        installDatabaseEngineSelection({
          effectiveEngines: resolveDatabaseFamilyEngines({
            database: { engine: "sqlite", families: { agent: { engine: "postgres" } } },
          }),
          postgres: { connection: connection!, schemaPrefix: prefix },
        });
        const databasePath = await state.writeAuthProfiles({
          version: 1,
          profiles: { "fixture:live": { type: "api_key", provider: "fixture", key: "synthetic" } },
        });
        const cfg = { plugins: { enabled: false }, auth: { order: { fixture: ["fixture:gone"] } } };
        const params = { cfg, env: state.env };
        const preview = await collectStaleConfiguredAuthOrderWarnings({
          ...params,
          doctorFixCommand: "openclaw doctor --fix",
        });
        expect(preview.join("\n")).toContain("remove the stale override");
        expect((await maybeRepairStaleConfiguredAuthOrders(params)).config.auth?.order).toEqual({});

        // The anchor and previously admitted owner stay the same; only the server row changes.
        using anchor = openNodeSqliteDatabase(databasePath, { readOnly: true });
        const row = anchor.prepare("SELECT schema FROM openclaw_engine_anchor").get();
        const schema = String(row?.schema).replaceAll('"', '""');
        await client.query(
          `UPDATE "${schema}".schema_meta SET agent_id = 'replacement' WHERE meta_key = 'primary'`,
        );
        const blocked = await maybeRepairStaleConfiguredAuthOrders(params);
        expect(blocked.config).toBe(cfg);
        expect(blocked.warnings?.join("\n")).toContain("Skipped auth.order repair");
      });
    });
  });

  it("cleans stale managed environment only after PostgreSQL auth stores are prepared", async () => {
    await withDatabase("managed_env", async (_client, prefix) => {
      const referenced = "OPENCLAW_TEST_PROFILE_REF";
      const stale = "OPENCLAW_TEST_STALE_MANAGED";
      const configReplacement = "OPENCLAW_TEST_CONFIG_REPLACEMENT";
      await withOpenClawTestState(
        {
          label: "postgres-managed-env",
          env: {
            INVOCATION_ID: "postgres-managed-env",
            OPENCLAW_SERVICE_MANAGED_ENV_KEYS: [referenced, stale, configReplacement].join(","),
            [referenced]: "profile-value",
            [stale]: "stale-value",
            [configReplacement]: "stale-value",
          },
        },
        async (state) => {
          const database = {
            engine: "sqlite" as const,
            families: { agent: { engine: "postgres" as const } },
            postgres: { connection: connection!, schemaPrefix: prefix },
          };
          installDatabaseProcessRole("cli-oneshot");
          installDatabaseEngineSelection({
            effectiveEngines: resolveDatabaseFamilyEngines({ database }),
            postgres: database.postgres,
          });
          await state.writeConfig({
            database,
            gateway: { mode: "local" },
            plugins: { enabled: false },
            env: { vars: { [configReplacement]: "configured-value" } },
          });
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              "fixture:env": {
                type: "api_key",
                provider: "fixture",
                keyRef: { source: "env", provider: "default", id: referenced },
              },
            },
          });

          const params = { opts: {}, runtime: defaultRuntime };
          expect(await selectGatewayRunEnvironment(params)).toBe(true);
          expect(await prepareGatewayRunBootstrap(params)).toBe(true);
          expect(await reloadTrustedGatewayRunEnvironment({ runtime: defaultRuntime })).toBe(true);
          expect(process.env[stale]).toBe("stale-value");
          const reloadPrepared = () =>
            reloadTrustedGatewayRunEnvironment({
              runtime: defaultRuntime,
              systemdStoresPrepared: true,
            });
          expect(await reloadPrepared()).toBe(true);
          expect(process.env[stale]).toBe("stale-value");

          recordAgentDatabaseAdmissions([], { source: "diagnostic" });
          expect(await reloadPrepared()).toBe(true);
          expect(process.env[stale]).toBe("stale-value");

          recordAgentDatabaseAdmissions(
            [
              {
                agentId: "optional",
                paths: [],
                code: "agent-database-inspection-pending",
                reason: "Synthetic optional agent inspection pending",
                repairHint: "Wait for the startup owner",
              },
            ],
            { source: "startup" },
          );
          expect(await reloadPrepared()).toBe(true);
          expect(process.env[stale]).toBe("stale-value");

          recordAgentDatabaseAdmissions([], { source: "startup" });
          expect(await reloadPrepared()).toBe(true);
          expect(process.env[referenced]).toBe("profile-value");
          expect(process.env[stale]).toBeUndefined();
          expect(process.env[configReplacement]).toBe("configured-value");
        },
      );
    });
  });

  it("selects PostgreSQL before auth, persists a key, and leaves Gateway admission usable", async () => {
    await withDatabase("cli", async (client, prefix) => {
      await withOpenClawTestState(
        { label: "postgres-offline-auth", env: { OPENCLAW_TEST_AUTH_DSN: connection } },
        async (state) => {
          await state.writeConfig({
            database: {
              engine: "postgres",
              postgres: {
                connection: { source: "env", provider: "default", id: "OPENCLAW_TEST_AUTH_DSN" },
                schemaPrefix: prefix,
              },
            },
            gateway: { mode: "local" },
            agents: { entries: { main: { workspace: state.workspaceDir } } },
            models: {
              providers: {
                openai: {
                  baseUrl: "http://127.0.0.1:9/v1",
                  models: [],
                  apiKey: "openai:offline",
                },
              },
            },
            plugins: { enabled: false },
            meta: { migrations: { webhookListeners: true } },
          });
          const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => undefined);
          const json = vi.spyOn(defaultRuntime, "writeJson").mockImplementation(() => undefined);
          const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => undefined);
          vi.spyOn(defaultRuntime, "exit").mockImplementation((code) => {
            throw new ExitError(code);
          });
          const tty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
          Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
          try {
            await prepareCliDatabaseEngine(["node", "openclaw", "models", "auth", "paste-api-key"]);
            await ensureConfigReady({
              runtime: defaultRuntime,
              commandPath: ["models", "auth", "paste-api-key"],
            });
            await expect(agentsDeleteCommand({ id: "main", force: true })).rejects.toBeInstanceOf(
              ExitError,
            );
            expect(error).toHaveBeenCalledWith(
              'Agent "main" owns the legacy shared auth store and cannot be deleted. Run openclaw doctor --fix to migrate shared auth, then retry.',
            );
            const run = async (...args: string[]) => {
              const program = new Command().enablePositionalOptions();
              registerModelsCli(program);
              await program.parseAsync(["models", "auth", ...args], { from: "user" });
            };
            await run(
              "paste-api-key",
              "--provider",
              "openai",
              "--profile-id",
              "openai:offline",
              "--agent",
              "main",
            );
            const readCold = async <T>(read: () => Promise<T>) => {
              const cache = createPluginCache();
              try {
                return await runOutsidePluginCache(() => withPluginCache(cache, read));
              } finally {
                await retirePluginCache(cache);
              }
            };
            await readCold(() => run("list", "--agent", "main", "--json"));
            expect(json).toHaveBeenLastCalledWith(
              expect.objectContaining({
                agentId: "main",
                profiles: [expect.objectContaining({ id: "openai:offline", provider: "openai" })],
              }),
              2,
            );
            log.mockClear();
            await readCold(() => run("list", "--agent", "main"));
            expect(log).toHaveBeenCalledWith(expect.stringContaining("openai:offline"));
            await run("order", "set", "--provider", "openai", "--agent", "main", "openai:offline");
            await readCold(() =>
              run("order", "get", "--provider", "openai", "--agent", "main", "--json"),
            );
            expect(json).toHaveBeenLastCalledWith(
              expect.objectContaining({ agentId: "main", order: ["openai:offline"] }),
              2,
            );
            log.mockClear();
            await readCold(() => run("order", "get", "--provider", "openai", "--agent", "main"));
            expect(log).toHaveBeenCalledWith("Auth profile order override: openai:offline");
            await mkdir(state.agentDir("reader"), { recursive: true });
            await saveModelProviderApiKey({
              provider: "openai",
              apiKey: "sk-synthetic-offline-cli-replacement",
              agentId: "main",
              agentDir: state.agentDir(),
            });
            const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(state.agentDir());
            const runtimeStore = await readCold(() =>
              loadAuthProfileStoreForRuntimeAsync(state.agentDir(), {
                readOnly: true,
                allowKeychainPrompt: false,
              }),
            );
            expect(runtimeStore.profiles["openai:offline"]).toEqual(
              store.profiles["openai:offline"],
            );
            expect(store.profiles["openai:offline"]).toMatchObject({
              type: "api_key",
              provider: "openai",
              key: "sk-synthetic-offline-cli-replacement",
            });
            expect(store.order?.openai).toEqual(["openai:offline"]);
            const health = captureConfigHealthStateStore(
              { env: state.env, homedir: () => state.home, logger: console },
              state.configPath,
            );
            const previous = await health.read();
            if (!previous) {
              throw new Error("Config health observation was not admitted");
            }
            await health.update(
              { lastObservedSuspiciousSignature: "synthetic-observation" },
              previous,
            );
            expect(
              (await health.read())?.state.entries?.[state.configPath]
                ?.lastObservedSuspiciousSignature,
            ).toBe("synthetic-observation");
            using anchor = openNodeSqliteDatabase(resolveOpenClawStateSqlitePath(state.env), {
              readOnly: true,
            });
            expect(
              anchor
                .prepare(
                  "SELECT name FROM sqlite_master WHERE name IN ('schema_meta', 'config_machine_state')",
                )
                .all(),
            ).toEqual([]);
            const identity = anchor
              .prepare("SELECT engine, schema FROM openclaw_engine_anchor")
              .get();
            expect(identity?.engine).toBe("postgres");
            const schema = String(identity?.schema).replaceAll('"', '""');
            const persisted = await client.query(
              `SELECT value_json::jsonb -> 'profiles' -> 'openai:offline' AS profile FROM "${schema}".config_machine_state WHERE state_key = 'authProfiles.store'`,
            );
            expect(persisted.rows).toEqual([{ profile: store.profiles["openai:offline"] }]);
            const ready = await runStartupConfigPreflight({ gateway: true, observe: false });
            await ready.pluginCache?.[Symbol.asyncDispose]();
            expect(ready.snapshot.valid).toBe(true);
          } finally {
            if (tty) {
              Object.defineProperty(process.stdin, "isTTY", tty);
            } else {
              Reflect.deleteProperty(process.stdin, "isTTY");
            }
          }
        },
      );
    });
  });
});

describe.skipIf(!connection)("PostgreSQL cron read-only owner", () => {
  it("loads jobs and Doctor inventory through PostgreSQL while retaining an anchor-only local store", async () => {
    await withDatabase("cron_read", async (_client, prefix) => {
      await withOpenClawTestState({ label: "postgres-cron-read-only" }, async (state) => {
        installDatabaseEngineSelection({
          effectiveEngines: resolveDatabaseFamilyEngines({
            database: { engine: "sqlite", families: { state: { engine: "postgres" } } },
          }),
          postgres: { connection: connection!, schemaPrefix: prefix },
        });
        const storePath = state.statePath("cron", "jobs.json");
        const store: CronStoreFile = {
          version: 1,
          jobs: [
            createReloadCronJob({
              id: "postgres-read-only",
              agentId: "main",
              state: { nextRunAtMs: 60_001 },
            }),
          ],
        };
        await saveCronJobsStore(storePath, store);
        await closeStateDatabaseForTest();
        await assertCronStateSchemaSupportedAsync(state.env);
        const ownerRows = withEngineStoreAdmission(() => {
          return withExistingOpenClawStateDatabaseArtifactPreservingReadOnly(
            ({ db }) => inspectCronOwnerRowsForDoctor(db, cronStoreKey(storePath)),
            { env: state.env },
          );
        });
        expect(ownerRows).toEqual([
          expect.objectContaining({ job_id: "postgres-read-only", agent_id: "main" }),
        ]);
        for (const preserveArtifacts of [false, true]) {
          const read = () => loadCronJobsStoreWithConfigJobsReadOnly(storePath, state.env);
          const loaded = await (preserveArtifacts
            ? withArtifactPreservingStateReads(read)
            : read());
          expect([loaded.store, loaded.invalidConfigRows]).toEqual([store, []]);
        }
        expect(await inspectCronJobsReadOnly(state.env)).toEqual([
          expect.objectContaining({ id: "postgres-read-only", definition: expect.any(Object) }),
        ]);
        using anchor = openNodeSqliteDatabase(resolveOpenClawStateSqlitePath(state.env), {
          readOnly: true,
        });
        expect(
          anchor.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
        ).toEqual([{ name: "openclaw_engine_anchor" }]);
      });
    });
  });
});
