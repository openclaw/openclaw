import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { installDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { recordDeferredPluginMigrations } from "../infra/deferred-plugin-migrations.js";
import { usePostgresTestHarness } from "../infra/postgres-sync/postgres.test-support.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { patchManifest } from "./cli-lifetime.test-support.js";
import {
  createPluginCliLoadSession,
  loadPluginCliRegistrationEntriesWithDefaults,
  resolvePluginCliRootOwnerIds,
} from "./cli-registry-loader.js";
import { refreshPersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readCurrentInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { resetPluginLoaderTestStateForTest, writePlugin } from "./loader.test-fixtures.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "./plugin-cache.js";
import { nativeSize } from "./plugin-generation-artifact.admission.test-support.js";
import { ensurePluginRegistryLoaded } from "./runtime/runtime-registry-loader.js";

const postgres = usePostgresTestHarness("clisource");
installDatabaseProcessRole("cli-oneshot");
afterEach(async () => {
  resetPluginLoaderTestStateForTest();
  await closeOpenClawStateDatabaseAsync();
});

it.each(["commands", "metadata", "runtime"] as const)(
  "checks pending migrations before persisting CLI %s receipts in the selected state store",
  async (route) => {
    await withOpenClawTestState(
      {
        label: "cli-source",
        prepareProfileCatalog: false,
        env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", CLI_RECEIPT_DSN: postgres.connection },
      },
      async (state) => {
        const evaluated = state.statePath("evaluated");
        const plugin = writePlugin({
          id: "receipt-memory",
          dir: state.statePath("extensions", "receipt-memory"),
          filename: "index.cjs",
          body: `require("node:fs").writeFileSync(${JSON.stringify(evaluated)}, "1");
module.exports = { id: "receipt-memory", register(api) {
  api.registerCli(() => {}, { commands: ["memory"] });
} };`,
        });
        fs.copyFileSync(plugin.file, path.join(plugin.dir, "cli-metadata.cjs"));
        patchManifest(plugin.dir, {
          kind: "memory",
          cliCommands: [{ name: "memory", description: "Memory", hasSubcommands: true }],
        });
        const asset = path.join(plugin.dir, "native.bin");
        fs.writeFileSync(asset, Buffer.alloc(nativeSize, "A"));
        const cfg: OpenClawConfig = {
          plugins: {
            allow: [plugin.id],
            slots: { memory: plugin.id },
            entries: { [plugin.id]: { enabled: true } },
          },
          database: {
            families: {
              state: { engine: postgres.connection ? "postgres" : "sqlite" },
              workboard: { engine: "postgres" },
            },
            postgres: {
              connection: { source: "env", provider: "default", id: "CLI_RECEIPT_DSN" },
              schemaPrefix: postgres.prefix,
            },
          },
        };
        await state.writeConfig(cfg);
        const selection = await resolveDatabaseEngineSelection(postgres.connection ? cfg : {});
        const { env } = state;
        const initial = await withDatabaseEngineSelection(selection, () =>
          refreshPersistedInstalledPluginIndex({
            config: cfg,
            env,
            reason: "manual",
            installRecords: {
              [plugin.id]: { source: "path", sourcePath: plugin.dir, installPath: plugin.dir },
            },
          }),
        );
        const record = initial.plugins.find((entry) => entry.pluginId === plugin.id);
        expect(record?.installRecordHash).toBeTruthy();
        expect(Object.keys(record?.sourceAdmissions ?? {})).toEqual([]);
        const load = async (blocked: boolean) => {
          await closeOpenClawStateDatabaseAsync();
          resetPluginLoaderTestStateForTest();
          const cache = createPluginCache();
          const session = createPluginCliLoadSession(cache);
          try {
            await withPluginCache(cache, async () => {
              const params = { cfg, env, primaryCommand: "memory", session };
              if (route === "runtime") {
                const ready = ensurePluginRegistryLoaded({ config: cfg, env, scope: "memory" });
                if (blocked) {
                  await expect(ready).rejects.toThrow("openclaw doctor --fix");
                } else {
                  const close = await ready;
                  await close();
                }
                return;
              }
              if (route === "metadata") {
                await withArtifactPreservingStateReads(() =>
                  resolveConfigWidePluginMetadataSnapshotAsync({ config: cfg, env }),
                );
              }
              const entries = await loadPluginCliRegistrationEntriesWithDefaults(
                params,
                route === "metadata" ? "metadata" : "runtime",
              );
              expect(entries.some((entry) => entry.pluginId === plugin.id)).toBe(!blocked);
            });
          } finally {
            session.close();
            await retirePluginCache(cache, undefined, { waitForSettlement: true });
          }
          expect(fs.existsSync(evaluated)).toBe(!blocked);
        };
        const migration = {
          pluginId: plugin.id,
          reason: "Retained data needs migration",
          command: "openclaw doctor --fix",
          requiresStateMigration: true as const,
        };
        await withDatabaseEngineSelection(selection, () =>
          recordDeferredPluginMigrations({ env, pending: [migration] }),
        );
        await load(true);
        await withDatabaseEngineSelection(selection, () =>
          recordDeferredPluginMigrations({ env, pending: [], resolvedPluginIds: [plugin.id] }),
        );
        if (postgres.connection && route === "commands") {
          const missing = { ...env, CLI_RECEIPT_DSN: undefined };
          const params = { cfg, env: missing, primaryCommand: "memory" };
          expect(await resolvePluginCliRootOwnerIds(params)).toEqual([plugin.id]);
          expect(
            await loadPluginCliRegistrationEntriesWithDefaults({
              ...params,
              primaryCommand: "logs",
            }),
          ).toEqual([]);
          await expect(loadPluginCliRegistrationEntriesWithDefaults(params)).rejects.toMatchObject({
            message: expect.stringContaining("CLI_RECEIPT_DSN"),
            humanOutput: expect.stringContaining("database.postgres.connection"),
            machineOutput: expect.stringContaining("database.postgres.connection"),
          });
          expect(fs.existsSync(evaluated)).toBe(false);
        }
        await load(false);
        expect(getDatabaseEngineSelection()).toBeUndefined();
        const persisted = await withDatabaseEngineSelection(selection, () =>
          readCurrentInstalledPluginIndex({ env }),
        );
        const row = persisted?.plugins.find((entry) => entry.pluginId === plugin.id);
        expect(row?.installRecordHash).toBe(record?.installRecordHash);
        const receipts = Object.values(row?.sourceAdmissions ?? {});
        expect(
          receipts.some((receipt) => receipt.nativeArtifacts[asset]?.sizeBytes === nativeSize),
        ).toBe(true);
      },
    );
  },
);
