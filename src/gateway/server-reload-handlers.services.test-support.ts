import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import { createServiceRegistration } from "../plugins/services.test-support.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import type { GatewayReloadHandlerParams } from "./server-reload-contracts.js";
import { beginGatewayReloadLifecycle } from "./server-reload-generation.js";
import {
  createHotTailPlan,
  makePluginReloadResult,
  type ReloadTestFactories,
} from "./server-reload-handlers.config.test-support.js";
import * as modelRuntime from "./server-reload-model-runtime-scope.js";

export function registerGatewayTargetedServiceReloadTests({
  createGatewayReloadHandlers,
  reloadMocks,
}: ReloadTestFactories & {
  reloadMocks: {
    reloadEvents: string[];
  };
}): void {
  describe("gateway targeted service reload", () => {
    it("keeps mixed reload state old until the plugin replacement commit", async () => {
      const events: string[] = [];
      const gate = createEnteredGate();
      const sourceConfig: OpenClawConfig = {
        plugins: { enabled: true },
        hooks: { enabled: true, token: "token", path: "/next" },
      };
      const nextConfig: OpenClawConfig = {
        ...sourceConfig,
        plugins: {
          enabled: true,
          allow: ["external-plugin"],
          entries: { "external-plugin": { enabled: true } },
        },
      };
      const reloadPlugins = vi.fn<GatewayReloadHandlerParams["reloadPlugins"]>(async (params) => {
        events.push("reload:start");
        reloadMocks.reloadEvents.push("prepare-plugins");
        await gate.hold();
        await params.commitRuntime();
        events.push("registry:replace");
        reloadMocks.reloadEvents.push("replace-plugins");
        return makePluginReloadResult();
      });
      const setState = vi.fn();
      const handlers = createGatewayReloadHandlers({
        setState,
        startChannel: vi.fn(async () => new Map()),
        stopChannel: vi.fn(async (channel) => {
          events.push(`stop:${channel}`);
        }),
        reloadPlugins,
      });

      const reload = handlers.applyHotReload(
        createHotTailPlan({
          changedPaths: ["hooks.path", "plugins.enabled"],
          hotReasons: ["hooks.path", "plugins.enabled"],
          reloadHooks: true,
          reloadPlugins: true,
        }),
        nextConfig,
        {
          sourceConfig,
          isCurrent: () => true,
          publish: async (commit) => {
            events.push("runtime:publish");
            setRuntimeConfigSnapshot(nextConfig, sourceConfig);
            await commit();
          },
        },
      );

      await gate.entered;
      expect(events).toEqual(["reload:start"]);
      expect(setState).not.toHaveBeenCalled();

      gate.release();
      await reload;

      expect(events).toEqual(["reload:start", "runtime:publish", "registry:replace"]);
      expect(setState).toHaveBeenCalledTimes(1);
      expect(reloadPlugins.mock.calls[0]?.[0].nextConfig).toBe(nextConfig);
      expect(reloadPlugins.mock.calls[0]?.[0].sourceConfig).toBe(sourceConfig);
      const firstPrepareIndex = reloadMocks.reloadEvents.indexOf("prepare-plugins");
      expect(firstPrepareIndex).toBeGreaterThanOrEqual(0);
      expect(reloadMocks.reloadEvents.slice(firstPrepareIndex)).toEqual([
        "prepare-plugins",
        "stale-prepared-model-runtime",
        "replace-plugins",
        "refresh-prepared-model-runtime",
        "refresh-context-window",
      ]);
    });

    it.each(["success", "plugin failure", "model failure", "retired gateway"] as const)(
      "reloads retained services after a different plugin changes in the same config publication (%s)",
      async (outcome) => {
        vi.useFakeTimers();
        const registry = createTestRegistry([]);
        for (const id of ["replaced", "retained"]) {
          registry.services.push(createServiceRegistration({ id, start() {} }, { pluginId: id }));
        }
        const runtime = {
          operationId: "mixed-services",
          generation: 1,
          pluginIds: ["replaced"],
          sourceDigests: {},
        };
        const events: string[] = [];
        let modelsSettled = false;
        const refreshModels = vi
          .spyOn(modelRuntime, "refreshModelRuntimeAfterHotReload")
          .mockImplementation(async () => {
            await Promise.resolve();
            modelsSettled = true;
            events.push("models-settled");
            if (outcome === "retired gateway") {
              beginGatewayReloadLifecycle();
            }
            if (outcome === "model failure") {
              throw new Error("Model preparation failed");
            }
          });
        onTestFinished(() => refreshModels.mockRestore());
        const pluginFailure = outcome === "plugin failure" || outcome === "retired gateway";
        const requestRecoveryRestart = vi.fn(() => ({ status: "emitted" as const }));
        const reloadPluginServices = vi.fn(async () => {
          expect(modelsSettled).toBe(true);
          events.push("retained-service");
        });
        const handlers = createGatewayReloadHandlers({
          requestRecoveryRestart,
          getPluginRegistry: () => registry,
          reloadPluginServices,
          reloadPlugins: async ({ commitRuntime, prepareConfigEffects }) => {
            prepareConfigEffects({
              pluginIds: new Set(runtime.pluginIds),
              channels: new Set(),
            }).retire();
            await commitRuntime();
            events.push("replaced-plugin");
            if (pluginFailure) {
              throw new PluginRuntimeApplicationError("Plugin activation failed", {
                ...runtime,
                phase: "activate",
                committed: true,
              });
            }
            return makePluginReloadResult({ runtime });
          },
        });
        const nextConfig: OpenClawConfig = { diagnostics: { otel: { enabled: false } } };
        try {
          const applying = handlers.applyHotReload(
            createHotTailPlan({
              changedPaths: ["plugins.entries.replaced.enabled", "diagnostics.otel.enabled"],
              reloadPlugins: true,
              pluginLifecycle: {
                operationId: runtime.operationId,
                pluginIds: ["replaced"],
                reason: "enable",
              },
              restartServices: new Set(["replaced", "retained"]),
            }),
            nextConfig,
            {
              sourceConfig: nextConfig,
              isCurrent: () => true,
              publish: async (commit) => {
                setRuntimeConfigSnapshot(nextConfig, nextConfig);
                await commit();
                events.push("published");
              },
            },
          );
          if (pluginFailure) {
            await expect(applying).rejects.toThrow("Plugin activation failed");
          } else if (outcome === "model failure") {
            await expect(applying).rejects.toThrow(
              "Plugin runtime application failed during prepared model runtime reload",
            );
          } else {
            await expect(applying).resolves.toEqual({ status: "applied", runtime });
          }
          expect(events).toEqual([
            "published",
            "replaced-plugin",
            "models-settled",
            ...(outcome === "retired gateway" ? [] : ["retained-service"]),
          ]);
          if (outcome === "retired gateway") {
            expect(reloadPluginServices).not.toHaveBeenCalled();
          } else {
            expect(reloadPluginServices).toHaveBeenCalledExactlyOnceWith(
              nextConfig,
              new Set(["retained"]),
            );
          }
          await vi.advanceTimersByTimeAsync(500);
          expect(requestRecoveryRestart).not.toHaveBeenCalled();
        } finally {
          handlers.stopRestartRetries();
        }
      },
    );

    it.each([
      {
        change: "adds a chat reader",
        before: [],
        readers: [["reader", "all"]],
        replaced: ["reader"],
        restarted: ["memory-index", "memory-intents"],
      },
      {
        change: "keeps the chat readers",
        before: [],
        readers: [],
        replaced: ["reader"],
        restarted: [],
      },
      {
        change: "adds a reader of no agents",
        before: [],
        readers: [["reader", []]],
        replaced: ["reader"],
        restarted: [],
      },
      {
        change: "narrows every agent to an agent named all",
        before: [["reader", "all"]],
        readers: [["reader", ["all"]]],
        replaced: ["reader"],
        restarted: ["memory-index", "memory-intents"],
      },
      {
        change: "removes the reader while replacing the memory plugin",
        before: [["reader", "all"]],
        readers: [],
        replaced: ["reader", "memory"],
        restarted: ["memory-index", "memory-intents"],
      },
    ] as const)(
      "restarts the memory plugin's services only when a plugin reload changes the readers ($change)",
      async ({ before, readers, replaced, restarted }) => {
        const services = [
          createServiceRegistration({ id: "memory-index", start() {} }, { pluginId: "memory" }),
          createServiceRegistration({ id: "memory-intents", start() {} }, { pluginId: "memory" }),
          createServiceRegistration({ id: "other-service", start() {} }, { pluginId: "other" }),
        ];
        const memoryCapability = {
          pluginId: "memory",
          capability: {},
          memorySlotSelected: true,
        };
        let registry = createTestRegistry([]);
        registry.services.push(...services);
        registry.memoryCapabilities.push(memoryCapability);
        for (const [pluginId, agentIds] of before) {
          registry.memoryTranscriptReaders.push({ pluginId, reader: { agentIds } });
        }
        const next = createTestRegistry([]);
        next.services.push(...services);
        next.memoryCapabilities.push(memoryCapability);
        for (const [pluginId, agentIds] of readers) {
          next.memoryTranscriptReaders.push({ pluginId, reader: { agentIds } });
        }
        const reloadPluginServices = vi.fn(async () => {});
        const handlers = createGatewayReloadHandlers({
          getPluginRegistry: () => registry,
          reloadPluginServices,
          reloadPlugins: async ({ commitRuntime, prepareConfigEffects }) => {
            prepareConfigEffects({ pluginIds: new Set(replaced), channels: new Set() }).retire();
            await commitRuntime();
            registry = next;
            return makePluginReloadResult();
          },
        });
        const nextConfig: OpenClawConfig = { plugins: { entries: { reader: { enabled: true } } } };
        try {
          await handlers.applyHotReload(
            createHotTailPlan({
              changedPaths: ["plugins.entries.reader.enabled"],
              reloadPlugins: true,
              restartServices: new Set(),
            }),
            nextConfig,
            {
              sourceConfig: nextConfig,
              isCurrent: () => true,
              publish: async (commit) => {
                setRuntimeConfigSnapshot(nextConfig, nextConfig);
                await commit();
              },
            },
          );
          if (restarted.length) {
            expect(reloadPluginServices).toHaveBeenCalledExactlyOnceWith(
              nextConfig,
              new Set(restarted),
            );
          } else {
            expect(reloadPluginServices).not.toHaveBeenCalled();
          }
        } finally {
          handlers.stopRestartRetries();
        }
      },
    );
  });
}
