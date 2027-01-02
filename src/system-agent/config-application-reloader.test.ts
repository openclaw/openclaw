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
    assert(instance);
    let lease: PreparedModelRuntimeLease | undefined = await fixture.acquireTurn();
    expect(factoryObserver.calls).toBe(0);
    expect(instance.retainedWorkCount).toBe(0);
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
      expect(
        typeof result.runtimeApplication === "object" &&
          result.runtimeApplication.status === "deferred",
      ).toBe(true);
      expect(logs.join("\n").includes("Saved; waiting to apply")).toBe(true);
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

const writes: {
  name: string;
  initial: OpenClawConfig;
  path: string;
  value: string;
  saved: OpenClawConfig;
  runtimeApplied: boolean;
  enabled: boolean;
}[] = [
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
  {
    name: "whole gateway with port and reload disabled",
    initial: {},
    path: "gateway",
    value: '{"port":19001,"reload":{"mode":"off"}}',
    saved: { gateway: { port: 19001, reload: { mode: "off" } } },
    runtimeApplied: false,
    enabled: false,
  },
  {
    name: "whole gateway with bind and reload disabled",
    initial: { gateway: { bind: "lan", auth: { mode: "token", token: "synthetic-test-only" } } },
    path: "gateway",
    value:
      '{"bind":"loopback","reload":{"mode":"off"},"auth":{"mode":"token","token":"synthetic-test-only"}}',
    saved: { gateway: { bind: "loopback", reload: { mode: "off" } } },
    runtimeApplied: false,
    enabled: false,
  },
];

it.for(
  writes.flatMap((scenario) => {
    const waits = ["held"];
    if (!scenario.enabled) {
      waits.push("free");
      if (scenario.path === "gateway.reload.mode") {
        waits.push("short");
      }
    }
    return waits.map((wait) => ({ wait, scenario, name: scenario.name }));
  }),
)(
  "reports a saved Setup write with a $wait lifecycle lease: $name",
  async ({ wait, scenario }, { signal }) => {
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
            if (wait !== "free" && !blocked && options.onHeld) {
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
        const visible = vi.fn();
        void operation.then(visible, () => {});
        if (wait !== "free") {
          const onHeld = await racePromiseWithAbortSignal(held.promise, signal);
          assert(receipt);
          const acknowledged = vi.fn();
          void receipt.result.then(acknowledged);
          onHeld(4_999);
          await Promise.resolve();
          expect(acknowledged).not.toHaveBeenCalled();
          if (wait === "held") {
            onHeld(5_000);
            const early = await racePromiseWithAbortSignal(receipt.result, signal);
            expect(typeof early === "object" && early.status === "deferred").toBe(true);
            onHeld(7_000);
          } else {
            release.resolve();
          }
        }
        const result = await racePromiseWithAbortSignal(operation, signal);
        expect(result.applied).toBe(true);
        const reply = log.mock.calls.flat().join("\n");
        expect(reply.includes("Saved and applied")).toBe(false);
        if (wait === "held") {
          const status = result.runtimeApplication;
          assert(typeof status === "object" && status.status === "deferred");
          expect(status.reason.includes("plugin lifecycle lease")).toBe(true);
          expect(status.appliesWhen.includes("No retry is needed.")).toBe(true);
          expect(reply.includes("Saved; waiting to apply")).toBe(true);
          expect(reply.includes("Changing the reload mode alone does not require a restart")).toBe(
            !scenario.enabled,
          );
          expect(reply.includes("Restart the Gateway to apply the saved change")).toBe(false);
          expect(reply.includes("settings requiring runtime activation")).toBe(!scenario.enabled);
          expect(reply.includes("processed automatically")).toBe(scenario.enabled);
        } else {
          expect(result.runtimeApplication).toBe("source-accepted-reload-off");
          expect(/Gateway accepted/i.test(reply) && /automatic reload is off/i.test(reply)).toBe(
            true,
          );
          expect(/failed|not confirmed|retry|inspect|waiting to apply/i.test(reply)).toBe(false);
          const conditional = [
            "logging.level",
            "ui.seamColor",
            "gateway.remote.sshIdentity",
          ].includes(scenario.path);
          expect(/restart the gateway if it uses/i.test(reply)).toBe(conditional);
          expect(/restart the gateway to apply/i.test(reply)).toBe(
            !conditional && scenario.path !== "gateway.reload.mode",
          );
          if (scenario.path === "gateway.reload.mode") {
            expect(/restart/i.test(reply)).toBe(false);
          }
        }
        if (scenario.saved.gateway?.port === 19001) {
          expect(reply.includes("gateway install --force --port 19001")).toBe(true);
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
        expect(visible.mock.calls.length).toBe(1);
        expect(log.mock.calls.filter((call) => call.join(" ").includes("Saved")).length).toBe(1);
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
