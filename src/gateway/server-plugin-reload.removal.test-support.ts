import assert from "node:assert/strict";
import { expect, vi, it } from "vitest";
import { type ChannelPlugin } from "../channels/plugins/types.public.js";
import { registerPluginHttpRoute } from "../plugins/http-registry.js";
import {
  createPluginCommandRuntime,
  type PluginCommandCatalogDecision,
} from "../plugins/plugin-command-runtime.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { bindPluginRuntimeArtifactSelection } from "../plugins/plugin-runtime-artifact-binding.js";
import { setPluginEnabledInConfig } from "../plugins/toggle-config.js";
import { type OpenClawPluginApi } from "../plugins/types.js";
import { setActiveDegradedSecretOwners } from "../secrets/runtime-degraded-state.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { createChannelManager } from "./server-channels.js";
import {
  pluginInstance,
  firstReloaded,
  heldWork,
  observeSettlement,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  createRecoveryChannelManager,
  registerReloadChannel,
  waitForChannelAbort,
  expectSiblingUnchanged,
  type RecoveryFixtureFactory,
} from "./server-plugin-reload.recovery.test-support.js";
export async function createCleanupChannels(
  createFixture: RecoveryFixtureFactory,
  firstHooks: (api: OpenClawPluginApi) => void,
  stopAccount?: NonNullable<ChannelPlugin["gateway"]>["stopAccount"],
) {
  const signals: Record<"first" | "sibling", AbortSignal[]> = { first: [], sibling: [] };
  const fixture = await createFixture({
    abortOnCandidateStart: false,
    register(api, owner) {
      if (owner === "first") {
        firstHooks(api);
      }
      registerReloadChannel(api, {
        id: `cleanup-${owner}`,
        startAccount: async ({ abortSignal }) => {
          signals[owner].push(abortSignal);
          await waitForChannelAbort(abortSignal, stopAccount !== undefined);
        },
        ...(owner === "first" && stopAccount ? { stopAccount } : {}),
      });
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  await manager.startChannel("cleanup-first");
  await manager.startChannel("cleanup-sibling");
  await vi.waitFor(() => expect([signals.first.length, signals.sibling.length]).toEqual([1, 1]));
  return { fixture, manager, signals };
}

export async function verifyChannelCleanupFailureFence(
  createRecoveryFixture: RecoveryFixtureFactory,
  failure: "rejection" | "timeout",
) {
  const stopGate = heldWork();
  const gatewayStart = vi.fn();
  let cleanupAllowed = false;
  const stopAccount = vi.fn(async () => {
    stopGate.enter();
    if (!cleanupAllowed) {
      if (failure === "rejection") {
        throw new Error("channel cleanup refused");
      }
      await stopGate.wait;
    }
  });
  const { fixture, manager, signals } = await createCleanupChannels(
    createRecoveryFixture,
    (api) => api.on("gateway_start", gatewayStart),
    stopAccount,
  );
  const first = getPluginInstance(fixture.previousRegistry.plugins[0]!);
  const sibling = getPluginInstance(fixture.previousRegistry.plugins[1]!);
  assert(first && sibling);
  vi.useFakeTimers();
  const reloading = fixture
    .reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false))
    .catch((error: unknown) => error);
  try {
    await stopGate.entered;
    await vi.advanceTimersByTimeAsync(5_000);
    if (failure === "timeout") {
      // Finish the owned stop after its bounded observation. Removal must not
      // reopen the retired channel while that physical cleanup settles.
      cleanupAllowed = true;
      stopGate.release();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(await reloading).toMatchObject({ runtime: { pluginIds: ["first"] } });
    expect(await reloading).toMatchObject({
      runtime: {
        warnings: expect.arrayContaining([
          expect.stringContaining(
            failure === "rejection" ? "channel cleanup refused" : "did not settle",
          ),
        ]),
      },
    });
    expect(fixture.registryOwner.registry).not.toBe(fixture.previousRegistry);
    expect(() => first.run(() => "must remain fenced")).toThrow("reloaded or disabled");
    expect(fixture.firstStart).toHaveBeenCalledOnce();
    expect(fixture.candidates).toHaveLength(1);
    expect(stopAccount).toHaveBeenCalledOnce();
    expect(signals.first[0]?.aborted).toBe(true);
    expect(sibling.run(() => "still live")).toBe("still live");

    cleanupAllowed = true;
    stopGate.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals.first).toHaveLength(1);
    expect(gatewayStart).not.toHaveBeenCalled();
    expect(signals.sibling).toMatchObject([{ aborted: false }]);
    expect(() => first.run(() => "still retired")).toThrow("reloaded or disabled");
  } finally {
    cleanupAllowed = true;
    stopGate.release();
    await reloading;
    await manager.stopChannel("cleanup-first");
    await manager.stopChannel("cleanup-sibling");
    vi.useRealTimers();
  }
}

export async function verifyColdAccountReactivation(createRecoveryFixture: RecoveryFixtureFactory) {
  const channelId = "cold-account-reload";
  const starts: string[] = [];
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    registerFirst(api) {
      registerReloadChannel(api, {
        id: channelId,
        config: { listAccountIds: () => ["healthy", "cold"] },
        startAccount: async ({ accountId, abortSignal }) => {
          starts.push(accountId);
          await waitForChannelAbort(abortSignal);
        },
      });
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  setActiveDegradedSecretOwners([
    {
      ownerKind: "account",
      ownerId: `${channelId}:cold`,
      state: "unavailable",
      degradationState: "cold",
      paths: [`channels.${channelId}.accounts.cold.token`],
      refKeys: ["env:default:MISSING_CHANNEL_TOKEN"],
      reason: "secret reference was not found",
    },
  ]);
  try {
    await manager.startChannel(channelId, "healthy");
    const enabledConfig = fixture.getConfig();
    await fixture.reload(setPluginEnabledInConfig(enabledConfig, "first", false));
    await expect(fixture.reload(enabledConfig)).resolves.toMatchObject(firstReloaded);
    expect(starts).toEqual(["healthy", "healthy"]);
    expect(manager.getRuntimeSnapshot().channelAccounts[channelId]).toMatchObject({
      healthy: { running: true },
      cold: { running: false, lastError: expect.stringContaining("configured but unavailable") },
    });
    await expect(manager.startChannel(channelId, "cold", { manual: true })).rejects.toMatchObject({
      code: "SECRET_SURFACE_UNAVAILABLE",
      ownerId: `${channelId}:cold`,
    });
  } finally {
    setActiveDegradedSecretOwners([]);
    await manager.stopChannel(channelId);
  }
}

export async function verifyChannelReactivationContracts(
  createRecoveryFixture: RecoveryFixtureFactory,
) {
  const channelId = "reload-contract";
  const dispatches: PluginCommandCatalogDecision[] = [];
  const starts: number[] = [];
  const stops: number[] = [];
  const commands: Array<ReturnType<typeof vi.fn>> = [];
  let registrations = 0;
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    registerFirst(api) {
      const generation = ++registrations;
      const handler = vi.fn(async () => ({ text: `generation ${generation}` }));
      commands.push(handler);
      api.registerCommand({
        name: "refresh",
        description: "Refresh",
        channels: [channelId],
        handler,
      });
      registerReloadChannel(api, {
        id: channelId,
        startAccount: async ({ abortSignal }) => {
          starts.push(generation);
          const command = createPluginCommandRuntime().listNativeCandidates(channelId)[0];
          assert(command);
          dispatches.push(command.prepareDispatch());
          const unregister = registerPluginHttpRoute({
            path: "/reload-contract",
            auth: "plugin",
            pluginId: "first",
            source: "account",
            throwOnFailure: true,
            handler: (_req, res) => {
              res.end(`generation ${generation}`);
            },
          });
          try {
            await waitForChannelAbort(abortSignal, true);
          } finally {
            unregister();
          }
        },
        stopAccount: async () => {
          stops.push(generation);
        },
      });
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  try {
    await manager.startChannel(channelId);
    expect(starts).toEqual([1]);
    expect(fixture.previousRegistry.httpRoutes).toHaveLength(1);
    const enabledConfig = fixture.getConfig();
    await fixture.reload(setPluginEnabledInConfig(enabledConfig, "first", false));
    await fixture.reload(enabledConfig);
    expect(starts).toEqual([1, 2]);
    expect(stops).toEqual([1]);
    expect(fixture.registryOwner.registry.httpRoutes).toHaveLength(1);
    expect(fixture.registryOwner.registry.httpRoutes[0]?.handoff).not.toBe(true);
    const [stale, current] = dispatches;
    assert(stale?.kind === "plugin" && current?.kind === "plugin");
    const context = {
      channel: channelId,
      isAuthorizedSender: true,
      commandBody: "/refresh",
      config: {},
    };
    await expect(stale.execute(context)).resolves.toMatchObject({
      text: expect.stringContaining("registry changed"),
    });
    await expect(current.execute(context)).resolves.toEqual({ text: "generation 2" });
    expect(commands[0]).not.toHaveBeenCalled();
    expect(commands[1]).toHaveBeenCalledOnce();
  } finally {
    await manager.stopChannel(channelId);
  }
  expect(stops).toEqual([1, 2]);
  expect(fixture.registryOwner.registry.httpRoutes).toEqual([]);
}

export function registerPluginRemovalReloadTests(createRecoveryFixture: RecoveryFixtureFactory) {
  it("refreshes only native command channels when an unrelated plugin is disabled", async () => {
    const starts: string[] = [];
    const context = { channel: "native", isAuthorizedSender: true, commandBody: "/go", config: {} };
    let runRetained = async (): Promise<unknown> => undefined;
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      register(api, owner) {
        if (owner !== "sibling") {
          return;
        }
        api.registerCommand({
          name: "go",
          description: "k",
          handler: async () => ({ text: "ok" }),
        });
        for (const id of ["native", "plain"]) {
          const capabilities = { chatTypes: ["direct" as const], nativeCommands: id === "native" };
          const startAccount = async ({ abortSignal }: { abortSignal: AbortSignal }) => {
            const cmd = createPluginCommandRuntime().listNativeCandidates(id)[0]?.prepareDispatch();
            assert(cmd?.kind === "plugin");
            starts.push(id);
            runRetained = () => cmd.execute(context);
            await waitForChannelAbort(abortSignal);
          };
          const base = createChannelTestPluginBase({ id, capabilities });
          api.registerChannel({ plugin: { ...base, gateway: { startAccount } } });
        }
      },
    });
    const manager = createRecoveryChannelManager(fixture);
    fixture.runtime.channelManager = manager;
    await manager.startChannel("plain");
    await manager.startChannel("native");
    await fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false));
    await Promise.all([manager.stopChannel("native"), manager.stopChannel("plain")]);
    // Only the native command channel restarts, and its new handler runs the retained command.
    expect(starts).toEqual(["plain", "native", "native"]);
    await expect(runRetained()).resolves.toEqual({ text: "ok" });
  });

  it.each(["commit", "rollback"])(
    "restarts pending channel preparation after command-owner disable: %s",
    async (outcome) => {
      const preparing = createDeferredCore();
      const release = createDeferredCore();
      const starts: string[] = [];
      const channelId = "reload-probe";
      const fixture = await createRecoveryFixture({
        abortOnCandidateStart: false,
        beforePublish: async () => {
          release.resolve();
          await original;
          if (outcome === "rollback") {
            throw new Error("rollback probe");
          }
        },
        register: (api, owner) => {
          if (owner === "first") {
            api.registerCommand({
              name: "reload-probe",
              description: "Probe",
              handler: () => ({ text: "ok" }),
            });
          } else {
            api.registerChannel({
              plugin: {
                ...createChannelTestPluginBase({
                  id: channelId,
                  config: { listAccountIds: () => ["default", "parked"] },
                }),
                gateway: {
                  startAccount: async ({ accountId, abortSignal }) => {
                    starts.push(accountId);
                    await new Promise<void>((resolve) => {
                      abortSignal.addEventListener("abort", () => resolve(), { once: true });
                    });
                  },
                },
              },
            });
          }
        },
      });
      let held = false;
      const manager = createChannelManager({
        scheduler: createTestGatewayScheduler(),
        getRuntimeConfig: fixture.getConfig,
        channelLogs: {},
        channelRuntimeEnvs: {},
        getPluginRegistry: () => fixture.registryOwner.registry,
        startupTrace: {
          measure: async (name, run) => {
            const result = await run();
            if (!held && name === `channels.${channelId}.list-accounts`) {
              held = true;
              preparing.resolve();
              await release.promise;
            }
            return result;
          },
        },
      });
      fixture.runtime.channelManager = manager;
      await manager.stopChannel(channelId, "parked");
      const original = manager.startChannel(channelId).catch((error: unknown) => error);
      try {
        await preparing.promise;
        if (outcome === "rollback") {
          await expect(
            fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false)),
          ).rejects.toThrow("rollback probe");
        } else {
          await fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false));
        }
        expect(await original).toMatchObject({
          message: expect.stringContaining("plugins are reloading; retry"),
        });
        await vi.waitFor(() => expect(starts).toEqual(["default"]));
        expect(manager.isManuallyStopped(channelId, "parked")).toBe(true);
        expect(fixture.siblingStart).toHaveBeenCalledOnce();
      } finally {
        release.resolve();
        await original;
        await manager.stopChannel(channelId);
      }
    },
  );

  it("settles captured rollback custody but cancels before draining the live plugin", async () => {
    const controller = new AbortController();
    const started = createDeferredCore();
    const finish = createDeferredCore();
    const dispose = vi.fn(async () => {});
    const fixture = await createRecoveryFixture({
      waitForDrain: true,
      drainSignal: controller.signal,
    });
    const old = fixture.previousRegistry.plugins.find((entry) => entry.id === "first")!;
    bindPluginRuntimeArtifactSelection(old, { runtimeEntry: { source: "first.js", rootDir: "." } });
    const instance = fixture.instance();
    const drain = vi.spyOn(instance, "waitForRetainedWork");
    const idle = vi.spyOn(instance, "waitForIdle");
    instance.bindModuleLoaderRecovery(async () => {
      started.resolve();
      await finish.promise;
      return { bind() {}, dispose };
    });
    const reloading = observeSettlement(
      fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false)),
    );
    try {
      expect(await Promise.race([started.promise, reloading.result])).toBeUndefined();
      controller.abort(new Error("operator cancelled during rollback capture"));
      finish.resolve();
      expect(await reloading.result).toMatchObject({
        cause: controller.signal.reason,
        details: { phase: "prepare", committed: false },
      });
      expect(dispose).toHaveBeenCalledOnce();
      expect(drain).not.toHaveBeenCalled();
      expect(idle).not.toHaveBeenCalled();
      expect(fixture.firstStop).not.toHaveBeenCalled();
      expect(instance.run(() => "still live")).toBe("still live");
    } finally {
      finish.resolve();
      await reloading.result;
    }
  });

  it("does not reopen a sibling fenced before disabling its peer rolls back", async () => {
    let refusePublication = true;
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      beforePublish: async () => {
        if (refusePublication) {
          refusePublication = false;
          throw new Error("removal publication refused");
        }
      },
    });
    const first = pluginInstance(fixture.previousRegistry);
    const sibling = pluginInstance(fixture.previousRegistry, "sibling");
    sibling.quiesce();
    await expect(
      fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false)),
    ).rejects.toMatchObject({ details: { committed: false } });
    expect(() => sibling.run(() => "stale")).toThrow("reloaded or disabled");
    expect(() => first.run(() => "stale")).toThrow("reloaded or disabled");
    const restored = pluginInstance(fixture.registryOwner.registry);
    expect(restored.run(() => "restored")).toBe("restored");
    expectSiblingUnchanged(fixture);
  });

  it.each(["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"])(
    "preserves %s suppression when disabling its owner rolls back",
    async (flag) => {
      const channelId = "rollback-channel";
      const startAccount = vi.fn(async () => {});
      let refusePublication = true;
      const fixture = await createRecoveryFixture({
        abortOnCandidateStart: false,
        beforePublish: async () => {
          if (refusePublication) {
            refusePublication = false;
            throw new Error("removal publication refused");
          }
        },
        env: { [flag]: "1" },
        registerFirst: (api) =>
          api.registerChannel({
            plugin: {
              ...createChannelTestPluginBase({ id: channelId }),
              gateway: { startAccount },
            },
          }),
      });
      const manager = createRecoveryChannelManager(fixture);
      fixture.runtime.channelManager = manager;
      try {
        await expect(
          fixture.reload(setPluginEnabledInConfig(fixture.getConfig(), "first", false)),
        ).rejects.toMatchObject({ details: { committed: false } });
        expect(startAccount).not.toHaveBeenCalled();
        expect(fixture.firstStart).toHaveBeenCalledTimes(2);
      } finally {
        await manager.stopChannel(channelId);
      }
    },
  );
}
