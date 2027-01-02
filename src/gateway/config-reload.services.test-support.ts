import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { ConfigFileSnapshot, OpenClawConfig } from "../config/config.js";
import { hashRuntimeConfigValue } from "../config/runtime-snapshot.js";
import {
  attachRuntimeConfigWriteApplication,
  createRuntimeConfigWriteApplication,
} from "../config/runtime-write-application.js";
import { createTestPluginApi } from "../plugin-sdk/plugin-test-api.js";
import * as sqliteRuntime from "../plugin-sdk/sqlite-runtime.js";
import { PluginHostCleanupTimeoutError } from "../plugins/host-hook-cleanup-timeout.js";
import { getPluginRuntimeGeneration, PluginRuntimeApplicationError } from "../plugins/lifecycle.js";
import type { OpenClawPluginDefinition } from "../plugins/plugin-definition.types.js";
import { getPluginInstance, type PluginInstanceHandle } from "../plugins/plugin-instance-scope.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { withPluginLifecycleLease } from "../plugins/plugin-lifecycle-lease.js";
import { createTestPluginRegistry } from "../plugins/registry-runtime.test-helpers.js";
import {
  createPluginRegistryOwner,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { createServiceRegistration } from "../plugins/services.test-support.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  loadBundledPluginFacade,
  resolveBundledPluginPublicModulePath,
} from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import "../test-utils/prepare-compiled-subprocesses.js";
import { diffGatewayReloadPaths } from "./config-diff.js";
import {
  buildGatewayReloadPlan,
  listConfigReloadRefinementPrefixes,
} from "./config-reload-plan.js";
import {
  closeTestConfigReloaders,
  createReloaderHarness,
  createWriteReloaderHarness,
  flushReload,
  flushWatcherChange,
  makeSnapshot,
  makeWrite,
  makeZeroDebounceHookWrite,
} from "./config-reload.test-support.js";
import {
  PluginAdmittedWorkDeferredError,
  PluginAdmittedWorkTimeoutError,
  PluginSelfTurnReloadDeferredError,
  pluginRetryTimeouts,
} from "./server-plugin-reload-cleanup.js";

const loadedPlugins = await Promise.all(
  ["browser", "workboard", "file-transfer"].map(async (pluginId) => {
    const surface = { pluginId, artifactBasename: "index.ts" };
    const { default: plugin } = await loadBundledPluginFacade<{
      default: OpenClawPluginDefinition;
    }>(surface);
    return { pluginId, plugin, runtimeSource: resolveBundledPluginPublicModulePath(surface) };
  }),
);
const browser = loadedPlugins[0]?.plugin;
const pluginEntries = loadedPlugins.slice(1);

export async function createReadyReloader(...args: Parameters<typeof createReloaderHarness>) {
  const harness = createReloaderHarness(...args);
  await harness.reloader.ready;
  return harness;
}

export function snapshotOf(config: OpenClawConfig, hash?: string) {
  return makeSnapshot({ config, ...(hash === undefined ? {} : { hash }) });
}

export function configWithReload<T extends OpenClawConfig>(config: T) {
  return { gateway: { reload: {} }, ...config };
}

export function expectCalls(count: number, ...callbacks: Array<{ mock: { calls: unknown[] } }>) {
  for (const callback of callbacks) {
    expect(callback).toHaveBeenCalledTimes(count);
  }
}

type Harness = ReturnType<typeof createReloaderHarness>;
function expectApplied(harness: Harness, count: number, config: OpenClawConfig) {
  expect(harness.onHotReload).toHaveBeenCalledTimes(count);
  expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
}

type PluginChange = Parameters<Harness["reloader"]["applyPluginLifecycleChange"]>[0];
export function applyPluginChange(
  harness: Harness,
  config: OpenClawConfig,
  options: Partial<Omit<PluginChange, "config">> = {},
) {
  return harness.reloader.applyPluginLifecycleChange({
    config,
    pluginIds: ["notes"],
    reason: "reload",
    ...options,
  });
}

function serviceRegistrar(registry: ReturnType<typeof createTestRegistry>, pluginId: string) {
  return (service: Parameters<typeof createServiceRegistration>[0]) => {
    registry.services.push(createServiceRegistration(service, { pluginId, origin: "bundled" }));
  };
}

function agentConfig(
  roboclaw: NonNullable<NonNullable<OpenClawConfig["agents"]>["entries"]>[string] = {},
): OpenClawConfig {
  return { agents: { entries: { roboclaw } } };
}

