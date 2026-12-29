import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { installDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { usePostgresTestHarness } from "../infra/postgres-sync/postgres.test-support.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { patchManifest } from "./cli-lifetime.test-support.js";
import {
  createPluginCliLoadSession,
  loadPluginCliRegistrationEntriesWithDefaults,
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

it.each(["commands", "runtime"] as const)(
  "persists CLI %s source receipts in the selected state store",
  async (route) => {
    await withOpenClawTestState(
      {
        label: "cli-source",
        prepareProfileCatalog: false,
        env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", CLI_RECEIPT_DSN: postgres.connection },
      },
      async (state) => {
        const plugin = writePlugin({
          id: "receipt-memory",
          dir: state.statePath("extensions", "receipt-memory"),
          filename: "index.cjs",
          registration: 'api.registerCli(() => {}, { commands: ["memory"] });',
        });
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
          refreshPersistedInstalledPluginIndex({ config: cfg, env, reason: "manual" }),
        );
        const record = initial.plugins.find((entry) => entry.pluginId === plugin.id);
        expect(record).toBeDefined();
        expect(Object.keys(record?.sourceAdmissions ?? {})).toEqual([]);
        await closeOpenClawStateDatabaseAsync();
        resetPluginLoaderTestStateForTest();
        const cache = createPluginCache();
        const session = createPluginCliLoadSession(cache);
        try {
          await withPluginCache(cache, async () => {
            if (route === "commands") {
              const entries = await loadPluginCliRegistrationEntriesWithDefaults({
                cfg,
                env,
                primaryCommand: "memory",
                session,
              });
              expect(entries.map((entry) => entry.pluginId)).toContain(plugin.id);
            } else {
              const close = await ensurePluginRegistryLoaded({ config: cfg, env, scope: "memory" });
              await close();
            }
          });
        } finally {
          session.close();
          await retirePluginCache(cache, undefined, { waitForSettlement: true });
        }
        expect(getDatabaseEngineSelection()).toBeUndefined();
        const persisted = await withDatabaseEngineSelection(selection, () =>
          readCurrentInstalledPluginIndex({ env }),
        );
        const row = persisted?.plugins.find((entry) => entry.pluginId === plugin.id);
        const receipts = Object.values(row?.sourceAdmissions ?? {});
        expect(
          receipts.some((receipt) => receipt.nativeArtifacts[asset]?.sizeBytes === nativeSize),
        ).toBe(true);
      },
    );
  },
);
