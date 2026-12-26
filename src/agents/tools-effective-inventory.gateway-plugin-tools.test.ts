import { afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { loadAndActivateRootPluginRegistry } from "../plugins/loader.js";
import {
  cleanupPluginLoaderFixturesForTest,
  resetPluginLoaderTestStateForTest,
} from "../plugins/loader.test-fixtures.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { resolvePluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { getPluginRegistryGatewayOwner } from "../plugins/registry-lifecycle.js";
import { clearActivePluginRegistry, createPluginRegistryOwner } from "../plugins/runtime.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeRegistryScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import {
  acquireEffectiveToolInventoryRuntimeModelContext,
  resolveEffectiveToolInventory,
} from "./tools-effective-inventory.js";

const providerPluginId = "inventory-provider";
const providerId = "inventory-dynamic";
const toolPluginId = "inventory-workboard";
const toolName = "workboard_list";
const modelId = "chat-dynamic";
const probeKey = "__openclaw_tools_effective_inventory_probe";

type Probe = {
  event: string;
  generation: string[];
  gateway: string[];
  ownerCurrent: string[];
  tools?: string[];
};

afterEach(async () => {
  delete (globalThis as Record<string, unknown>)[probeKey];
  await resetPreparedModelRuntimeSnapshotsForTest();
  await clearActivePluginRegistry();
  clearPluginMetadataLifecycleCaches();
  resetPluginLoaderTestStateForTest();
  cleanupPluginLoaderFixturesForTest();
});