export function registerPluginServiceReloadTests() {
  const emptyRegistry = createTestRegistry([]);
  it("reloads the registered Browser service for control policy without restarting the Gateway", () => {
    if (!browser?.register) {
      throw new Error("Browser plugin must expose its registration entry point");
    }
    const registry = createTestRegistry([]);
    browser.register(
      createTestPluginApi({
        runtime: {
          state: {
            openSyncKeyedStore: () => ({ entries: () => [] }),
            openKeyedStore: vi.fn(),
          },
        } as never,
        registerService: serviceRegistrar(registry, "browser"),
      }),
    );
    registry.reloads.push({
      pluginId: "browser",
      source: "test",
      registration: browser.reload ?? {},
    });
    setActivePluginRegistry(registry);
    try {
      for (const path of [
        "browser.enabled",
        "browser.evaluateEnabled",
        "browser.ssrfPolicy.allowedHostnames",
        "browser.extensionRelay.allowLegacyAuth",
      ]) {
        const plan = buildGatewayReloadPlan([path]);
        expect(plan, path).toMatchObject({
          restartGateway: false,
          restartServices: new Set(["browser-control"]),
          reloadPlugins: false,
          restartChannels: new Set(),
        });
      }
      const profiles = buildGatewayReloadPlan(["browser.profiles.openclaw.headless"]);
      expect(profiles).toMatchObject({ restartGateway: false, restartServices: new Set() });
    } finally {
      setActivePluginRegistry(emptyRegistry);
    }
  });

  it("keeps sandbox tool-policy writes hot with registered Workboard and node workspace services", async () => {
    const serviceRegistry = createTestRegistry([]);
    const disposals: Array<() => void | Promise<void>> = [];
    const storage = vi
      .spyOn(sqliteRuntime, "openSqliteWorkerStore")
      .mockRejectedValue(new Error("Storage is unavailable in the registration-only fixture"));
    try {
      for (const { pluginId, plugin, runtimeSource } of pluginEntries) {
        if (!plugin.register) {
          throw new Error(`${pluginId} must expose its registration entry point`);
        }
        plugin.register(
          createTestPluginApi({
            id: pluginId,
            runtimeSource,
            registerService: serviceRegistrar(serviceRegistry, pluginId),
            registerRuntimeLifecycle({ dispose }) {
              if (dispose) {
                disposals.push(dispose);
              }
            },
          }),
        );
      }
      storage.mockRestore();
      setActivePluginRegistry(serviceRegistry);
      vi.useFakeTimers();
      const initialConfig = agentConfig({ tools: { sandbox: { tools: {} } } });
      const nextConfig = agentConfig({
        tools: { sandbox: { tools: { alsoAllow: ["fixture_read"] } } },
      });
      const harness = createWriteReloaderHarness({ initialConfig });
      await harness.reloader.ready;
      harness.emitWrite(makeWrite(nextConfig, "sandbox-allowlist"));
      await flushReload(harness.reloader);
      expect(harness.onHotReload).toHaveBeenCalledOnce();
      expect(harness.onHotReload.mock.calls[0]?.[0]).toMatchObject({
        changedPaths: ["agents.entries.roboclaw.tools.sandbox.tools.alsoAllow"],
        restartGateway: false,
        restartServices: new Set(),
        reloadPlugins: false,
      });
      expect(harness.onRestart).not.toHaveBeenCalled();

      const sole = agentConfig();
      const cases: Array<[OpenClawConfig, boolean, boolean?, OpenClawConfig?]> = [
        [nextConfig, false],
        [agentConfig({ workspace: "/workspace/new" }), true],
        [{ agents: { defaults: { workspace: "/workspace" }, ...sole.agents } }, true],
        [{ agents: { ownership: "explicit", ...sole.agents } }, true],
        [{ agents: { entries: {} } }, true, false, {}],
        [{ agents: { entries: { roboclaw: {}, added: {} } } }, true],
        [
          { agents: { entries: { roboclaw: {}, added: { decisionModel: "fixture/fast" } } } },
          true,
          true,
        ],
      ];
      for (const [next, reload, plugins = false, before = sole] of cases) {
        for (const [previous, candidate] of [
          [before, next],
          [next, before],
        ] as const) {
          const plan = buildGatewayReloadPlan(
            diffGatewayReloadPaths(previous, candidate, listConfigReloadRefinementPrefixes()),
          );
          expect(plan).toMatchObject({
            restartGateway: false,
            reloadPlugins: plugins,
            restartServices: new Set(reload ? ["file-transfer-workspaces"] : []),
          });
        }
      }
    } finally {
      storage.mockRestore();
      await closeTestConfigReloaders();
      vi.useRealTimers();
      resetPluginRuntimeStateForTest();
      await Promise.all(disposals.map(async (dispose) => await dispose()));
    }
  });
}

