import { expect, it } from "vitest";
import type { ModelCatalogSnapshot } from "../agents/model-catalog.types.js";
import { notifyPreparedModelRuntimePublication } from "../agents/prepared-model-runtime.publication-events.js";
import { setRuntimeConfigSnapshot, resetConfigRuntimeState } from "../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { prepareModelCatalogThinkingPolicies } from "../plugins/provider-thinking.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { markPluginRegistryActive } from "../plugins/registry-lifecycle.js";
import {
  createPluginRegistryOwner,
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createPreparedGatewayModelCatalog } from "./server-model-catalog-view.js";
import {
  createTestProjection,
  holdForeground,
} from "./session-row-projection.read-fixture.test-support.js";
import { listProjectedSessions } from "./session-utils-list.js";

it("serves session lists through a provider replacement without the retired policy", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {} }, defaults: { model: "openai/reasoner" } } };
    setRuntimeConfigSnapshot(cfg);
    replaceSessionEntrySync(
      { agentId: "main", sessionKey: "agent:main:reload-quiesce" },
      { sessionId: "reload-quiesce", updatedAt: 1, visibility: "shared" },
    );
    const instances: PluginInstance[] = [];
    const view = (defaultLevel: "low" | "high") => {
      const registry = createEmptyPluginRegistry(),
        record = createPluginRecord({ id: "openai" });
      registry.plugins.push(record);
      const instance = new PluginInstance("openai", { record, registry });
      instance.sourceDigest = "identical-plugin-code";
      instances.push(instance);
      registry.providers.push({
        pluginId: "openai",
        source: "/synthetic/openai.js",
        provider: instance.wrap({
          id: "openai",
          label: "OpenAI fixture",
          auth: [],
          resolveThinkingProfile: () => ({
            levels: [{ id: "off" as const }, { id: defaultLevel }],
            defaultLevel,
          }),
        }),
      });
      const metadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [{ id: "openai", origin: "bundled", providers: ["openai"] }],
      });
      const entries = [{ provider: "openai", id: "reasoner", name: "Reasoner", reasoning: true }];
      const prepared: ModelCatalogSnapshot = { entries, routeVariants: entries };
      prepareModelCatalogThinkingPolicies({
        catalog: prepared,
        metadataSnapshot,
        pluginRegistry: registry,
      });
      return {
        registry,
        instance,
        catalog: new Map([
          [
            "main",
            createPreparedGatewayModelCatalog({
              config: cfg,
              entries: prepared.entries,
              routeVariants: prepared.routeVariants,
              pluginRegistry: registry,
              metadataSnapshot,
            }),
          ],
        ]),
      };
    };
    const original = view("low"),
      replacement = view("high"),
      gateway = createPluginRegistryOwner(original.registry);
    markPluginRegistryActive(original.registry);
    const previousActive = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(original.registry);
    let catalog = original.catalog;
    let releaseReplacement!: () => void;
    const replacing = new Promise<void>((resolve) => {
      releaseReplacement = resolve;
    });
    using foreground = holdForeground();
    using projection = await createTestProjection({
      cfg,
      getConfig: () => cfg,
      getModelCatalog: async () => catalog,
    });
    const list = () =>
      listProjectedSessions({
        projection,
        opts: { agentId: "main", includeGlobal: true, includeUnknown: true, archived: "all" },
      });
    try {
      const initial = await list();
      expect(initial.defaults.thinkingDefault).toBe("low");
      expect(initial.sessions[0]?.thinkingDefault).toBe("low");
      notifyPreparedModelRuntimePublication({ phase: "invalidated", replacement: replacing });
      original.instance.quiesce();
      setActivePluginRegistry(replacement.registry);
      gateway.publish(replacement.registry);
      // The replacement stays pending: the list answers from the retained catalog at once and
      // excludes the retired provider's policy instead of invoking it.
      // A session written during the reload presents without the retired policy.
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: "agent:main:reload-during" },
        { sessionId: "reload-during", updatedAt: 2, visibility: "shared" },
      );
      await projection.ensureMaterialized();
      const during = await list();
      expect(during.sessions).toHaveLength(2);
      expect(during.defaults.thinkingDefault).not.toBe("low");
      catalog = replacement.catalog;
      releaseReplacement();
      await replacing;
      notifyPreparedModelRuntimePublication({ phase: "published" });
      await projection.ensureMaterialized();
      // Identical plugin code still re-projects rows presented during the reload.
      const after = await list();
      expect(after.sessions).toHaveLength(2);
      expect(after.defaults.thinkingDefault).toBe("high");
      expect(
        after.sessions.find((row) => row.key === "agent:main:reload-during")?.thinkingDefault,
      ).toBe("high");
    } finally {
      releaseReplacement();
      projection.dispose();
      foreground();
      resetConfigRuntimeState();
      await gateway.close();
      await Promise.all(instances.map((instance) => instance.dispose()));
      restoreActivePluginRegistrySnapshot(previousActive);
    }
  });
});