it("assembles full Gateway plugin tools without widening the selected model generation", async () => {
  await withOpenClawTestState(
    {
      prefix: "openclaw-tools-effective-gateway-plugins-",
      layout: "split",
      env: { OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" },
    },
    async (state) => {
      const providerFile = await state.writeText(
        "plugins/provider/index.cjs",
        `module.exports = {
  id: ${JSON.stringify(providerPluginId)},
  register(api) {
    api.registerProvider({
      id: ${JSON.stringify(providerId)}, label: "Inventory dynamic provider", auth: [],
      async prepareDynamicModel(ctx) {
        if (ctx.modelId !== ${JSON.stringify(modelId)}) return;
        return {
          id: ctx.modelId, name: "Inventory dynamic model", provider: ctx.provider,
          api: "openai-completions", baseUrl: "https://inventory.invalid/v1",
          reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
      normalizeToolSchemas(ctx) {
        globalThis[${JSON.stringify(probeKey)}]("normalize", ctx.tools.map(tool => tool.name));
        return ctx.tools;
      },
    });
  },
};`,
      );
      await state.writeJson("plugins/provider/openclaw.plugin.json", {
        id: providerPluginId,
        providers: [providerId],
        configSchema: { type: "object", additionalProperties: false },
      });
      const otherWorkspace = state.path("other-workspace");
      await state.writeText("other-workspace/AGENTS.md", "");
      const toolFile = await state.writeText(
        "plugins/workboard/index.cjs",
        `module.exports = {
  id: ${JSON.stringify(toolPluginId)},
  register(api) {
    api.registerTool((ctx) => {
      globalThis[${JSON.stringify(probeKey)}]("tool-factory");
      if (ctx.agentId === "other" && ctx.workspaceDir !== ${JSON.stringify(otherWorkspace)}) return null;
      return {
        name: ${JSON.stringify(toolName)}, label: "Workboard", description: "List workboard items",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        async execute() { throw new Error("Inventory must not execute tools"); },
      };
    }, { name: ${JSON.stringify(toolName)} });
  },
};`,
      );
      await state.writeJson("plugins/workboard/openclaw.plugin.json", {
        id: toolPluginId,
        contracts: { tools: [toolName] },
        configSchema: { type: "object", additionalProperties: false },
      });

      const probes: Probe[] = [];
      let closeOnToolFactory = false;
      let closing: Promise<unknown> | undefined;
      const lifecycle: { close?: () => Promise<unknown> } = {};
      const pluginIds = (registry: ReturnType<typeof getPluginRuntimeGenerationRegistry>) =>
        registry?.plugins.map((plugin) => plugin.id).toSorted() ?? [];
      (globalThis as Record<string, unknown>)[probeKey] = (event: string, tools?: string[]) => {
        const requestRegistry = getPluginRuntimeGatewayRequestScope()?.pluginRegistry;
        const ownerCurrent =
          requestRegistry && getPluginRegistryGatewayOwner(requestRegistry)?.current();
        probes.push({
          event,
          generation: pluginIds(getPluginRuntimeGenerationRegistry()),
          gateway: pluginIds(requestRegistry),
          ownerCurrent: pluginIds(ownerCurrent),
          ...(tools ? { tools } : {}),
        });
        if (event === "tool-factory" && closeOnToolFactory && lifecycle.close) {
          closeOnToolFactory = false;
          closing = lifecycle.close();
        }
      };
      const config: OpenClawConfig = {
        agents: {
          entries: {
            main: { workspace: state.workspaceDir },
            other: { workspace: otherWorkspace },
          },
          defaults: {
            model: { primary: `${providerId}/${modelId}` },
            workspace: state.workspaceDir,
          },
        },
        tools: { profile: "coding", alsoAllow: [toolName, "computer"] },
        plugins: {
          allow: [providerPluginId, toolPluginId],
          load: { paths: [providerFile, toolFile] },
          slots: { memory: "none" },
          entries: {
            [providerPluginId]: { enabled: true },
            [toolPluginId]: { enabled: true },
          },
        },
      };
      const metadataContext = { config, env: process.env, workspaceDir: state.workspaceDir };
      setGatewayPluginMetadataSnapshot(
        resolvePluginMetadataSnapshot(metadataContext),
        metadataContext,
      );
      const root = await loadAndActivateRootPluginRegistry({
        config,
        workspaceDir: state.workspaceDir,
        cache: false,
      });
      expect(pluginIds(root)).toEqual([providerPluginId, toolPluginId]);
      const toolInstance = getPluginInstance(root.plugins.find(({ id }) => id === toolPluginId)!)!;
      const owner = createPluginRegistryOwner(root, state.workspaceDir);
      lifecycle.close = owner.close;
      const resolveInventory = async (
        inventoryConfig: OpenClawConfig,
        { agentId = "main", normalizeProvider = true } = {},
      ) =>
        await withPluginRuntimeRegistryScope(owner.registry, async () => {
          const inventoryParams = {
            agentId,
            agentDir: state.agentDir(agentId),
            modelProvider: providerId,
            modelId,
          };
          await using acquired = await acquireEffectiveToolInventoryRuntimeModelContext({
            cfg: inventoryConfig,
            ...inventoryParams,
          });
          const toolInventory = await acquired.run((runtime) =>
            resolveEffectiveToolInventory({
              cfg: inventoryConfig,
              ...inventoryParams,
              modelProvider: normalizeProvider ? providerId : undefined,
              modelId: normalizeProvider ? modelId : undefined,
              modelApi: normalizeProvider ? runtime.modelApi : undefined,
              runtimeModel: normalizeProvider ? runtime.runtimeModel : undefined,
            }).then((inventory) => inventory.groups.flatMap((group) => group.tools)),
          );
          return toolInventory;
        });
      try {
        const inventory = await resolveInventory(config);
        expect(inventory).not.toContainEqual(expect.objectContaining({ id: "computer" }));
        expect(toolInstance.retainedWorkCount).toBe(0);
        expect(inventory).toContainEqual(
          expect.objectContaining({ id: toolName, source: "plugin", pluginId: toolPluginId }),
        );
        const otherInventory = await resolveInventory(config, { agentId: "other" });
        expect(otherInventory).toContainEqual(
          expect.objectContaining({ id: toolName, source: "plugin", pluginId: toolPluginId }),
        );
        expect(probes.findLast((probe) => probe.event === "normalize")).toMatchObject({
          generation: [providerPluginId],
          gateway: [providerPluginId],
          tools: expect.arrayContaining([toolName]),
        });
        const disabledConfig: OpenClawConfig = {
          ...config,
          plugins: {
            ...config.plugins,
            entries: {
              ...config.plugins?.entries,
              [toolPluginId]: { enabled: false },
            },
          },
        };
        const factoryCount = probes.filter((probe) => probe.event === "tool-factory").length;
        const movedConfig: OpenClawConfig = {
          ...config,
          agents: {
            ...config.agents,
            entries: { ...config.agents?.entries, other: { workspace: state.path("moved") } },
          },
        };
        await resolveInventory(movedConfig, { agentId: "other" });
        const disabledInventory = await resolveInventory(disabledConfig);
        expect(disabledInventory).not.toContainEqual(expect.objectContaining({ id: toolName }));
        expect(probes.filter((probe) => probe.event === "tool-factory")).toHaveLength(factoryCount);

        closeOnToolFactory = true;
        const closingInventory = await resolveInventory(config, { normalizeProvider: false });
        expect(closingInventory).toContainEqual(
          expect.objectContaining({ id: toolName, source: "plugin", pluginId: toolPluginId }),
        );
        expect(closing).toBeDefined();
        await closing;
      } finally {
        await owner.close();
      }

      expect(probes.find((probe) => probe.event === "tool-factory")).toMatchObject({
        generation: [providerPluginId],
        gateway: [providerPluginId, toolPluginId],
        ownerCurrent: [providerPluginId, toolPluginId],
      });
      expect(probes.find((probe) => probe.event === "normalize")).toMatchObject({
        generation: [providerPluginId],
        gateway: [providerPluginId],
        ownerCurrent: [providerPluginId, toolPluginId],
        tools: expect.arrayContaining([toolName]),
      });
    },
  );
});