export function registerPluginDrainReloadTests(enableRealSkillsRefresh: () => void) {
  describe("plugin replacement", () => {
    beforeEach(enableRealSkillsRefresh);
    afterEach(async () => {
      await closeTestConfigReloaders();
      resetPluginRuntimeStateForTest();
    });

    const pluginConfig = <T extends NonNullable<OpenClawConfig["plugins"]>["entries"]>(
      entries: T,
    ) => ({ plugins: { entries } });
    const codexConfig = (sandbox: string): OpenClawConfig =>
      pluginConfig({ codex: { enabled: true, config: { sandbox } } });
    const codexRuntime = (operationId: string) => ({
      operationId,
      generation: getPluginRuntimeGeneration(),
      pluginIds: ["codex"],
    });
    const drainFailure = (operationId: string, cause?: Error) =>
      new PluginRuntimeApplicationError(
        "admitted work did not settle",
        { ...codexRuntime(operationId), phase: "drain", committed: false },
        { cause },
      );
    describe("plugin drain recovery", () => {
      it("hot-applies model settings without replacing the Codex generation", async () => {
        const initialConfig = pluginConfig({ codex: { enabled: true } });
        let config = initialConfig;
        const harness = await createReadyReloader(async () => snapshotOf(config), {
          initialConfig,
        });

        for (const update of [
          { agents: { defaults: { models: { "openai/gpt-5.6-sol": { alias: "primary" } } } } },
          { agents: { entries: { worker: { model: { primary: "openai/gpt-5.6-sol" } } } } },
          {
            models: {
              providers: { openai: { baseUrl: "https://api.openai.com/v1", models: [] } },
            },
          },
        ] satisfies OpenClawConfig[]) {
          config = { ...initialConfig, ...update };
          await flushWatcherChange(harness);
          expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(false);
          expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(config);
        }
        expect(harness.onHotReload).toHaveBeenCalledTimes(3);
        expect(harness.onRestart).not.toHaveBeenCalled();
      });

      it.each([
        "enable",
        "reload",
        "install",
        "same owner",
        "policy change",
        "package update",
      ] as const)(
        "keeps a busy plugin's pending settings separate from an independent request: %s",
        async (action) => {
          const other = { enabled: action === "reload" };
          const settings = (mode: string, notes = other) =>
            pluginConfig({
              codex: { enabled: true, config: { sandbox: mode } },
              notes,
            });
          const initialConfig = settings("original");
          let config: OpenClawConfig = settings("pending");
          const builder = createTestPluginRegistry();
          const record = createPluginRecord({ id: "codex", source: "/synthetic/codex.ts" });
          builder.registry.plugins.push(record);
          builder.createApi(record, { config: {} });
          setActivePluginRegistry(builder.registry);
          const owner = createPluginRegistryOwner(builder.registry);
          const instance = getPluginInstance(record);
          assert(instance);
          const release = instance.retainWork("prepared-generation-lease");
          const runtime = { ...codexRuntime("notes-activation"), pluginIds: ["notes"] };
          const original = {
            source: "npm" as const,
            version: "1.0.0",
            installedAt: "2026-12-15T00:00:00Z",
          };
          let installed = original;
          const promoteSnapshot = vi.fn(async () => true);
          const harness = await createReadyReloader(async () => snapshotOf(config), {
            initialConfig,
            promoteSnapshot,
            initialPluginInstallRecords: { codex: original },
            readPluginInstallRecords: async () => ({ codex: installed }),
            onHotReload: async (plan, next) => {
              if (
                instance.retainedWorkCount &&
                next.plugins?.entries?.codex?.config?.sandbox === "pending"
              ) {
                throw drainFailure(
                  "pending-settings",
                  new PluginAdmittedWorkDeferredError("busy", [instance]),
                );
              }
              return {
                status: "applied",
                runtime: plan.pluginLifecycle ? runtime : codexRuntime("retry"),
              };
            },
          });
          try {
            await flushWatcherChange(harness);
            expect(harness.onConfigAccepted).not.toHaveBeenCalled();
            config = settings("pending", { enabled: true });
            if (action === "policy change") {
              config.plugins = { ...config.plugins, deny: ["unrelated"] };
            }
            if (action === "package update") {
              installed = { ...original, version: "2.0.0" };
            } else if (action === "install") {
              installed = { ...original, installedAt: "2026-12-16T00:00:00Z" };
            }
            const result = applyPluginChange(harness, config, {
              reason: action === "reload" || action === "install" ? action : "enable",
              pluginIds: action === "same owner" ? ["codex", "notes"] : ["notes"],
            });
            if (
              action === "same owner" ||
              action === "policy change" ||
              action === "package update"
            ) {
              await expect(result).rejects.toThrow("admitted work did not settle");
              expect(harness.onHotReload.mock.lastCall?.[1]).toEqual(config);
              return;
            }
            expect((await result).pluginIds).toEqual(["notes"]);
            expect(harness.onHotReload.mock.lastCall?.[1]).toEqual(
              settings("original", { enabled: true }),
            );
            expect(harness.onConfigAccepted).not.toHaveBeenCalled();
            expect(promoteSnapshot).not.toHaveBeenCalled();
            expect(instance.retainedWorkCount).toBe(1);
            release();
            await flushReload(harness.reloader);
            expect(harness.onConfigAccepted.mock.lastCall?.[0]).toEqual(config);
            expect(harness.onHotReload.mock.lastCall?.[0].changedPaths).toEqual([
              "plugins.entries.codex.config.sandbox",
            ]);
          } finally {
            release();
            await harness.reloader.stop();
            await owner.close();
          }
        },
      );

      const createDrainBudgetHarness = async (mode: "hybrid" | "off", turnHandover = false) => {
        let config: OpenClawConfig = {
          ...codexConfig("read-only"),
          gateway: { reload: { mode } },
        };
        const builder = createTestPluginRegistry();
        const record = createPluginRecord({
          id: "codex",
          source: "/synthetic/codex.ts",
          turnHandover,
        });
        builder.registry.plugins.push(record);
        builder.createApi(record, { config: {} });
        setActivePluginRegistry(builder.registry);
        const owner = createPluginRegistryOwner(builder.registry);
        const instance = getPluginInstance(record);
        assert(instance);
        const original = { source: "npm" as const, version: "1.0.0" };
        let installed = original;
        let outlastBudget = false;
        let selfTurnRefusal: PluginInstanceHandle | undefined;
        let holds = 0;
        const harness = await createReadyReloader(async () => snapshotOf(config), {
          initialConfig: config,
          initialPluginInstallRecords: { codex: original },
          readPluginInstallRecords: async () => ({ codex: installed }),
          onHotReload: async (plan) => {
            const drainSignal = plan.pluginLifecycle?.drainSignal;
            if (drainSignal?.aborted) {
              throw new PluginRuntimeApplicationError(
                "plugin reload wait cancelled",
                { ...codexRuntime("held"), phase: "drain", committed: false },
                { cause: drainSignal.reason },
              );
            }
            const handsOver = turnHandover && plan.drainedPluginInstances?.has(instance);
            if (plan.pluginLifecycle && selfTurnRefusal?.retainedWorkCount) {
              const cause = new PluginSelfTurnReloadDeferredError(selfTurnRefusal);
              throw new PluginRuntimeApplicationError(
                cause.message,
                {
                  ...codexRuntime("held"),
                  pluginIds: [...plan.pluginLifecycle.pluginIds],
                  phase: "prepare",
                  committed: false,
                },
                { cause, retryAfterDrain: true },
              );
            }
            if (handsOver && !instance.pinnedWorkCount && outlastBudget) {
              holds += 1;
              throw new PluginRuntimeApplicationError(
                "admitted work did not settle",
                { ...codexRuntime("held"), phase: "drain", committed: false },
                {
                  cause: new PluginAdmittedWorkTimeoutError(
                    new Set(["codex"]),
                    [instance],
                    new PluginHostCleanupTimeoutError("drain"),
                    20_000,
                  ),
                  retryAfterDrain: true,
                },
              );
            }
            if (handsOver ? instance.pinnedWorkCount : instance.retainedWorkCount) {
              throw new PluginRuntimeApplicationError(
                "admitted work did not settle",
                { ...codexRuntime("held"), phase: "drain", committed: false },
                {
                  cause: new PluginAdmittedWorkDeferredError("busy", [instance]),
                  retryAfterDrain: true,
                },
              );
            }
            return { status: "applied", runtime: codexRuntime("installed") };
          },
        });
        await applyPluginChange(harness, config, { pluginIds: ["codex"], reason: "install" });
        const releaseTurn = instance.retainWork("prepared-generation-lease");
        installed = { ...original, version: "2.0.0" };
        return {
          harness,
          get config() {
            return config;
          },
          set config(next) {
            config = next;
          },
          get instance() {
            return instance;
          },
          holds: () => holds,
          set outlastBudget(next: boolean) {
            outlastBudget = next;
          },
          set selfTurnRefusal(next: PluginInstanceHandle) {
            selfTurnRefusal = next;
          },
          releaseTurn,
          startTurn: (canHandOver = turnHandover) =>
            instance.retainWork("prepared-generation-lease", () => canHandOver),
          close: async () => {
            releaseTurn();
            await harness.reloader.stop();
            await owner.close();
          },
        };
      };

      it.each(["hybrid", "off"] as const)(
        "handles an own-turn reload refusal in %s mode without bumping timeout retries",
        async (mode) => {
          const test = await createDrainBudgetHarness(mode);
          const { harness } = test;
          test.selfTurnRefusal = test.instance;
          try {
            const refusal = await applyPluginChange(harness, test.config, {
              pluginIds: mode === "off" ? ["notes", "codex"] : ["codex"],
              reason: "install",
            }).catch((error: unknown) => error);
            expect(refusal).toBeInstanceOf(PluginRuntimeApplicationError);
            assert(refusal instanceof PluginRuntimeApplicationError);
            expect(refusal.details.committed).toBe(false);
            expect(refusal.retryAfterDrain).toBe(mode !== "off");
            expect(pluginRetryTimeouts.get(test.instance)).toBeUndefined();
            if (mode === "off") {
              expect(refusal.message).toContain(
                "Plugin codex cannot replace itself from its own active turn, and gateway.reload.mode is off",
              );
              expect(refusal.message).toContain("openclaw plugins reload notes codex");
              expect(refusal.message).not.toContain("drain budget");
            }
            expect(harness.onHotReload).toHaveBeenCalledTimes(2);
            test.releaseTurn();
            await flushReload(harness.reloader, 1_000);
            if (mode === "off") {
              expect(harness.onHotReload).toHaveBeenCalledTimes(2);
              return;
            }
            expect(harness.onHotReload).toHaveBeenCalledTimes(3);
            expect(harness.onHotReload.mock.lastCall?.[0].pluginLifecycle).toBeUndefined();
            await expect(harness.onHotReload.mock.results[2]?.value).resolves.toMatchObject({
              status: "applied",
            });
            expect(pluginRetryTimeouts.get(test.instance)).toBeUndefined();
          } finally {
            await test.close();
          }
        },
      );

      it("applies a queued update while an unchanged plugin still holds its own turn", async () => {
        const test = await createDrainBudgetHarness("hybrid");
        const { harness } = test;
        const notes = new PluginInstance("notes");
        const releaseNotes = notes.retainWork("prepared-generation-lease");
        try {
          await expect(
            applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
          ).rejects.toMatchObject({ retryAfterDrain: true });
          test.selfTurnRefusal = notes;
          await expect(applyPluginChange(harness, test.config)).rejects.toMatchObject({
            cause: expect.any(PluginSelfTurnReloadDeferredError),
            retryAfterDrain: true,
          });
          await flushReload(harness.reloader, 1_000);
          test.releaseTurn();
          await flushReload(harness.reloader, 1_000);
          expect(notes.retainedWorkCount).toBe(1);
          const plan = harness.onHotReload.mock.lastCall?.[0];
          expect(plan?.pluginLifecycle).toBeUndefined();
          expect(plan?.changedPaths).toEqual(["plugins.installs.codex.version"]);
          await expect(harness.onHotReload.mock.results.at(-1)?.value).resolves.toMatchObject({
            status: "applied",
          });
        } finally {
          releaseNotes();
          await test.close();
        }
      });

      it.each([
        ["applies", "hybrid", "hybrid"],
        ["leaves explicit recovery for", "off", "off"],
        ["leaves explicit recovery for", "hybrid", "off"],
      ] as const)(
        "%s an installed update refused by the drain budget when reload mode %s becomes %s",
        async (_, initial, persisted) => {
          const test = await createDrainBudgetHarness(initial);
          const { harness } = test;
          try {
            if (persisted !== initial) {
              test.config = { ...test.config, gateway: { reload: { mode: persisted } } };
              await flushWatcherChange(harness);
            }
            await expect(
              applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
            ).rejects.toMatchObject({ retryAfterDrain: persisted !== "off" });
            expect(harness.onHotReload).toHaveBeenCalledTimes(2);
            test.releaseTurn();
            await flushReload(harness.reloader, 1_000);
            if (persisted === "off") {
              expect(harness.onHotReload).toHaveBeenCalledTimes(2);
              return;
            }
            expect(harness.onHotReload).toHaveBeenCalledTimes(3);
            expect(harness.onHotReload.mock.lastCall?.[0].pluginLifecycle).toBeUndefined();
            await expect(harness.onHotReload.mock.results[2]?.value).resolves.toMatchObject({
              status: "applied",
            });
          } finally {
            await test.close();
          }
        },
      );

      it.each([true, false])(
        "retries an installed update under overlapping turns only when the plugin hands them over: %s",
        async (turnHandover) => {
          const test = await createDrainBudgetHarness("hybrid", turnHandover);
          const { harness } = test;
          let releaseCurrent = test.releaseTurn;
          try {
            await expect(
              applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
            ).rejects.toMatchObject({ retryAfterDrain: true });
            const attempts = harness.onHotReload.mock.calls.length;
            const releaseNext = test.startTurn();
            await flushReload(harness.reloader, 1_000);
            expect(harness.onHotReload).toHaveBeenCalledTimes(attempts);
            releaseCurrent();
            releaseCurrent = releaseNext;
            await flushReload(harness.reloader, 1_000);
            expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + (turnHandover ? 1 : 0));
            releaseCurrent();
            await flushReload(harness.reloader, 1_000);
            expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 1);
            await expect(harness.onHotReload.mock.results.at(-1)?.value).resolves.toMatchObject({
              status: "applied",
            });
          } finally {
            releaseCurrent();
            await test.close();
          }
        },
      );

      it("does not hold new runs again while the turn that outlasted the drain budget still runs", async () => {
        const test = await createDrainBudgetHarness("hybrid", true);
        const { harness } = test;
        const releases: Array<() => void> = [];
        try {
          await expect(
            applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
          ).rejects.toMatchObject({ retryAfterDrain: true });
          const releaseLongTurn = test.startTurn();
          releases.push(releaseLongTurn);
          test.outlastBudget = true;
          test.releaseTurn();
          await flushReload(harness.reloader, 1_000);
          expect(test.holds()).toBe(1);
          await flushReload(harness.reloader, 60_000);
          expect(test.holds()).toBe(1);
          test.outlastBudget = false;
          releases.push(test.startTurn());
          releaseLongTurn();
          await flushReload(harness.reloader, 1_000);
          await expect(harness.onHotReload.mock.results.at(-1)?.value).resolves.toMatchObject({
            status: "applied",
          });
        } finally {
          releases.forEach((release) => release());
          await test.close();
        }
      });

      it("stops holding new runs after three failed retries and applies the update once idle", async () => {
        const test = await createDrainBudgetHarness("hybrid", true);
        const { harness } = test;
        let releaseCurrent = test.releaseTurn;
        const passTurnOn = async () => {
          const releaseNext = test.startTurn();
          releaseCurrent();
          releaseCurrent = releaseNext;
          await flushReload(harness.reloader, 1_000);
        };
        const warnings = () =>
          harness.log.warn.mock.calls.filter(([message]) => message.includes("waited three times"));
        try {
          await expect(
            applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
          ).rejects.toMatchObject({ retryAfterDrain: true });
          test.outlastBudget = true;
          for (const holds of [1, 2, 3]) {
            expect(warnings()).toHaveLength(0);
            await passTurnOn();
            expect(test.holds()).toBe(holds);
          }
          expect(warnings()).toHaveLength(1);
          const attempts = harness.onHotReload.mock.calls.length;
          for (let turn = 0; turn < 5; turn += 1) {
            await passTurnOn();
          }
          expect(harness.onHotReload).toHaveBeenCalledTimes(attempts);
          releaseCurrent();
          await flushReload(harness.reloader, 1_000);
          expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 1);
          await expect(harness.onHotReload.mock.results.at(-1)?.value).resolves.toMatchObject({
            status: "applied",
          });
          expect(warnings()).toHaveLength(1);
        } finally {
          releaseCurrent();
          await test.close();
        }
      });

      it("adds no holds for a second saved change and applies the newest one", async () => {
        const test = await createDrainBudgetHarness("hybrid", true);
        const { harness } = test;
        let releaseCurrent = test.releaseTurn;
        const passTurnOn = async () => {
          const releaseNext = test.startTurn();
          releaseCurrent();
          releaseCurrent = releaseNext;
          await flushReload(harness.reloader, 1_000);
        };
        try {
          await expect(
            applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
          ).rejects.toMatchObject({ retryAfterDrain: true });
          test.outlastBudget = true;
          await passTurnOn();
          await passTurnOn();
          expect(test.holds()).toBe(2);
          const newest = { ...codexConfig("workspace-write"), gateway: test.config.gateway };
          test.config = newest;
          await flushWatcherChange(harness);
          expect(test.holds()).toBe(2);
          for (let turn = 0; turn < 4; turn += 1) {
            await passTurnOn();
          }
          expect(test.holds()).toBe(3);
          releaseCurrent();
          await flushReload(harness.reloader, 1_000);
          await expect(harness.onHotReload.mock.results.at(-1)?.value).resolves.toMatchObject({
            status: "applied",
          });
          expect(harness.onHotReload.mock.lastCall?.[1].plugins?.entries?.codex).toEqual(
            newest.plugins?.entries?.codex,
          );
        } finally {
          releaseCurrent();
          await test.close();
        }
      });

      it("keeps a queued installed update after a later explicit wait is cancelled", async () => {
        const test = await createDrainBudgetHarness("hybrid", true);
        const { harness } = test;
        try {
          await expect(
            applyPluginChange(harness, test.config, { pluginIds: ["codex"], reason: "install" }),
          ).rejects.toMatchObject({ retryAfterDrain: true });
          await expect(
            applyPluginChange(harness, test.config, {
              pluginIds: ["codex"],
              waitForDrain: true,
              drainSignal: AbortSignal.abort(),
            }),
          ).rejects.toMatchObject({ retryAfterDrain: false });
          const attempts = harness.onHotReload.mock.calls.length;
          await flushReload(harness.reloader, 1_000);
          expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 1);
          await expect(harness.onHotReload.mock.results.at(-1)?.value).rejects.toMatchObject({
            retryAfterDrain: true,
          });
          test.releaseTurn();
          await flushReload(harness.reloader, 1_000);
          expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 2);
          expect(harness.onHotReload.mock.lastCall?.[0].pluginLifecycle).toBeUndefined();
          await expect(harness.onHotReload.mock.results.at(-1)?.value).resolves.toMatchObject({
            status: "applied",
          });
        } finally {
          await test.close();
        }
      });

      it("hands over only the plugins that were busy when a shared change was deferred", async () => {
        const settings = (first: string, second: string) =>
          pluginConfig({
            first: { enabled: true, config: { mode: first } },
            second: { enabled: true, config: { mode: second } },
          });
        const config = settings("new", "new");
        const builder = createTestPluginRegistry();
        const instances = ["first", "second"].map((id) => {
          const record = createPluginRecord({
            id,
            source: `/synthetic/${id}.ts`,
            turnHandover: true,
          });
          builder.registry.plugins.push(record);
          builder.createApi(record, { config: {} });
          const instance = getPluginInstance(record);
          assert(instance);
          return instance;
        });
        setActivePluginRegistry(builder.registry);
        const owner = createPluginRegistryOwner(builder.registry);
        const [first, second] = instances;
        assert(first && second);
        const release = first.retainWork("prepared-generation-lease");
        let releaseSecond = () => {};
        const harness = await createReadyReloader(async () => snapshotOf(config), {
          initialConfig: settings("old", "old"),
          onHotReload: async () => {
            if (first.retainedWorkCount) {
              throw new PluginRuntimeApplicationError(
                "busy",
                { ...codexRuntime("settled"), phase: "prepare", committed: false },
                { cause: new PluginAdmittedWorkDeferredError("busy", instances) },
              );
            }
            return "applied";
          },
        });
        try {
          await flushWatcherChange(harness);
          releaseSecond = second.retainWork("prepared-generation-lease");
          release();
          await flushReload(harness.reloader, 1_000);
          const plan = harness.onHotReload.mock.lastCall?.[0];
          expect(plan?.drainedPluginInstances?.has(first)).toBe(true);
          expect(plan?.drainedPluginInstances?.has(second)).toBe(false);
        } finally {
          release();
          releaseSecond();
          await harness.reloader.stop();
          await owner.close();
        }
      });

      it("applies ready settings from a mixed plugin edit and retries only the busy owner", async () => {
        const settings = (first: string, second: string) =>
          pluginConfig({
            first: { enabled: true, config: { mode: first } },
            second: { enabled: true, config: { mode: second } },
          });
        const config = settings("new", "new");
        const builder = createTestPluginRegistry();
        const instances = ["first", "second"].map((id) => {
          const record = createPluginRecord({ id, source: `/synthetic/${id}.ts` });
          builder.registry.plugins.push(record);
          builder.createApi(record, { config: {} });
          const instance = getPluginInstance(record);
          assert(instance);
          return instance;
        });
        setActivePluginRegistry(builder.registry);
        const owner = createPluginRegistryOwner(builder.registry);
        const busy = instances[0];
        assert(busy);
        const release = busy.retainWork("prepared-generation-lease");
        const harness = await createReadyReloader(async () => snapshotOf(config), {
          initialConfig: settings("old", "old"),
          onHotReload: async (_plan, next) => {
            if (busy.retainedWorkCount && next.plugins?.entries?.first?.config?.mode === "new") {
              throw new PluginRuntimeApplicationError(
                "busy",
                {
                  operationId: "mixed",
                  generation: getPluginRuntimeGeneration(),
                  phase: "prepare",
                  committed: false,
                  pluginIds: ["first", "second"],
                },
                { cause: new PluginAdmittedWorkDeferredError("busy", instances) },
              );
            }
            return "applied";
          },
        });
        try {
          await flushWatcherChange(harness);
          await flushReload(harness.reloader);
          expect(harness.onConfigApplied.mock.lastCall?.[1]).toEqual(settings("old", "new"));
          expect(harness.onConfigAccepted).not.toHaveBeenCalled();
          expect(busy.retainedWorkCount).toBe(1);
          release();
          await flushReload(harness.reloader);
          expect(harness.onConfigAccepted.mock.lastCall?.[0]).toEqual(config);
          expect(harness.onHotReload.mock.lastCall?.[0].changedPaths).toEqual([
            "plugins.entries.first.config.mode",
          ]);
        } finally {
          release();
          await harness.reloader.stop();
          await owner.close();
        }
      });

      it("does not confirm masked Setup edits in an independent projection or its echo", async () => {
        const pending = codexConfig("workspace-write");
        const retirement = createDeferredCore();
        let write = makeWrite(pending, "pending");
        const harness = await createReadyReloader(async () => write.snapshot, {
          initialConfig: codexConfig("read-only"),
          prepareConfigCandidate: async ({ sourceConfig }) => {
            const effective = { ...sourceConfig };
            delete effective.logging;
            return { runtimeConfig: effective, compareConfig: sourceConfig };
          },
          onHotReload: async () => {
            throw drainFailure(
              "held",
              new PluginAdmittedWorkDeferredError("busy", [], undefined, [retirement.promise]),
            );
          },
        });
        try {
          await flushWatcherChange(harness);
          const edited: OpenClawConfig = {
            ...pending,
            logging: { level: "debug" },
            ui: { seamColor: "#223344" },
          };
          write = makeWrite(edited, "masked");
          const results = [];
          for (const revision of [2, 3]) {
            const receipt = createRuntimeConfigWriteApplication(undefined, {
              allowSourceAcceptance: true,
            });
            receipt.recordConfigChange(pending, edited);
            harness.emitWrite(attachRuntimeConfigWriteApplication({ ...write, revision }, receipt));
            await flushReload(harness.reloader);
            await receipt.result;
            results.push(receipt.activationIssue);
          }
          expect(harness.onNoopConfigCommit.mock.lastCall?.[1]).toEqual({
            ...codexConfig("read-only"),
            ui: edited.ui,
          });
          expect(harness.onConfigAccepted).not.toHaveBeenCalled();
          expect(results).toEqual(["unconfirmed", "unconfirmed"]);
        } finally {
          await harness.reloader.stop();
          retirement.resolve();
        }
      });

      it("applies a later Talk edit while plugin work and cleanup keep the replacement deferred", async () => {
        const initialConfig: OpenClawConfig = {
          ...codexConfig("read-only"),
          agents: { entries: { main: {} } },
        };
        let config = initialConfig;
        let configHash = "initial-config";
        const application = createRuntimeConfigWriteApplication();
        const builder = createTestPluginRegistry();
        const record = createPluginRecord({ id: "codex", source: "/synthetic/codex.ts" });
        builder.registry.plugins.push(record);
        builder.createApi(record, { config: {} });
        setActivePluginRegistry(builder.registry);
        const registryOwner = createPluginRegistryOwner(builder.registry);
        const instance = getPluginInstance(record);
        assert(instance);
        const releaseWork = instance.retainWork();
        const stopBackground = createDeferredCore();
        const polling = instance.lifecycle.runInBackgroundContext(() => stopBackground.promise);
        const cleanup = createDeferredCore();
        let cleanupCall: Promise<void> | undefined;
        const harness = createReloaderHarness(async () => snapshotOf(config, configHash), {
          initialConfig,
          onHotReload: async (plan) => {
            if (plan.reloadPlugins && instance.retainedWorkCount > 0) {
              throw drainFailure(
                "failed-automatic-drain",
                new PluginAdmittedWorkDeferredError(
                  "plugin codex has retained work; the previous plugin generation stays active",
                  [instance],
                ),
              );
            }
            return plan.reloadPlugins
              ? { status: "applied", runtime: codexRuntime("codex-replacement") }
              : "applied";
          },
        });
        try {
          await harness.reloader.ready;
          config = { ...initialConfig, ...codexConfig("workspace-write") };
          configHash = "pending-plugin-config";
          application.recordConfigChange(initialConfig, config);
          harness.emitWrite(
            attachRuntimeConfigWriteApplication(makeWrite(config, configHash), application),
          );
          await flushReload(harness.reloader);
          await expect(application.result).resolves.toMatchObject({
            status: "deferred",
            reason: expect.stringContaining("previous plugin generation stays active"),
            appliesWhen: expect.stringContaining("After the retained plugin work finishes"),
          });
          await flushWatcherChange(harness);
          expect(harness.onHotReload).toHaveBeenCalledTimes(1);
          config = { ...config, agents: { entries: { main: { skills: [] } } } };
          configHash = "pending-plugin-and-skills-config";
          await flushWatcherChange(harness);
          expect(harness.onHotReload).toHaveBeenCalledTimes(2);
          expectCalls(
            0,
            harness.onConfigApplied,
            harness.onConfigAccepted,
            harness.onConfigCandidateCommitted,
            harness.onConfigRevisionApplied,
          );

          const pending = config;
          const talk = { transcription: { provider: "parakeet-local" } };
          config = { ...pending, talk };
          configHash = "pending-plugin-and-talk-config";
          await flushWatcherChange(harness);
          const talkWrite = createRuntimeConfigWriteApplication();
          talkWrite.recordConfigChange(pending, config);
          harness.emitWrite(
            attachRuntimeConfigWriteApplication(
              { ...makeWrite(config, configHash), runtimeRefresh: { includeAuthStoreRefs: false } },
              talkWrite,
            ),
          );
          await flushReload(harness.reloader);
          await expect(talkWrite.result).resolves.toBe("applied");
          const partial = { ...initialConfig, talk };
          expect(harness.onNoopConfigCommit.mock.lastCall?.[1]).toEqual(partial);
          expect(harness.onConfigRevisionApplied.mock.lastCall?.[0]).toBe(
            hashRuntimeConfigValue(partial),
          );
          expect(harness.onConfigAccepted).not.toHaveBeenCalled();
          expect(harness.onHotReload).toHaveBeenCalledTimes(2);

          cleanupCall = instance.runCleanup(() => cleanup.promise);
          releaseWork();
          await flushReload(harness.reloader);
          expect(harness.onHotReload).toHaveBeenCalledTimes(2);

          cleanup.resolve();
          await cleanupCall;
          await flushReload(harness.reloader);
          expect(harness.onHotReload).toHaveBeenCalledTimes(2);
          stopBackground.resolve();
          await polling;
          await flushReload(harness.reloader);
          expectApplied(harness, 3, config);
          expect(harness.onConfigRevisionApplied.mock.lastCall?.[0]).toBe(
            hashRuntimeConfigValue(config),
          );
          expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(true);
          expect(harness.onHotReload.mock.lastCall?.[0].changedPaths).not.toContain(
            "talk.transcription",
          );
          expect(harness.log.error).not.toHaveBeenCalled();
          expect(harness.log.info).toHaveBeenCalledWith(
            expect.stringContaining("config reload deferred:"),
          );
        } finally {
          await harness.reloader.stop();
          releaseWork();
          cleanup.resolve();
          stopBackground.resolve();
          await polling;
          await cleanupCall;
          await registryOwner.close();
        }
      });

      it.each(["explicit wait", "revert", "revert with model edit"] as const)(
        "recovers a failed automatic plugin drain through %s",
        async (recovery) => {
          const initialConfig = codexConfig("read-only");
          let config = codexConfig("workspace-write");
          const failure = drainFailure("failed-automatic-drain");
          const runtime = codexRuntime("explicit-wait-recovery");
          const harness = await createReadyReloader(async () => snapshotOf(config), {
            initialConfig,
            onHotReload: async (plan) => {
              if (plan.reloadPlugins && !plan.pluginLifecycle?.waitForDrain) {
                throw failure;
              }
              return plan.reloadPlugins ? { status: "applied", runtime } : "applied";
            },
          });
          await flushWatcherChange(harness);
          expectCalls(1, harness.onHotReload, harness.log.error);
          expect(harness.onConfigApplied).not.toHaveBeenCalled();

          if (recovery !== "explicit wait") {
            config = {
              ...initialConfig,
              ...(recovery === "revert with model edit"
                ? {
                    agents: {
                      defaults: { models: { "openai/gpt-5.6-sol": { alias: "primary" } } },
                    },
                  }
                : {}),
            };
            await flushWatcherChange(harness);
            expect(harness.onConfigAccepted.mock.lastCall?.[0]).toEqual(config);
            const attempts = harness.onHotReload.mock.calls.length;
            config = { ...config, ...codexConfig("new-settings") };
            await flushWatcherChange(harness);
            expect(harness.onHotReload).toHaveBeenCalledTimes(attempts + 1);
            expect(harness.log.error).toHaveBeenCalledTimes(2);
            return;
          }

          await expect(applyPluginChange(harness, config, { pluginIds: ["codex"] })).rejects.toBe(
            failure,
          );
          expect(harness.onHotReload).toHaveBeenCalledTimes(2);
          const drainSignal = new AbortController().signal;
          await expect(
            applyPluginChange(harness, config, {
              pluginIds: ["codex"],
              waitForDrain: true,
              drainSignal,
            }),
          ).resolves.toBe(runtime);
          expectApplied(harness, 3, config);
          expect(harness.onHotReload.mock.lastCall?.[0].pluginLifecycle).toMatchObject({
            waitForDrain: true,
            drainSignal,
          });

          config = { ...config, agents: { defaults: { model: "openai/gpt-5.6-sol" } } };
          await flushWatcherChange(harness);
          expectApplied(harness, 4, config);
          expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(false);
        },
      );

      it.each([true, false])(
        "applies partial and complete plugin reverts with another plugin edit (%s)",
        async (existingEntries) => {
          const codex = {
            enabled: true,
            config: { sandbox: "read-only", appServer: { args: ["--original"] } },
          };
          const other = { enabled: true, config: { value: "original" } };
          const initialConfig = existingEntries ? pluginConfig({ codex, other }) : {};
          const pendingCodex = {
            ...codex,
            config: { sandbox: "workspace-write", appServer: { args: ["--replacement"] } },
          };
          let config: OpenClawConfig = pluginConfig({
            codex: pendingCodex,
            ...(existingEntries ? { other } : {}),
          });
          const harness = await createReadyReloader(async () => snapshotOf(config), {
            initialConfig,
          });
          harness.onHotReload.mockRejectedValueOnce(drainFailure("failed-codex-drain"));
          await flushWatcherChange(harness);
          expect(harness.onHotReload).toHaveBeenCalledOnce();

          const nextOther = { ...other, config: { value: "replacement" } };
          config = pluginConfig({
            codex: {
              ...pendingCodex,
              config: existingEntries
                ? { ...pendingCodex.config, sandbox: codex.config.sandbox }
                : { appServer: pendingCodex.config.appServer },
            },
            other: nextOther,
          });
          await flushWatcherChange(harness);
          expectApplied(harness, 2, config);
          expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(true);
          expect(harness.onHotReload.mock.lastCall?.[0].changedPaths).toContain(
            existingEntries
              ? "plugins.entries.codex.config.appServer.args"
              : "plugins.entries.codex",
          );
          expectCalls(
            1,
            harness.onConfigApplied,
            harness.onConfigAccepted,
            harness.onConfigCandidateCommitted,
            harness.onConfigRevisionApplied,
          );
          expect(harness.onConfigAccepted.mock.lastCall?.[0]).toEqual(config);

          config = pluginConfig({ ...(existingEntries ? { codex } : {}), other: nextOther });
          await flushWatcherChange(harness);
          expectApplied(harness, 3, config);
          expect(harness.onHotReload.mock.lastCall?.[0].reloadPlugins).toBe(true);
          expect(harness.log.error).toHaveBeenCalledOnce();
        },
      );
    });

    describe("plugin observations", () => {
      const runtime = { operationId: "manual", generation: 1, pluginIds: ["notes"] };
      const failure = () =>
        new PluginRuntimeApplicationError("candidate activation failed", {
          ...runtime,
          phase: "activate",
          committed: false,
        });

      it.each(["none", "file-before", "file-during", "write-during"] as const)(
        "retains real work after manual failure: %s",
        async (event) => {
          const config: OpenClawConfig = {};
          const write = makeZeroDebounceHookWrite("next");
          let snapshot = snapshotOf(config, "initial");
          const entered = createDeferred();
          const release = createDeferred();
          const error = failure();
          let reject = false;
          const harness = await createReadyReloader(async () => snapshot, {
            initialConfig: config,
            onHotReload: async (plan) => {
              if (plan.pluginLifecycle && reject) {
                entered.resolve();
                await release.promise;
                throw error;
              }
              return plan.pluginLifecycle ? { status: "applied", runtime } : "applied";
            },
          });
          const reload = (sourceConfig = config) =>
            withPluginLifecycleLease({}, () => applyPluginChange(harness, sourceConfig));
          await expect(reload()).resolves.toEqual(runtime);
          harness.onConfigAccepted.mockClear();
          if (event === "file-before") {
            snapshot = write.snapshot;
            harness.watcher.emit("change");
          }
          reject = true;
          const result = reload(snapshot.sourceConfig).catch((caught: unknown) => caught);
          try {
            await entered.promise;
            if (event === "file-during" || event === "write-during") {
              snapshot = write.snapshot;
              if (event === "write-during") {
                harness.emitWrite(write);
              } else {
                harness.watcher.emit("change");
              }
              await vi.advanceTimersByTimeAsync(0);
            }
            release.resolve();
            expect(await result).toBe(error);
            await flushReload(harness.reloader);
            expect(harness.onConfigAccepted).toHaveBeenCalledTimes(event === "none" ? 0 : 1);
            if (event !== "none") {
              expect(harness.onConfigAccepted.mock.calls[0]?.[2]).toEqual(write.sourceConfig);
            }
            harness.onConfigAccepted.mockClear();
            harness.watcher.emit("change");
            await flushReload(harness.reloader);
            expect(harness.onConfigAccepted).toHaveBeenCalledOnce();
          } finally {
            release.resolve();
            await result;
          }
        },
      );

      it.each(["resolve", "reject"] as const)(
        "discards stale reads after manual failure: %s",
        async (outcome) => {
          const initialRead = createDeferred<ConfigFileSnapshot>();
          const config: OpenClawConfig = {};
          const snapshot = snapshotOf(config, "same");
          const readSnapshot = vi
            .fn<() => Promise<ConfigFileSnapshot>>()
            .mockImplementationOnce(() => initialRead.promise)
            .mockResolvedValue(snapshot);
          const error = failure();
          const harness = await createReadyReloader(readSnapshot, {
            initialConfig: config,
            onHotReload: async () => {
              throw error;
            },
          });
          harness.watcher.emit("ready");
          await expect(
            withPluginLifecycleLease({}, () => applyPluginChange(harness, config)),
          ).rejects.toBe(error);
          if (outcome === "reject") {
            initialRead.reject(new Error("old read failed"));
          } else {
            initialRead.resolve(makeSnapshot({ exists: false, valid: false }));
          }
          await flushReload(harness.reloader);
          expect(readSnapshot).toHaveBeenCalledTimes(2);
          expect(harness.onConfigAccepted).not.toHaveBeenCalled();
        },
      );
    });
  });
}
