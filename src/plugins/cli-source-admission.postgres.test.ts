import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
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
import { patchManifest, pluginConfig } from "./cli-lifetime.test-support.js";
import {
  createPluginCliLoadSession,
  loadPluginCliDescriptors,
  loadPluginCliRegistrationEntriesWithDefaults,
  resolvePluginCliRootOwnerIds,
} from "./cli-registry-loader.js";
import * as metadataState from "./installed-plugin-index-record-state.js";
import { refreshPersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readCurrentInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { resetPluginLoaderTestStateForTest, writePlugin } from "./loader.test-fixtures.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "./plugin-cache.js";
import { nativeSize } from "./plugin-generation-artifact.admission.test-support.js";
import { ensurePluginRegistryLoaded } from "./runtime/runtime-registry-loader.js";
import { writeManagedNpmPlugin } from "./test-helpers/managed-npm-plugin.js";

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
          const legacy = writePlugin({
            id: "legacy-cli",
            dir: state.statePath("legacy-cli"),
            filename: "index.cjs",
            body: `require("node:fs").writeFileSync(${JSON.stringify(evaluated)}, "1");
module.exports = { id: "legacy-cli", register(api) {
  api.registerCli(() => {}, { commands: ["prepared"] });
  api.registerCli(() => {}, { parentPath: ["skills"], commands: ["inspect"] });
} };`,
          });
          const legacyParams = {
            cfg: { ...cfg, ...pluginConfig(legacy, { enabled: true }) },
            env: missing,
            primaryCommand: "prepared",
          };
          expect(await resolvePluginCliRootOwnerIds(legacyParams)).toBeNull();
          const hint =
            "Cannot resolve database.postgres.connection for plugin state. Restore the CLI_RECEIPT_DSN environment variable if missing, check its secret provider, and retry.";
          for (const request of [params, legacyParams]) {
            const registration = loadPluginCliRegistrationEntriesWithDefaults(request);
            await expect(registration).rejects.toMatchObject({
              humanOutput: hint,
              machineOutput: hint,
            });
          }
          using prepare = vi
            .spyOn(metadataState, "preparePluginMetadataMachineStateAsync")
            .mockRejectedValue(new Error("postgresql://private:secret@invalid"));
          const help = { cfg, env, primaryCommand: "skills" };
          const disabled = { ...help, cfg: { ...cfg, plugins: { enabled: false } } };
          for (const request of [disabled, help]) {
            expect(await resolvePluginCliRootOwnerIds(request)).toEqual([]);
            expect(await loadPluginCliDescriptors(request)).toEqual([]);
            const result = await loadPluginCliRegistrationEntriesWithDefaults(request, "metadata");
            expect(result).toEqual([]);
          }
          expect(prepare).not.toHaveBeenCalled();
          const legacyHelp = { ...help, cfg: legacyParams.cfg };
          const managed = { ...help, cfg: { ...cfg, plugins: { allow: ["managed-legacy"] } } };
          for (const request of [legacyHelp, managed, { ...help, primaryCommand: "memory" }]) {
            const result = await loadPluginCliRegistrationEntriesWithDefaults(request, "metadata");
            expect(result).toEqual([]);
          }
          expect(prepare).toHaveBeenCalledTimes(3);
          patchManifest(legacy.dir, {
            cliCommands: [{ name: "prepared", description: "Legacy", hasSubcommands: false }],
            activation: { onCommands: ["skills"] },
          });
          expect(await resolvePluginCliRootOwnerIds(legacyHelp)).toEqual([legacy.id]);
          expect(prepare).toHaveBeenCalledTimes(4);
          const unavailable =
            "Cannot read PostgreSQL plugin state. Check database.postgres.connection and server availability, then retry.";
          await expect(
            loadPluginCliRegistrationEntriesWithDefaults({ cfg, env, primaryCommand: "memory" }),
          ).rejects.toMatchObject({ humanOutput: unavailable, machineOutput: unavailable });
          const recovery =
            "Use a compatible OpenClaw binary or restore the matching PostgreSQL schema and anchor; do not edit schema metadata.";
          const invalidAnchor =
            "Invalid engine anchor: expected exactly one identity. Restore a matching backup.";
          const mismatch = "Restore the matching anchor and PostgreSQL backup.";
          for (const [reason, guidance] of [
            [
              `Read-only PostgreSQL admission requires a matching schema seal. ${recovery}`,
              recovery,
            ],
            [invalidAnchor, invalidAnchor],
            [
              `PostgreSQL database identity mismatch: expected local, found private. ${mismatch}`,
              mismatch,
            ],
          ] as const) {
            prepare.mockRejectedValueOnce(
              new Error("postgresql://private:secret@invalid", { cause: new Error(reason) }),
            );
            const admission = `Cannot read PostgreSQL plugin state. ${guidance}`;
            await expect(
              loadPluginCliRegistrationEntriesWithDefaults({ cfg, env, primaryCommand: "memory" }),
            ).rejects.toMatchObject({
              message: admission,
              humanOutput: admission,
              machineOutput: admission,
            });
          }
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
        if (postgres.connection && route === "commands") {
          const id = "managed-legacy";
          const dir = writeManagedNpmPlugin({
            stateDir: state.stateDir,
            packageName: "@fixture/managed-legacy",
            pluginId: id,
            version: "1.0.0",
          });
          const marker = state.statePath("managed-evaluated");
          fs.writeFileSync(
            path.join(dir, "dist", "index.js"),
            `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "1");
module.exports = { id: "managed-legacy", register(api) {
  api.registerCli(() => {}, { commands: ["prepared"] });
} };`,
          );
          const request = {
            cfg: { ...cfg, plugins: { allow: [id] } },
            env: { ...env, CLI_RECEIPT_DSN: undefined },
            primaryCommand: "prepared",
          };
          expect(await resolvePluginCliRootOwnerIds(request)).toBeNull();
          await expect(loadPluginCliRegistrationEntriesWithDefaults(request)).rejects.toThrow(
            "CLI_RECEIPT_DSN",
          );
          const denied = { ...request, cfg: { ...cfg, plugins: { allow: [id], deny: [id] } } };
          expect(await resolvePluginCliRootOwnerIds(denied)).toEqual([]);
          expect(await loadPluginCliRegistrationEntriesWithDefaults(denied)).toEqual([]);
          expect(fs.existsSync(marker)).toBe(false);
        }
      },
    );
  },
);
