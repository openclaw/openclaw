import fs from "node:fs/promises";
import { expect, it } from "vitest";
import type { PluginInstallRecord } from "../../config/types.plugins.js";
import { resolvePluginArtifactDeclaredSurface } from "../../plugins/capability-artifact.js";
import { computeDeclaredSurfaceHash } from "../../plugins/capability-summary.js";
import { readPersistedInstalledPluginIndexInstallRecordsAsync } from "../../plugins/installed-plugin-index-records.js";
import { reloadManagedPlugin } from "../../plugins/management-mutations.js";
import { createColdPluginFixture } from "../../plugins/test-helpers/cold-plugin-fixtures.js";
import { seedInstalledPluginIndex } from "../../plugins/test-helpers/installed-plugin-index.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { collectPluginReloadTargets } from "./update-command-plugin-records.js";

it.each([false, true])(
  "reloads only its own published npm record (outside change: %s)",
  async (outsideChange) => {
    await withOpenClawTestState(
      { label: "reload-published-record", env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" } },
      async (state) => {
        const pluginId = "reload-published-record";
        const root = state.path("plugin");
        await fs.mkdir(root);
        createColdPluginFixture({
          rootDir: root,
          pluginId,
          packageName: "@example/reload-published-record",
          packageVersion: "2026.12.1",
          manifest: { providers: [], channels: [], channelConfigs: {}, providerAuthChoices: [] },
        });
        const config = {
          plugins: {
            allow: [pluginId],
            entries: { [pluginId]: { enabled: true } },
            load: { paths: [root] },
          },
        };
        await state.writeConfig(config);
        const acceptedSurface = resolvePluginArtifactDeclaredSurface(root, state.env, { config });
        const record: PluginInstallRecord = {
          source: "npm",
          spec: "@example/reload-published-record",
          installPath: root,
          version: "2026.12.1",
          acceptedSurface,
          acceptedSurfaceHash: computeDeclaredSurfaceHash(acceptedSurface),
          // Npm's in-memory record can carry absent optional fields. JSON drops them.
          sourcePath: undefined,
        };
        await seedInstalledPluginIndex({ [pluginId]: record }, { config, env: state.env });
        const published = await readPersistedInstalledPluginIndexInstallRecordsAsync({
          env: state.env,
        });
        expect(Object.hasOwn(published![pluginId]!, "sourcePath")).toBe(false);
        const targets = collectPluginReloadTargets(
          { [pluginId]: { ...record, version: "2026.11.10" } },
          { [pluginId]: record },
        );
        if (outsideChange) {
          await seedInstalledPluginIndex(
            { [pluginId]: { ...record, version: "2026.12.2" } },
            { config, env: state.env },
          );
        }
        let applied = false;
        const reloading = reloadManagedPlugin({
          env: state.env,
          plugins: targets,
          applyRuntime: async (request) => {
            request.assertInvokerOwned?.();
            applied = true;
            return { operationId: "published-record", generation: 1, pluginIds: [pluginId] };
          },
        });
        if (outsideChange) {
          await expect(reloading).rejects.toThrow("changed after the installation batch");
        } else {
          await expect(reloading).resolves.toMatchObject({
            pluginIds: [pluginId],
            application: { generation: 1 },
          });
        }
        expect(applied).toBe(!outsideChange);
      },
    );
  },
);
