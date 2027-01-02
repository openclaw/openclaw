import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished as registerTestCleanup, vi } from "vitest";
import WebSocket from "ws";
import { createDeferred } from "../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import * as configFileSource from "../config/source-file.js";
import { onTrustedInternalDiagnosticEvent } from "../infra/diagnostic-events.js";
import { markTrustedOtelDiagnosticListener } from "../infra/diagnostic-otel-listener-provenance.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import * as packageRoots from "../infra/openclaw-root.js";
import { markGatewayRestartHandled } from "../infra/restart.js";
import { getGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { captureEnv } from "../test-utils/env.js";
import { createWatcherMock } from "./config-reload.watcher.test-support.js";
import {
  CHANNEL_BINDING_IDS,
  INSTANCE_BINDING_PROBE_METHOD,
  type ChannelBindingProof,
  type InstanceBindingProbeCoordinator,
  type InstanceBindingProbeResult,
} from "./server-plugins.lifecycle.test-fixtures.js";
import {
  closePluginGateway,
  prepareInstanceBindingFixture,
  installInstanceBindingConfigIo,
  observePostReadyStartupMaintenance,
  patchInstanceBindingTestConfig,
  requireBoundRuntime,
  requestInstanceBindingProbe as readProbe,
  requestSettledInstanceBindingProbe as settledProbe,
  reloadPlugin,
  reloadInstanceBindingAfterServiceDeadline,
  startPluginGateway,
} from "./server-plugins.lifecycle.test-support.js";
import {
  connectReq,
  connectWebchatClient,
  installGatewayTestHooks,
  rpcReq,
  startTestGatewayServer,
} from "./test-helpers.server.js";

vi.doUnmock("../plugins/loader.js");

installGatewayTestHooks({ scope: "suite" });
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
let restoreChannelRuntimeLoader: (() => void) | undefined;

async function prepareBinding(options?: Parameters<typeof prepareInstanceBindingFixture>[1]) {
  const fixture = await prepareInstanceBindingFixture(
    tempDirs.make("openclaw-instance-binding-"),
    options,
  );
  restoreChannelRuntimeLoader = fixture.restoreChannelRuntimeLoader;
  return fixture;
}

installInstanceBindingConfigIo();

function controlRpcOwnedConfigWatcher(configPath: string) {
  const createConfigFileAdapter = configFileSource.createConfigFileAdapter;
  const configWatcher = vi
    .spyOn(configFileSource, "createConfigFileAdapter")
    .mockImplementation((options) => {
      if (options.path !== configPath) {
        return createConfigFileAdapter(options);
      }
      const watcher = createWatcherMock();
      const adapter = watcher.attach(options);
      return {
        ...adapter,
        async start() {
          await adapter.start();
          queueMicrotask(() => watcher.emit("ready"));
        },
      };
    });
  registerTestCleanup(() => configWatcher.mockRestore());
}

describe("gateway plugin instance bindings", () => {
  let activeServer: Awaited<ReturnType<typeof startTestGatewayServer>> | undefined;
  let adminSocket: Awaited<ReturnType<typeof connectWebchatClient>> | undefined;
  const finishServiceStops: Array<() => void> = [];

  async function startServer(options: Parameters<typeof startTestGatewayServer>[1]) {
    const started = await startPluginGateway(options);
    activeServer = started.server;
    return started;
  }

  async function connectAdmin(port: number) {
    adminSocket = await connectWebchatClient({ port, scopes: ["operator.admin"] });
    return adminSocket;
  }

  async function expectReplacement(
    coordinator: InstanceBindingProbeCoordinator,
    since: number,
    previous: InstanceBindingProbeResult,
  ) {
    const { runtime } = await requireBoundRuntime(coordinator, since);
    const probe = await readProbe(runtime);
    expect(probe.registryId).not.toBe(previous.registryId);
    expect(probe).toMatchObject(bindingIds(previous));
  }

  const bindingIds = ({ sessionsId, placementId }: InstanceBindingProbeResult) => ({
    sessionsId,
    placementId,
  });

  let channelProof: ChannelBindingProof | undefined;
  let channelEnv: ReturnType<typeof captureEnv> | undefined;

  afterEach(async () => {
    markGatewayRestartHandled();
    for (const finish of finishServiceStops.splice(0)) {
      finish();
    }
    try {
      await closePluginGateway(activeServer, adminSocket);
    } finally {
      activeServer = undefined;
      adminSocket = undefined;
      restoreChannelRuntimeLoader?.();
      restoreChannelRuntimeLoader = undefined;
      channelEnv?.restore();
      channelEnv = undefined;
      if (channelProof) {
        const proof = channelProof;
        channelProof = undefined;
        expect
          .soft(proof.monitors.every((monitor) => monitor.stopped && monitor.abortSignal.aborted))
          .toBe(true);
      }
    }
  });

  it.each([false, true])(
    "keeps update ownership in real handshakes after attachment and reload (host=%s)",
    { timeout: 600_000 },
    async (hostOwned) => {
      await prepareBinding();
      const root = tempDirs.make("openclaw-update-owner-");
      if (hostOwned) {
        await fs.writeFile(
          path.join(root, "openclaw-install-owner.json"),
          JSON.stringify({
            schemaVersion: 1,
            owner: "macos-app",
            displayName: "Example app",
            updateHint: "Update through the example app.",
          }),
        );
      }
      const rootProbe = vi
        .spyOn(packageRoots, "resolveOpenClawPackageRootSync")
        .mockReturnValue(root);
      registerTestCleanup(() => rootProbe.mockRestore());
      const maintenance = await observePostReadyStartupMaintenance();
      const { server, port } = await startServer({ sidecarStartup: "start" });
      await server.startupSettled;
      await maintenance.settled;
      const checkHandshake = async (scopes = ["operator.admin"]) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`);
        try {
          const response = await connectReq(socket, { scopes });
          expect(response.ok).toBe(true);
          if (!scopes.includes("operator.admin")) {
            expect(response.payload).toMatchObject({
              auth: { scopes: expect.arrayContaining(["operator.read"]) },
            });
            expect(response.payload).toMatchObject({
              auth: { scopes: expect.not.arrayContaining(["operator.admin"]) },
            });
          }
          expect(response.payload).toMatchObject({
            features: {
              methods: expect.arrayContaining([INSTANCE_BINDING_PROBE_METHOD, "update.status"]),
            },
          });
          expect(response.payload).toMatchObject({
            features: {
              methods: hostOwned
                ? expect.not.arrayContaining(["update.run"])
                : expect.arrayContaining(["update.run"]),
            },
          });
        } finally {
          socket.terminate();
        }
      };
      await checkHandshake();
      await checkHandshake(["operator.read"]);
      const socket = await connectAdmin(port);
      expect((await reloadPlugin(socket)).ok).toBe(true);
      await checkHandshake();
      await checkHandshake(["operator.read"]);
    },
  );

  it(
    "reloads a plugin using the replacement manifest's setting defaults and names",
    { timeout: 600_000 },
    async () => {
      const { bundledRoot, configPath } = await prepareBinding();
      controlRpcOwnedConfigWatcher(configPath);
      const pluginDir = path.join(bundledRoot, "instance-binding-probe");
      const manifestPath = path.join(pluginDir, "openclaw.plugin.json");
      const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
      const writeSettings = (properties: Record<string, unknown>) =>
        fs.writeFile(
          manifestPath,
          JSON.stringify({
            ...manifest,
            configSchema: {
              type: "object",
              additionalProperties: false,
              properties,
            },
          }),
        );
      const writeMode = (mode: string) =>
        writeSettings({ mode: { type: "string", enum: [mode], default: mode } });
      await fs.writeFile(
        path.join(pluginDir, "index.js"),
        `module.exports = {
      register(api) { api.registerGatewayMethod("defaultsProbe", () => api.pluginConfig); }
    };`,
      );
      await writeMode("old");
      const maintenance = await observePostReadyStartupMaintenance();
      const { server, port } = await startServer({ sidecarStartup: "start" });
      await server.startupSettled;
      await maintenance.settled;
      const socket = await connectAdmin(port);
      expect((await rpcReq(socket, "defaultsProbe", {})).payload).toEqual({ mode: "old" });
      await writeMode("new");
      const reloaded = await reloadPlugin(socket);
      expect(reloaded, JSON.stringify(reloaded)).toMatchObject({ ok: true });
      expect((await rpcReq(socket, "defaultsProbe", {})).payload).toEqual({ mode: "new" });

      await writeSettings({ renamedMode: { type: "string" } });
      const config = JSON.parse(await fs.readFile(configPath, "utf8"));
      config.plugins.entries["instance-binding-probe"].config = { renamedMode: "saved" };
      await fs.writeFile(configPath, JSON.stringify(config));
      const renamed = await reloadPlugin(socket);
      expect(renamed, JSON.stringify(renamed)).toMatchObject({ ok: true });
      expect((await rpcReq(socket, "defaultsProbe", {})).payload).toEqual({ renamedMode: "saved" });
    },
  );

  it("discards startup preparation overtaken by close", { timeout: 600_000 }, async () => {
    const { coordinator } = await prepareBinding();
    const kernelModule = await import("./server-kernel.js");
    const createKernel = kernelModule.createGatewayKernel;
    const prepared = createDeferred();
    const release = createDeferred();
    const lifecycleEvents: Array<
      Parameters<NonNullable<InstanceBindingProbeCoordinator["onLifecycleEvent"]>>[0]
    > = [];
    coordinator.onLifecycleEvent = (event) => lifecycleEvents.push(event);
    const kernelSpy = vi
      .spyOn(kernelModule, "createGatewayKernel")
      .mockImplementationOnce(async (...args) => {
        const kernel = await createKernel(...args);
        const prepare = kernel.prepareAttachedPluginRuntime;
        return {
          ...kernel,
          prepareAttachedPluginRuntime: async (...prepareArgs) => {
            const attachment = await prepare(...prepareArgs);
            prepared.resolve();
            await release.promise;
            return attachment;
          },
        };
      });
    const detach = registerDiagnosticTracePropagationBridge({
      prepareEvent: () => {},
      resolveTraceContext: (trace) => trace,
    });
    const phases: { name: string; spanId?: string; parentSpanId?: string }[] = [];
    const unsubscribe = onTrustedInternalDiagnosticEvent(
      markTrustedOtelDiagnosticListener((event) => {
        if (
          event.type === "diagnostic.phase.completed" &&
          (event.name === "gateway.startup" || event.name === "gateway.active-work-import")
        ) {
          phases.push({ name: event.name, ...event.trace });
        }
      }),
    );
    try {
      const { server } = await startServer({ sidecarStartup: "defer" });
      await prepared.promise;
      expect(phases).toEqual([]);
      const closing = server.close({ reason: "close during startup preparation" });
      release.resolve();
      await Promise.all([closing, server.startupSettled]);
      expect(phases.map(({ name }) => name)).toEqual([
        "gateway.startup",
        "gateway.active-work-import",
      ]);
      expect(phases[0]?.spanId).toBeTruthy();
      expect(phases[1]?.parentSpanId).toBe(phases[0]?.spanId);
      expect(lifecycleEvents).toEqual([]);
      expect(getGatewayPluginMetadataSnapshot()).toBeUndefined();
      expect(coordinator.runtimes.length).toBeGreaterThan(0);
      for (const runtime of coordinator.runtimes) {
        expect(await runtime.gateway.isAvailable()).toBe(false);
      }
    } finally {
      release.resolve();
      unsubscribe();
      detach();
      kernelSpy.mockRestore();
    }
  });

  it("renews channels only when their owner reloads", { timeout: 600_000 }, async () => {
    const { coordinator, configPath, bundledRoot } = await prepareBinding({ channels: true });
    controlRpcOwnedConfigWatcher(configPath);
    const proof = coordinator.channelProof;
    if (!proof) {
      throw new Error("channel binding fixture was not installed");
    }
    channelProof = proof;
    channelEnv = captureEnv(["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"]);
    delete process.env.OPENCLAW_SKIP_CHANNELS;
    delete process.env.OPENCLAW_SKIP_PROVIDERS;
    const hotReloadRecovery = vi.fn(() => ({ status: "emitted" as const }));
    const maintenance = await observePostReadyStartupMaintenance();
    const { server, port } = await startServer({ hotReloadRecovery, sidecarStartup: "start" });
    await server.startupSettled;
    await maintenance.settled;
    await expect.poll(() => proof.monitors.length, { timeout: 30_000 }).toBe(2);
    const initialMonitors = [...proof.monitors];
    expect(initialMonitors.map((monitor) => monitor.channelId).toSorted()).toEqual([
      ...CHANNEL_BINDING_IDS,
    ]);
    const initialProbes = await Promise.all(
      initialMonitors.map((monitor) => settledProbe(monitor.runtime)),
    );
    expect(initialProbes[0]).toEqual(initialProbes[1]);
    const { runtime: initialProbeRuntime } = await requireBoundRuntime(coordinator);
    const startupMetadata = getGatewayPluginMetadataSnapshot();
    expect(startupMetadata?.byPluginId.get("instance-binding-probe")?.name).toBe("Startup plugin");
    const manifestPath = path.join(bundledRoot, "instance-binding-probe", "openclaw.plugin.json");
    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
    await fs.writeFile(manifestPath, JSON.stringify({ ...manifest, name: "Changed plugin" }));
    expect(getGatewayPluginMetadataSnapshot()).toBe(startupMetadata);
    const registrationsBeforeReload = coordinator.runtimes.length;
    let reloadEventIndex = proof.events.length;
    const socket = await connectAdmin(port);
    const reload = await patchInstanceBindingTestConfig(socket);
    if (reload.ok) {
      expect(reload.payload).toMatchObject({
        sentinel: { payload: { stats: { requiresRestart: false } } },
      });
    } else {
      expect(reload.error).toMatchObject({
        code: "UNAVAILABLE",
        details: {
          application: { status: "deferred" },
          persistedConfig: {
            config: {
              plugins: {
                entries: { "instance-binding-probe": { subagent: { allowModelOverride: true } } },
              },
            },
          },
        },
      });
    }
    await expect
      .poll(() => coordinator.runtimes.length, { timeout: 300_000 })
      .toBeGreaterThan(registrationsBeforeReload);
    const { runtime: freshRuntime } = await requireBoundRuntime(
      coordinator,
      registrationsBeforeReload,
    );
    const freshProbe = await settledProbe(freshRuntime);
    const { runtime: selectedRuntime } = await requireBoundRuntime(coordinator);
    await expect(readProbe(selectedRuntime)).resolves.toEqual(freshProbe);
    expect(getGatewayPluginMetadataSnapshot()).not.toBe(startupMetadata);
    expect(getGatewayPluginMetadataSnapshot()?.byPluginId.get("instance-binding-probe")?.name).toBe(
      "Changed plugin",
    );
    await expect(
      freshRuntime.subagent.getSessionMessages({ sessionKey: "agent:main:main", limit: 1 }),
    ).resolves.toEqual({ messages: [] });
    expect(freshProbe.registryId).not.toBe(initialProbes[0]!.registryId);
    expect(freshProbe).toMatchObject(bindingIds(initialProbes[0]!));
    expect(hotReloadRecovery).not.toHaveBeenCalled();
    await expect(readProbe(initialProbeRuntime)).rejects.toThrow(
      'Plugin "instance-binding-probe" runtime is no longer active.',
    );
    expect(proof.monitors).toEqual(initialMonitors);
    for (const monitor of initialMonitors) {
      expect(monitor).toMatchObject({ stopped: false, abortSignal: { aborted: false } });
      await expect(settledProbe(monitor.runtime)).resolves.toEqual(freshProbe);
    }
    expect(
      proof.events
        .slice(reloadEventIndex)
        .filter((event) =>
          ["start", "stopped", "stop-aborted", "stop-unaborted"].includes(event.event),
        ),
    ).toEqual([]);

    reloadEventIndex = proof.events.length;
    const registryBeforeChannelReload = getActivePluginRegistry();
    const channelOwner = registryBeforeChannelReload?.plugins.find(
      (record) => record.id === "instance-binding-channels",
    );
    const channelInstance = channelOwner && getPluginInstance(channelOwner);
    expect(channelInstance?.hasRetainedConsumers).toBe(true);
    expect(() => channelInstance!.reserveReplacement()).not.toThrow();
    const channelReload = await rpcReq(socket, "plugins.reload", {
      plugins: [{ pluginId: "instance-binding-channels" }],
    });
    expect(channelReload.ok, channelReload.error?.message).toBe(true);
    expect(hotReloadRecovery).not.toHaveBeenCalled();
    expect(getActivePluginRegistry()).not.toBe(registryBeforeChannelReload);
    for (const monitor of initialMonitors) {
      expect(monitor).toMatchObject({ stopped: true, abortSignal: { aborted: true } });
    }
    await settledProbe(freshRuntime);
    const currentProbe = await rpcReq<InstanceBindingProbeResult>(
      socket,
      INSTANCE_BINDING_PROBE_METHOD,
      {},
    );
    expect(currentProbe.ok, currentProbe.error?.message).toBe(true);
    const channelProbe = currentProbe.payload;
    if (!channelProbe) {
      throw new Error("channel publication did not return an authoritative probe");
    }
    expect(channelProbe).toEqual({ ...freshProbe, reloadSettled: true });
    await expect(settledProbe(freshRuntime)).resolves.toEqual(channelProbe);
    for (const monitor of initialMonitors) {
      await expect(readProbe(monitor.runtime)).rejects.toThrow(
        'Plugin "instance-binding-channels" runtime is no longer active.',
      );
    }
    await expect
      .poll(
        () =>
          proof.monitors
            .filter((monitor) => !monitor.stopped)
            .map((monitor) => monitor.channelId)
            .toSorted(),
        { timeout: 30_000 },
      )
      .toEqual([...CHANNEL_BINDING_IDS]);
    await Promise.all(
      initialMonitors.map(async (initial) => {
        const active = proof.monitors.filter(
          (monitor) => monitor.channelId === initial.channelId && !monitor.stopped,
        );
        expect(active).toHaveLength(1);
        const monitor = active[0]!;
        expect(monitor.runtime).not.toBe(initial.runtime);
        await expect(readProbe(monitor.runtime)).resolves.toMatchObject({
          registryId: channelProbe.registryId,
        });
        const events = proof.events
          .slice(reloadEventIndex)
          .filter((entry) => entry.channelId === initial.channelId);
        const eventIndex = (event: string, runtimeId: number) =>
          events.findIndex((entry) => entry.event === event && entry.runtimeId === runtimeId);
        const stoppedAt = eventIndex("stopped", initial.runtimeId);
        const registeredAt = eventIndex("register", monitor.runtimeId);
        const startedAt = eventIndex("start", monitor.runtimeId);
        expect(Math.min(stoppedAt, registeredAt)).toBeGreaterThanOrEqual(0);
        expect(startedAt).toBeGreaterThan(Math.max(stoppedAt, registeredAt));
      }),
    );
  });

  it.each(["rejection", "timeout"] as const)(
    "keeps Gateway available after %s cleanup refuses replacement",
    { timeout: 600_000 },
    async (serviceStopFailure) => {
      const { coordinator, configPath, bundledRoot } = await prepareBinding({ serviceStopFailure });
      coordinator.reportReloadSettlement = true;
      controlRpcOwnedConfigWatcher(configPath);
      const maintenance = await observePostReadyStartupMaintenance();
      finishServiceStops.push(coordinator.serviceStopCompletion.resolve);
      const hotReloadRecovery = vi.fn(() => {
        markGatewayRestartHandled();
        return { status: "emitted" as const };
      });
      const { server, port } = await startServer({ hotReloadRecovery, sidecarStartup: "start" });
      await server.startupSettled;
      await maintenance.settled;

      const initialRegistry = getActivePluginRegistry();
      const initialMetadata = getGatewayPluginMetadataSnapshot();
      const initialRegistrationCount = coordinator.runtimes.length;
      const expectNoGatewayReplacement = () => {
        expect(
          coordinator.registrationModes
            .slice(initialRegistrationCount)
            .every((mode) => mode === "discovery"),
        ).toBe(true);
      };
      expect(initialRegistry).toBeDefined();
      expect(initialMetadata).toBeDefined();
      expect(coordinator.serviceStarts).toBe(1);
      const { runtime: initialRuntime } = await requireBoundRuntime(coordinator);
      const initialProbe = await settledProbe(initialRuntime);

      const socket = await connectAdmin(port);
      const currentConfig = await rpcReq(socket, "config.get", {});
      expect(currentConfig).toMatchObject({
        ok: true,
        payload: { hash: expect.any(String), raw: expect.any(String) },
      });
      const initialInstance = initialRegistry?.plugins
        .filter((record) => record.id === "instance-binding-probe")
        .map(getPluginInstance)[0];
      const reload = await reloadInstanceBindingAfterServiceDeadline({
        coordinator,
        bundledRoot,
        socket,
        currentConfig,
      });
      expect(reload, reload.error?.message).toMatchObject({
        ok: false,
        error: { details: { runtime: { committed: false, phase: "drain" } } },
      });
      expect(reload.error?.message).toContain(
        serviceStopFailure === "rejection"
          ? "instance-binding service cleanup rejected"
          : "timed out",
      );
      expect(hotReloadRecovery).not.toHaveBeenCalled();
      expect(coordinator.serviceStops).toBe(1);
      const recovered = serviceStopFailure === "timeout";
      expect(coordinator.serviceStarts).toBe(recovered ? 2 : 1);
      expect(getGatewayPluginMetadataSnapshot()).toBe(initialMetadata);
      if (recovered) {
        expect(initialInstance?.disposing).toBe(true);
        expect(coordinator.gatewayStops).toEqual([initialProbe.registryId]);
        expect(getActivePluginRegistry()).not.toBe(initialRegistry);
        const { runtime: restoredRuntime } = await requireBoundRuntime(
          coordinator,
          initialRegistrationCount,
        );
        const restoredProbe = await settledProbe(restoredRuntime);
        expect(restoredProbe.registryId).not.toBe(initialProbe.registryId);
        expect(restoredProbe).toMatchObject(bindingIds(initialProbe));
      } else {
        expectNoGatewayReplacement();
        expect(getActivePluginRegistry()).toBe(initialRegistry);
      }
      await expect(readProbe(initialRuntime)).rejects.toThrow(
        'Plugin "instance-binding-probe" runtime is no longer active.',
      );
      const afterReload = await rpcReq(socket, "config.get", {});
      expect(afterReload).toMatchObject({
        ok: true,
        payload: { hash: currentConfig.payload?.hash, raw: currentConfig.payload?.raw },
      });

      const beforeRetryRegistrations = coordinator.runtimes.length;
      const retry = await rpcReq(socket, "plugins.reload", {
        plugins: [{ pluginId: "instance-binding-probe" }],
      });
      if (serviceStopFailure === "timeout") {
        expect(retry, retry.error?.message).toMatchObject({
          ok: true,
          payload: { restartRequired: true },
        });
        expect(coordinator.serviceStarts).toBe(3);
        await expectReplacement(coordinator, beforeRetryRegistrations, initialProbe);
      } else {
        expect(retry.ok).toBe(false);
        expect(retry.error?.message).toContain("instance-binding service cleanup rejected");
        expectNoGatewayReplacement();
        expect(coordinator.serviceStarts).toBe(1);
      }
      await server.close({ reason: "close after plugin cleanup refusal" });
      activeServer = undefined;
      expect(coordinator.serviceStops).toBe(serviceStopFailure === "timeout" ? 3 : 1);
    },
  );
});
