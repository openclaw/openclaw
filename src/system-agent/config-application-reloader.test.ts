import fs from "node:fs";
import path from "node:path";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import type { PreparedModelRuntimeLease } from "../agents/prepared-model-runtime.types.js";
import { readConfigFileSnapshot } from "../config/config.js";
import {
  getRuntimeConfigSnapshot,
  registerRuntimeConfigWriteListener,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { getRuntimeConfigWriteApplication } from "../config/runtime-write-application.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { startGatewayConfigReloader } from "../gateway/config-reload.js";
import { ownedConfigReloadOptions } from "../gateway/config-reload.test-support.js";
import { installWatcherMock } from "../gateway/config-reload.watcher.test-support.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import * as pluginLifecycleLease from "../plugins/plugin-lifecycle-lease.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { clearActivePluginRegistry, resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createSetupReloadPluginFixture,
  setupReloadModelConfig,
} from "./config-application-plugin.test-support.js";
import { executeSystemAgentOperation } from "./operations-execute.js";

// mock-isolation: Audit persistence is independent of config persistence and plugin replacement.
vi.mock("./audit.js", () => ({ appendSystemAgentAuditEntry: vi.fn() }));

beforeEach(async () => {
  await resetPreparedModelRuntimeSnapshotsForTest();
  resetPluginRuntimeStateForTest();
  resetGatewayWorkAdmission();
});
afterEach(async () => {
  await clearActivePluginRegistry();
  clearPluginMetadataLifecycleCaches();
  resetGatewayWorkAdmission();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("reports a saved Setup edit while a resolved plugin tool is retained, then replaces it after the turn ends", async ({
  signal,
}) => {
  await withOpenClawTestState({ label: "setup-real-plugin-reload" }, async (state) => {
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    const pluginId = "setup-config-probe";
    const toolName = "setup_config_probe";
    const factoryEvent = `setup-probe-factory:${state.root}`;
    let factoryCalls = 0;
    const onFactory = () => {
      factoryCalls += 1;
    };
    process.on(factoryEvent, onFactory);
    using factoryObserver = {
      get calls() {
        return factoryCalls;
      },
      [Symbol.dispose]: () => {
        process.off(factoryEvent, onFactory);
      },
    };
    const writePlugin = (id: string, manifest: object, code: string) => {
      const root = state.path("plugins", id);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(
        path.join(root, "openclaw.plugin.json"),
        JSON.stringify({ id, ...manifest }),
      );
      const file = path.join(root, "index.cjs");
      fs.writeFileSync(
        file,
        `module.exports = { id: ${JSON.stringify(id)}, register(api) { ${code} } };`,
      );
      return file;
    };
    const toolFile = writePlugin(
      pluginId,
      {
        contracts: { tools: [toolName] },
        configSchema: {
          type: "object",
          additionalProperties: false,
          properties: { message: { type: "string" } },
        },
      },
      `const message = api.pluginConfig.message;
        api.registerTool(() => { process.emit(${JSON.stringify(factoryEvent)}); return ({ name: ${JSON.stringify(toolName)}, description: "Read captured configuration",
        parameters: { type: "object", properties: {} }, async execute() {
          return { content: [{ type: "text", text: message }] };
        } }); }, { names: [${JSON.stringify(toolName)}] });`,
    );
    const providerFile = writePlugin(
      "fixture-provider",
      {
        providers: ["fixture"],
        configSchema: { type: "object", properties: {} },
      },
      "",
    );
    const initial: OpenClawConfig = {
      ...setupReloadModelConfig(state.workspaceDir),
      gateway: { mode: "local" },
      plugins: {
        allow: [pluginId, "fixture-provider"],
        load: { paths: [toolFile, providerFile] },
        slots: { memory: "none" },
        entries: {
          [pluginId]: { enabled: true, config: { message: "before" } },
          "fixture-provider": { enabled: true },
        },
      },
      tools: { allow: [toolName] },
    };
    await using fixture = await createSetupReloadPluginFixture(state, initial);
    await fixture.publish();
    const record = fixture.initial.pluginRegistry.plugins.find(({ id }) => id === pluginId);
    assert(record);
    const instance = getPluginInstance(record);
    assert(
      instance,
      JSON.stringify({
        status: record.status,
        error: record.error,
        source: record.source,
        logs: fixture.log.error.mock.calls,
      }),
    );
    let lease: PreparedModelRuntimeLease | undefined = await fixture.acquireTurn();
    expect(factoryObserver.calls).toBe(0);
    expect(instance.retainedWorkCount, JSON.stringify(instance.retentionSnapshot())).toBe(0);
    expect(lease.run(() => fixture.tools("not-allowed-probe", lease))).toEqual([]);
    expect(instance.retainedWorkCount).toBe(0);
    expect(factoryObserver.calls).toBe(0);
    const heldTool = lease.run(() =>
      fixture.tools(toolName, lease).find(({ name }) => name === toolName),
    );
    assert(heldTool);
    expect(factoryObserver.calls).toBe(1);
    expect(lease.snapshot.pluginRegistry?.plugins.find(({ id }) => id === pluginId)).toBe(record);
    expect(instance.retainedWorkCount).toBe(1);
    const expectHeldValue = () =>
      lease!.run(async () => {
        await expect(heldTool.execute("probe-before", {})).resolves.toMatchObject({
          content: [{ type: "text", text: "before" }],
        });
      });
    await expectHeldValue();
    const watcher = installWatcherMock();
    const startWatcher = watcher.adapter.start;
    watcher.adapter.start = vi.fn(async () => {
      await startWatcher();
      watcher.emit("ready");
    });
    const clock = createGatewaySchedulerClock(Date.now());
    let scheduled = createDeferredCore();
    const scheduler = createTestGatewayScheduler({
      ...clock.clock,
      arm: (run, delay) => {
        const cancel = clock.clock.arm(run, delay);
        scheduled.resolve();
        return cancel;
      },
    });
    const wakeNext = async () => {
      if (clock.armedAtMs === null) {
        await racePromiseWithAbortSignal(scheduled.promise, signal);
      }
      scheduled = createDeferredCore();
      await clock.wake();
    };
    const applied = createDeferredCore();
    const reloadLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const onHotReload: Parameters<typeof startGatewayConfigReloader>[0]["onHotReload"] = async (
      plan,
      next,
      ownership,
    ) => {
      await ownership.checkpoint();
      const result = await fixture.reload(next, plan.changedPaths, undefined, () => {
        ownership.publishRuntimeEnv();
        setRuntimeConfigSnapshot(next);
        ownership.markRuntimeCommitted(next, plan);
      });
      return { status: "applied", runtime: result.runtime };
    };
    const reloader = startGatewayConfigReloader({
      ...(await ownedConfigReloadOptions(await readConfigFileSnapshot(), state.configPath)),
      scheduler,
      readSnapshot: () => readConfigFileSnapshot(),
      onHotReload,
      onNoopConfigCommit: async () => {},
      onConfigApplied: () => {
        applied.resolve();
      },
      onRestart: () => {
        throw new Error("fixture must hot reload");
      },
      log: reloadLog,
    });
    try {
      await reloader.ready;
      const logs: string[] = [];
      const runtime = {
        log: (...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        },
        error: (...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        },
        exit: (code: number) => {
          throw new Error(`Unexpected exit: ${code}`);
        },
      };
      const operation = executeSystemAgentOperation(
        { kind: "config-set", path: `plugins.entries.${pluginId}.config.message`, value: "after" },
        runtime,
        { approved: true },
      );
      await wakeNext();
      const result = await racePromiseWithAbortSignal(operation, signal);
      expect(result.runtimeApplication, JSON.stringify(reloadLog.error.mock.calls)).toMatchObject({
        status: "deferred",
      });
      expect(logs.join("\n")).toContain("Saved; waiting to apply");
      expect(instance.retainedWorkCount).toBe(1);
      expect(fixture.registryOwner.registry.plugins.find(({ id }) => id === pluginId)).toBe(record);
      await expectHeldValue();
      const saved: OpenClawConfig = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
      expect(saved.plugins?.entries?.[pluginId]?.config?.message).toBe("after");
      await lease[Symbol.asyncDispose]();
      lease = undefined;
      await wakeNext();
      await racePromiseWithAbortSignal(applied.promise, signal);
      expect(fixture.registryOwner.registry.plugins.find(({ id }) => id === pluginId)).not.toBe(
        record,
      );
      await fixture.refresh(saved);
      await using nextLease = await fixture.acquireTurn();
      await nextLease.run(async () => {
        const nextTool = fixture
          .tools(toolName, nextLease, saved)
          .find(({ name }) => name === toolName);
        assert(nextTool);
        await expect(nextTool.execute("probe-after", {})).resolves.toMatchObject({
          content: [{ type: "text", text: "after" }],
        });
      });
    } finally {
      await lease?.[Symbol.asyncDispose]();
      await reloader.stop();
      await scheduler.stop();
      watcher.restore();
    }
  });
});

it.for([
  {
    name: "ordinary logging change with automatic reload enabled",
    initial: { gateway: { mode: "local" }, logging: { level: "info" } },
    path: "logging.level",
    value: "debug",
    saved: { logging: { level: "debug" } },
    runtimeApplied: true,
    enabled: true,
  },
  {
    name: "turn off automatic reload from explicit hybrid",
    initial: { gateway: { mode: "local", reload: { mode: "hybrid" } } },
    path: "gateway.reload.mode",
    value: "off",
    saved: { gateway: { reload: { mode: "off" } } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "turn off automatic reload from default",
    initial: { gateway: { mode: "local" } },
    path: "gateway.reload.mode",
    value: "off",
    saved: { gateway: { reload: { mode: "off" } } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "turn automatic reload back on",
    initial: { gateway: { mode: "local", reload: { mode: "off" } } },
    path: "gateway.reload.mode",
    value: "hybrid",
    saved: { gateway: { reload: { mode: "hybrid" } } },
    runtimeApplied: true,
    enabled: true,
  },
  {
    name: "client setting with automatic reload off",
    initial: { gateway: { mode: "local", reload: { mode: "off" } } },
    path: "gateway.remote.sshIdentity",
    value: "synthetic-work-key",
    saved: { gateway: { remote: { sshIdentity: "synthetic-work-key" } } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "display setting with automatic reload off",
    initial: { gateway: { mode: "local", reload: { mode: "off" } } },
    path: "ui.seamColor",
    value: "#334455",
    saved: { ui: { seamColor: "#334455" } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "logging setting with automatic reload off",
    initial: { gateway: { mode: "local", reload: { mode: "off" } }, logging: { level: "info" } },
    path: "logging.level",
    value: "debug",
    saved: { logging: { level: "debug" } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "hot setting with automatic reload on",
    initial: { gateway: { mode: "local", controlUi: { enabled: false } } },
    path: "gateway.controlUi.enabled",
    value: "true",
    saved: { gateway: { controlUi: { enabled: true } } },
    runtimeApplied: true,
    enabled: true,
  },
  {
    name: "hot setting with automatic reload off",
    initial: { gateway: { mode: "local", reload: { mode: "off" }, controlUi: { enabled: false } } },
    path: "gateway.controlUi.enabled",
    value: "true",
    saved: { gateway: { controlUi: { enabled: true } } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "restart-required setting with automatic reload off",
    initial: {
      gateway: {
        mode: "local",
        reload: { mode: "off" },
        bind: "lan",
        auth: { mode: "token", token: "synthetic-test-only" },
      },
    },
    path: "gateway.bind",
    value: "loopback",
    saved: { gateway: { bind: "loopback" } },
    runtimeApplied: false,
    enabled: false,
  },
] satisfies Array<{
  name: string;
  initial: OpenClawConfig;
  path: string;
  value: string;
  saved: OpenClawConfig;
  runtimeApplied: boolean;
  enabled: boolean;
}>)(
  "acknowledges a saved Setup write while the Gateway waits for its plugin lifecycle lease: $name",
  async (scenario, { signal }) => {
    await withOpenClawTestState({ label: "setup-held-lifecycle-lease" }, async (state) => {
      const initial = scenario.initial;
      await state.writeConfig(initial);
      setRuntimeConfigSnapshot(initial);
      const watcher = installWatcherMock();
      const startWatcher = watcher.adapter.start;
      watcher.adapter.start = vi.fn(async () => {
        await startWatcher();
        watcher.emit("ready");
      });
      const scheduler = createTestGatewayScheduler("fake-timers");
      const accepted = createDeferredCore<{ source: OpenClawConfig; runtimeApplied: boolean }>();
      const reloadPolicy = createDeferredCore<boolean>();
      let waitingForCommit = false;
      const onReloadEnabledChange = (enabled: boolean) => {
        if (waitingForCommit) {
          reloadPolicy.resolve(enabled);
        }
      };
      const applyRuntime: Parameters<typeof startGatewayConfigReloader>[0]["onHotReload"] = async (
        plan,
        next,
        ownership,
      ) => {
        await ownership.checkpoint();
        ownership.publishRuntimeEnv();
        setRuntimeConfigSnapshot(next);
        ownership.markRuntimeCommitted(next, plan);
        return "applied";
      };
      const reloader = startGatewayConfigReloader({
        ...(await ownedConfigReloadOptions(await readConfigFileSnapshot(), state.configPath)),
        scheduler,
        readSnapshot: () => readConfigFileSnapshot(),
        onHotReload: applyRuntime,
        onNoopConfigCommit: applyRuntime,
        onConfigAccepted: (_next, _ownership, source, acceptance) => {
          if (waitingForCommit) {
            accepted.resolve({ source, runtimeApplied: acceptance.runtimeApplied });
          }
        },
        onReloadEnabledChange,
        onRestart: () => {
          throw new Error("fixture must hot reload");
        },
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      });
      const held = createDeferredCore<(elapsedMs: number) => void>();
      const release = createDeferredCore();
      const log = vi.fn();
      const runtime = {
        log,
        error: vi.fn(),
        exit: (code: number) => {
          throw new Error("Unexpected exit: " + code);
        },
      };
      let operation: ReturnType<typeof executeSystemAgentOperation> | undefined;
      let receipt: ReturnType<typeof getRuntimeConfigWriteApplication>;
      const unsubscribe = registerRuntimeConfigWriteListener((event) => {
        receipt = getRuntimeConfigWriteApplication(event);
      });
      try {
        await reloader.ready;
        waitingForCommit = true;
        const beforeRuntime = structuredClone(getRuntimeConfigSnapshot());
        expect(beforeRuntime).toMatchObject(initial);
        const withLease = pluginLifecycleLease.withPluginLifecycleLeaseAsync;
        let blocked = false;
        vi.spyOn(pluginLifecycleLease, "withPluginLifecycleLeaseAsync").mockImplementation(
          async (options, run) => {
            if (!blocked && options.onHeld) {
              blocked = true;
              held.resolve(options.onHeld);
              await release.promise;
            }
            return await withLease(options, run);
          },
        );
        operation = executeSystemAgentOperation(
          { kind: "config-set", path: scenario.path, value: scenario.value },
          runtime,
          { approved: true },
        );
        const settled = vi.fn();
        void operation.then(settled, () => {});
        const onHeld = await racePromiseWithAbortSignal(held.promise, signal);
        assert(receipt);
        const receiptSettled = vi.fn();
        void receipt.result.then(receiptSettled);
        onHeld(4_999);
        await Promise.resolve();
        expect(receiptSettled).not.toHaveBeenCalled();
        onHeld(5_000);
        expect(await racePromiseWithAbortSignal(receipt.result, signal)).toMatchObject({
          status: "deferred",
        });
        const result = await racePromiseWithAbortSignal(operation, signal);
        expect(result).toMatchObject({
          applied: true,
          runtimeApplication: {
            status: "deferred",
            reason: expect.stringContaining("plugin lifecycle lease"),
            appliesWhen: expect.stringContaining("No retry is needed."),
          },
        });
        const reply = log.mock.calls.flat().join("\n");
        expect(reply).toContain("Saved; waiting to apply");
        expect(reply).not.toContain("Saved and applied");
        if (!scenario.enabled) {
          expect(result.runtimeApplication).toMatchObject({
            status: "deferred",
            appliesWhen: expect.stringContaining(
              "Changing the reload mode alone does not require a restart",
            ),
          });
          expect(reply).toContain("Changing the reload mode alone does not require a restart");
          expect(reply).not.toContain("Restart the Gateway to apply the saved change");
          if (scenario.path !== "gateway.reload.mode") {
            expect(reply).toContain("settings requiring runtime activation");
          }
        } else {
          expect(reply).toContain("processed automatically");
          expect(reply).not.toContain("Automatic reload is off");
        }
        expect(getRuntimeConfigSnapshot()).toEqual(beforeRuntime);
        expect(JSON.parse(fs.readFileSync(state.configPath, "utf8"))).toMatchObject(scenario.saved);
        release.resolve();
        expect(await racePromiseWithAbortSignal(accepted.promise, signal)).toMatchObject({
          source: scenario.saved,
          runtimeApplied: scenario.runtimeApplied,
        });
        expect(await racePromiseWithAbortSignal(reloadPolicy.promise, signal)).toBe(
          scenario.enabled,
        );
        if (scenario.runtimeApplied) {
          expect(getRuntimeConfigSnapshot()).toMatchObject(scenario.saved);
        } else {
          expect(getRuntimeConfigSnapshot()).toEqual(beforeRuntime);
        }
        expect(settled).toHaveBeenCalledExactlyOnceWith(result);
        expect(receiptSettled).toHaveBeenCalledTimes(1);
      } finally {
        unsubscribe();
        release.resolve();
        await reloader.stop();
        await scheduler.stop();
        await operation?.catch(() => {});
        watcher.restore();
      }
    });
  },
);
