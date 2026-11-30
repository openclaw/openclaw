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

it("reloads a converged npm install using the record that survives JSON publication", async () => {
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
      let applied = false;
      await expect(
        reloadManagedPlugin({
          env: state.env,
          plugins: targets,
          applyRuntime: async (request) => {
            request.assertInvokerOwned?.();
            applied = true;
            return { operationId: "published-record", generation: 1, pluginIds: [pluginId] };
          },
        }),
      ).resolves.toMatchObject({ pluginIds: [pluginId], application: { generation: 1 } });
      expect(applied).toBe(true);
    },
  );
});
