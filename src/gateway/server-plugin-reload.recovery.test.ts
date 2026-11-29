import "./server-startup-module-mocks.test-support.js";
import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CronService } from "../cron/service.js";
import type { PluginHookGatewayContext } from "../plugins/hook-gateway.types.js";
import { createPluginCommandRuntime } from "../plugins/plugin-command-runtime.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { clearActivePluginRegistry, resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "../plugins/test-helpers/fs-fixtures.js";
import type { OpenClawPluginServiceContext } from "../plugins/types.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { activeSessions } from "../transcripts/capture-startup.js";
import { clearTranscriptCapturesForTest } from "../transcripts/capture.test-support.js";
import { TranscriptsStore } from "../transcripts/store.js";
import { createChannelManager } from "./server-channels.js";
import { startGatewayDiscovery } from "./server-discovery-runtime.js";
import {
  verifyLifecycleHookSettlement,
  verifyPreparedSidecarRecovery,
  verifyServiceCleanupRecovery,
} from "./server-plugin-reload.activation.test-support.js";
import {
  verifyDecisionSelectionIsolation,
  verifyDeferredDecisionAdmission,
} from "./server-plugin-reload.decisions.test-support.js";
import { pluginInstance } from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  verifyManagedCandidateRetirement,
  verifyOverlappingCandidatePreparationFailure,
  verifyOverlappingGenerationRetirement,
  verifyDeferredCandidateStartup,
  verifyExpandedReplacementTargets,
  verifyPreCommitRetirementOwnership,
} from "./server-plugin-reload.managed-candidate.test-support.js";
import { verifyUnchangedMemoryServiceSurvivesReload } from "./server-plugin-reload.memory.test-support.js";
import {
  createRecoveryChannelManager,
  waitForChannelAbort,
  createPluginReloadRecoveryFixture,
  verifyChannelReplacementContracts,
  verifyColdAccountReplacement,
  verifyMalformedReloadFailureReceipt,
} from "./server-plugin-reload.recovery.test-support.js";
import {
  verifyCandidateResourceCleanup,
  verifyOverlapPublishesDuringAdmittedCall,
  verifySharedResourceReplacement,
  verifyExclusiveSuccessorKeepsOverlappingPredecessor,
} from "./server-plugin-reload.resources.test-support.js";
import {
  createTranscriptFixtures,
  registerTranscriptFixture,
  startTranscriptReloadFixtureSidecars,
} from "./server-plugin-reload.transcripts.test-support.js";

const mocks = vi.hoisted(() => ({
  resolveConfigWidePluginMetadataSnapshot: vi.fn(),
  loadPluginLookUpTable: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../config/io.plugin-metadata.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.plugin-metadata.js")>()),
  resolveConfigWidePluginMetadataSnapshotAsync: mocks.resolveConfigWidePluginMetadataSnapshot,
}));
vi.mock("../plugins/plugin-lookup-table.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-lookup-table.js")>()),
  loadPluginLookUpTable: mocks.loadPluginLookUpTable,
}));

// mock-isolation: Transcript startup exercises real sidecar custody, not independent request preparation.
vi.mock("../hooks/loader.js", () => ({
  prepareInternalHooks: async () => ({ loadedCount: 0, commit: () => true }),
}));
vi.mock("../hooks/internal-hooks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../hooks/internal-hooks.js")>()),
  hasInternalHookListeners: () => false,
}));
vi.mock("./server-startup-model-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-startup-model-runtime.js")>()),
  publishConfiguredModelRuntimeSnapshots: async () => {},
}));
// mock-isolation: Transcript reload startup does not execute the agent-runtime graph.
vi.mock("../auto-reply/reply/get-reply-run-helpers.js", () => ({
  loadEmbeddedAgentRuntime: async () => {},
  loadSessionUpdatesRuntime: async () => {},
}));
// mock-isolation: Transcript reload startup owns this import, not authenticated WebSocket connection dispatch.
vi.mock("./server/ws-connection/message-handler.js", () => ({
  attachGatewayWsMessageHandler: vi.fn(),
}));

// mock-isolation: Independent startup tasks do not participate in plugin replacement.
vi.mock("./server-startup-handler-prewarm.js", () => ({
  scheduleGatewayPrewarm: () => [{ stop() {} }],
}));

const cleanups: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveConfigWidePluginMetadataSnapshot.mockReset();
  mocks.loadPluginLookUpTable.mockReset();
  resetPluginRuntimeStateForTest();
  resetGatewayWorkAdmission();
  mocks.resolveConfigWidePluginMetadataSnapshot.mockImplementation(() =>
    Object.assign(
      createPluginMetadataSnapshotFixture({ plugins: [{ id: "first" }, { id: "sibling" }] }),
      { discovery: { candidates: [], diagnostics: [] } },
    ),
  );
});

afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup();
    }
    await clearActivePluginRegistry();
  } finally {
    await clearTranscriptCapturesForTest();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    clearRuntimeConfigSnapshot();
    resetGatewayWorkAdmission();
    clearPluginMetadataLifecycleCaches();
    cleanupTrackedTempDirs(tempDirs);
  }
});

function createRecoveryFixture(
  options: Parameters<typeof createPluginReloadRecoveryFixture>[1] = {},
) {
  return createPluginReloadRecoveryFixture({ cleanups, logMocks: mocks.log }, options);
}

function transcriptSource(providerId: string, channelId = "original-room") {
  return { providerId, guildId: "guild", channelId, whenOccupied: true };
}

type RecoveryFixture = Awaited<ReturnType<typeof createRecoveryFixture>>;
type TranscriptProvider = ReturnType<typeof registerTranscriptFixture>;

function expectSiblingRetained(fixture: RecoveryFixture) {
  expect(fixture.siblingStart).toHaveBeenCalledOnce();
  expect(fixture.siblingStop).not.toHaveBeenCalled();
}

async function startDiscovery(fixture: RecoveryFixture, minimal = false) {
  const discovery = await startGatewayDiscovery({
    ...(minimal ? { discovery: { mdns: { mode: "minimal" as const } } } : {}),
    gatewayDiscoveryServices: fixture.previousRegistry.gatewayDiscoveryServices,
    machineDisplayName: "fixture-gateway",
    port: 0,
    tailscaleMode: "off",
    logDiscovery: mocks.log,
  });
  fixture.runtime.runtimeState.discovery = discovery;
  return discovery;
}

async function createTranscriptRecoveryFixture(
  stateDir: string,
  config: OpenClawConfig,
  options: NonNullable<Parameters<typeof createRecoveryFixture>[0]> & {
    ready?: Promise<void>;
    onlySibling?: boolean;
  } = {},
) {
  const { ready, onlySibling, ...fixtureOptions } = options;
  const { providers, register } = createTranscriptFixtures();
  const fixture = await createRecoveryFixture({
    config,
    abortOnCandidateStart: false,
    register: (api, owner) => {
      if (!onlySibling || owner === "sibling") {
        register(api, owner);
      }
    },
    ...fixtureOptions,
  });
  const sidecars = await withPluginRuntimeRegistryScope(fixture.registryOwner.registry, () =>
    startTranscriptReloadFixtureSidecars(
      fixture,
      stateDir,
      mocks.log,
      cleanups,
      ready ? () => ready : undefined,
    ),
  );
  return {
    fixture,
    sidecars,
    providers,
    first: providers.first[0]!,
    sibling: providers.sibling[0]!,
  };
}

function expectWatch(
  provider: TranscriptProvider,
  config: OpenClawConfig,
  channelId: string,
  index = -1,
) {
  const watch = provider.watches.at(index);
  expect([watch?.cfg, watch?.source.channelId]).toEqual([config, channelId]);
}

async function stopTranscripts(
  sidecars: Awaited<ReturnType<typeof createTranscriptRecoveryFixture>>["sidecars"],
  sibling: TranscriptProvider,
) {
  await sidecars.stop();
  expect(activeSessions.size).toBe(0);
  expect(sibling.unwatch).toHaveBeenCalledOnce();
}

it.each(["gateway_stop", "runtime-lifecycle"] as const)(
  "keeps the old shared resource alive when replacement would require %s cleanup",
  (cleanup) => verifySharedResourceReplacement(createRecoveryFixture, cleanup),
);

it.each([false, true])(
  "defers an exclusive replacement without retiring config or work (automatic=%s)",
  async (automatic) => {
    const config: OpenClawConfig = {
      plugins: { allow: ["first", "sibling"], entries: { first: { config: { label: "old" } } } },
    };
    const prepareConfigEffects = vi.fn(() => {
      throw new Error("old model owners must stay live");
    });
    const fixture = await createRecoveryFixture({
      config,
      automatic,
      abortOnCandidateStart: false,
      prepareConfigEffects,
    });
    const instance = fixture.instance();
    const release = instance.retainWork();
    try {
      const nextConfig: OpenClawConfig = {
        plugins: { ...config.plugins, entries: { first: { config: { label: "new" } } } },
      };
      await expect(
        fixture.reload(nextConfig, ["first"], ["plugins.entries.first.config.label"]),
      ).resolves.toMatchObject({ runtime: { restartRequired: true, pluginIds: ["first"] } });
      expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
      expect(fixture.getConfig()).toBe(config);
      expect(instance).toMatchObject({ acceptingCalls: true, disposing: false });
      expect(prepareConfigEffects).not.toHaveBeenCalled();
      expect(fixture.owner.getReloadStatus()).toBeUndefined();
      fixture.expectServices({ firstStop: 0, siblingStop: 0 });
    } finally {
      release();
    }
  },
);

it("flushes failed candidate services before closing their shared resources", () =>
  verifyCandidateResourceCleanup(createRecoveryFixture));

it.each(["commit", "rollback"] as const)(
  "keeps service and lifecycle Cron getters current after %s",
  async (outcome) => {
    let serviceGetter: OpenClawPluginServiceContext["getCron"];
    let hookGetter: PluginHookGatewayContext["getCron"];
    let hookSignal: PluginHookGatewayContext["abortSignal"];
    const [first, next] = ["first", "next"].map((name) => {
      const cron = new CronService({
        scheduler: createTestGatewayScheduler(),
        nowMs: () => Date.now(),
        storePath: path.join(makeTrackedTempDir(`reload-cron-${name}`, tempDirs), "jobs.sqlite"),
        cronEnabled: false,
        log: mocks.log,
        enqueueSystemEvent: () => {},
        runIsolatedAgentJob: async () => ({ status: "ok" as const }),
      });
      cleanups.push(async () => cron.stop());
      return cron;
    });
    assert(first && next);
    let refusePublication = false;
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      generationOverlap: true,
      beforePublish: async () => {
        if (refusePublication) {
          throw new Error("Cron getter rollback");
        }
      },
      registerFirst(api) {
        api.registerService({
          id: "cron-getter",
          start(ctx) {
            serviceGetter = ctx.getCron;
          },
        });
        api.on("gateway_start", (_event, ctx) => {
          hookGetter = ctx.getCron;
          hookSignal = ctx.abortSignal;
        });
      },
    });
    fixture.runtime.runtimeState.cronState.cron = first;
    await fixture.reload();
    const activeServiceGetter = serviceGetter;
    const activeHookGetter = hookGetter;
    const activeHookSignal = hookSignal;
    if (outcome === "rollback") {
      refusePublication = true;
      await expect(fixture.reload()).rejects.toThrow("Cron getter rollback");
    }
    assert(activeServiceGetter && activeHookGetter);
    expect(activeHookGetter()).toBe(first);
    const stale = activeServiceGetter();
    assert(stale);

    fixture.runtime.runtimeState.cronState.cron = next;
    expect(activeHookGetter()).toBe(next);
    const current = activeServiceGetter();
    assert(current);
    expect(current).not.toBe(stale);
    const list = vi.spyOn(next, "list").mockResolvedValue([]);
    await current.list();
    expect(list).toHaveBeenCalledOnce();
    expect(activeHookSignal?.aborted).toBe(false);
    if (outcome === "commit") {
      fixture.runtime.requestEntryLifetime.beginClose();
    } else {
      markGatewayRestartDraining();
    }
    expect(activeHookSignal?.aborted).toBe(true);
  },
);

it("validates expanded replacement targets before draining their live owners", () =>
  verifyExpandedReplacementTargets(createRecoveryFixture));

it.each(["start", "stop"] as const)(
  "joins lifecycle %s hook completion before dependent work",
  (phase) => verifyLifecycleHookSettlement(createRecoveryFixture, phase),
);

it("disables and re-enables a plugin after its service cleanup fails", () =>
  verifyServiceCleanupRecovery(createRecoveryFixture));

it.for([undefined, false] as const)(
  "defers replacement without generation overlap opt-in (%s)",
  (generationOverlap, { signal }) =>
    verifyDeferredCandidateStartup(createRecoveryFixture, generationOverlap, signal),
);

it("defers mixed plugins without disturbing an opted predecessor's idle background authority", ({
  signal,
}) => verifyDeferredCandidateStartup(createRecoveryFixture, "mixed", signal));

it("publishes an opted-in successor before stopping an admitted call's service", ({ signal }) =>
  verifyOverlapPublishesDuringAdmittedCall(createRecoveryFixture, signal));

it("keeps the admitted predecessor serving when an overlapping successor fails preparation", ({
  signal,
}) => verifyOverlappingCandidatePreparationFailure(createRecoveryFixture, signal));

it.for(["reload again", "restart"] as const)(
  "owns overlapping plugin generations until their admitted callers finish across %s",
  (action, { signal }) =>
    verifyOverlappingGenerationRetirement(createRecoveryFixture, action, signal),
);

it("defers an exclusive successor without disturbing an older overlapping predecessor", ({
  signal,
}) => verifyExclusiveSuccessorKeepsOverlappingPredecessor(createRecoveryFixture, signal));

it("keeps old cleanup owned when the Gateway closes during plugin disable", () =>
  verifyPreCommitRetirementOwnership(createRecoveryFixture));

it.each(["live", "aborted-predecessor"] as const)(
  "resumes earlier sidecars when later replacement preparation fails (%s channel)",
  (mode) => verifyPreparedSidecarRecovery(createRecoveryFixture, mode),
);

it.each(["prepare", "committed"] as const)(
  "preserves the operation receipt when a %s failure has an unreadable message",
  (boundary) => verifyMalformedReloadFailureReceipt(createRecoveryFixture, boundary),
);

it("keeps another agent's decision request live across a default selection change", () =>
  verifyDecisionSelectionIsolation(createRecoveryFixture));

it("keeps an unchanged memory plugin's service running across an unrelated reload", () =>
  verifyUnchangedMemoryServiceSurvivesReload(createRecoveryFixture));

it.each(["retry", "shutdown"] as const)(
  "reports failed candidate startup and retires its dispatch before %s",
  (action) => verifyManagedCandidateRetirement(createRecoveryFixture, action),
);

it("keeps channel command provenance and webhook ingress live while replacement is deferred", () =>
  verifyChannelReplacementContracts(createRecoveryFixture));

it("leaves native command channels running when an unrelated replacement is deferred", async () => {
  const starts: string[] = [];
  const context = { channel: "native", isAuthorizedSender: true, commandBody: "/go", config: {} };
  let runRetained = async (): Promise<unknown> => undefined;
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    register(api, owner) {
      if (owner !== "sibling") {
        return;
      }
      api.registerCommand({ name: "go", description: "k", handler: async () => ({ text: "ok" }) });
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
  await expect(fixture.reload()).resolves.toMatchObject({ runtime: { restartRequired: true } });
  await Promise.all([manager.stopChannel("native"), manager.stopChannel("plain")]);
  expect(starts).toEqual(["plain", "native"]);
  await expect(runRetained()).resolves.toEqual({ text: "ok" });
});

it("keeps cold accounts isolated while their plugin replacement is deferred", () =>
  verifyColdAccountReplacement(createRecoveryFixture));

it("does not reopen a sibling fenced before a deferred replacement", async () => {
  const fixture = await createRecoveryFixture();
  const first = pluginInstance(fixture.previousRegistry);
  const sibling = pluginInstance(fixture.previousRegistry, "sibling");
  sibling.quiesce();
  await expect(fixture.reload()).resolves.toMatchObject({ runtime: { restartRequired: true } });
  expect(() => sibling.run(() => "stale")).toThrow("reloaded or disabled");
  expect(first.run(() => "still serving")).toBe("still serving");
  expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
  expectSiblingRetained(fixture);
});

it.each(["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"])(
  "preserves %s suppression when a replacement is deferred",
  async (flag) => {
    const channelId = "rollback-channel";
    const startAccount = vi.fn(async () => {});
    const fixture = await createRecoveryFixture({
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
    cleanups.push(() => manager.stopChannel(channelId));
    await expect(fixture.reload()).resolves.toMatchObject({ runtime: { restartRequired: true } });
    expect(startAccount).not.toHaveBeenCalled();
    expect(fixture.firstStart).toHaveBeenCalledOnce();
  },
);

it("keeps pending channel preparation on its owner while command replacement is deferred", async () => {
  const preparing = createDeferredCore();
  const release = createDeferredCore();
  const starts: string[] = [];
  const channelId = "reload-probe";
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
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
  cleanups.push(() => manager.stopChannel(channelId));
  const original = manager.startChannel(channelId).catch((error: unknown) => error);
  try {
    await preparing.promise;
    await expect(fixture.reload()).resolves.toMatchObject({ runtime: { restartRequired: true } });
    expect(starts).toEqual([]);
    release.resolve();
    await original;
    await vi.waitFor(() => expect(starts).toEqual(["default", "parked"]));
    expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
    expect(fixture.siblingStart).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await original;
  }
});

it.each(["defer", "disable", "rollback", "after-commit error"] as const)(
  "keeps discovery handles owned through deferral or disable: %s",
  async (outcome) => {
    await withEnvAsync(
      { NODE_ENV: "development", VITEST: undefined, OPENCLAW_DISABLE_BONJOUR: undefined },
      async () => {
        const handles: Array<{ owner: string; stops: number }> = [];
        const failure = new Error("discovery publication rejected");
        const fixture = await createRecoveryFixture({
          abortOnCandidateStart: false,
          beforePublish: async () => {
            if (outcome === "rollback") {
              throw failure;
            }
          },
          afterPublish: async () => {
            if (outcome === "after-commit error") {
              throw failure;
            }
          },
          register: (api, owner) => {
            api.registerGatewayDiscoveryService({
              id: owner,
              advertise: async () => {
                const handle = { owner, stops: 0 };
                handles.push(handle);
                return {
                  stop: () => {
                    handle.stops++;
                  },
                };
              },
            });
          },
        });
        const discovery = await startDiscovery(fixture, true);
        try {
          expect(handles).toHaveLength(2);
          const reload = fixture.reload(
            outcome === "defer"
              ? undefined
              : {
                  plugins: { allow: ["first", "sibling"], entries: { first: { enabled: false } } },
                },
          );
          if (outcome === "rollback" || outcome === "after-commit error") {
            await expect(reload).rejects.toMatchObject({
              details: { committed: outcome === "after-commit error" },
              cause: failure,
            });
          } else {
            expect((await reload).runtime.restartRequired ?? false).toBe(outcome === "defer");
          }
          expect(
            handles
              .filter((h) => h.stops === 0)
              .map((h) => h.owner)
              .toSorted(),
          ).toEqual(
            outcome === "defer" || outcome === "rollback" ? ["first", "sibling"] : ["sibling"],
          );
          expect(fixture.firstStart).toHaveBeenCalledTimes(outcome === "rollback" ? 2 : 1);
          expectSiblingRetained(fixture);
        } finally {
          await discovery.stop();
        }
        expect(handles.every((handle) => handle.stops === 1)).toBe(true);
      },
    );
  },
);

it.for([false, true])(
  "keeps transcript capture owned through deferral or disable (%s)",
  async (disable, { signal }) => {
    const stateDir = makeTrackedTempDir("gateway-transcript-deferred-", tempDirs);
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const config: OpenClawConfig = {
        plugins: { allow: ["first", "sibling"] },
        transcripts: {
          autoStart: [transcriptSource("first-room"), transcriptSource("sibling-capture")],
        },
      };
      const { fixture, sidecars, providers, first, sibling } =
        await createTranscriptRecoveryFixture(stateDir, config);
      try {
        const old = await first.waitForActiveCapture(1, signal);
        const retained = await sibling.waitForActiveCapture(1, signal);
        const retainedOwner = activeSessions.get(retained.session.sessionId);
        const result = await fixture.reload(
          disable
            ? {
                ...config,
                plugins: { ...config.plugins, entries: { first: { enabled: false } } },
              }
            : config,
        );
        expect(result.runtime.restartRequired ?? false).toBe(!disable);
        expect(first.unwatch).toHaveBeenCalledTimes(disable ? 1 : 0);
        expect(first.stop).toHaveBeenCalledTimes(disable ? 1 : 0);
        expect(sibling.unwatch).not.toHaveBeenCalled();
        expect(activeSessions.get(retained.session.sessionId)).toBe(retainedOwner);
        const store = new TranscriptsStore(path.join(stateDir, "transcripts"), {
          env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        });
        await old.onUtterance({ text: "old capture", final: true });
        expect((await store.readUtterancesForSession(old.session)).map((u) => u.text)).toEqual(
          disable ? [] : ["old capture"],
        );
        if (disable) {
          await fixture.reload(config);
          const enabled = providers.first[1]!;
          await enabled.waitForActiveCapture(1, signal);
          expect(sibling.watches).toHaveLength(1);
        } else {
          expect(providers.first).toHaveLength(1);
          expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
        }
        await stopTranscripts(sidecars, sibling);
      } finally {
        await sidecars.stop();
      }
    });
  },
);

it("starts the first configured transcript capture after plugin reload", async ({ signal }) => {
  const stateDir = makeTrackedTempDir("gateway-transcript-first-start-", tempDirs);
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const {
      fixture,
      sidecars,
      sibling: provider,
    } = await createTranscriptRecoveryFixture(
      stateDir,
      { plugins: { allow: ["first", "sibling"] } },
      { onlySibling: true },
    );
    try {
      expect(provider.watches).toHaveLength(0);
      const config: OpenClawConfig = {
        ...fixture.getConfig(),
        transcripts: {
          autoStart: [transcriptSource("sibling-capture", "room")],
        },
      };
      await fixture.reload(config, [], ["transcripts.autoStart"]);
      await vi.waitFor(() => expect(provider.watches).toHaveLength(1));
      await provider.waitForCapture(1, signal);
      expect(provider.watches[0]?.cfg).toEqual(config);
      expectSiblingRetained(fixture);
    } finally {
      await sidecars.stop();
    }
    expect(provider.unwatch).toHaveBeenCalledOnce();
    expect(provider.stop).toHaveBeenCalledOnce();
  });
});

it.for(["replace", "remove", "disable", "rollback"] as const)(
  "drains changed transcript configuration on a retained plugin before publication: %s",
  async (change, { signal }) => {
    const stateDir = makeTrackedTempDir("gateway-transcript-config-replacement-", tempDirs);
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const entry = (owner: string, channelId?: string) =>
        transcriptSource(`${owner}-capture`, channelId);
      const retainedSource = { ...entry("sibling", "retained-room"), guildId: "other-guild" };
      const config: OpenClawConfig = {
        plugins: { allow: ["first", "sibling"] },
        transcripts: { autoStart: [entry("first"), entry("sibling"), retainedSource] },
      };
      const events: string[] = [];
      const { fixture, sidecars, providers, first, sibling } =
        await createTranscriptRecoveryFixture(stateDir, config, {
          beforePublish: async () => {
            events.push("publish");
            if (change === "rollback") {
              throw new Error("fixture publication rejected");
            }
          },
        });
      const nextConfig: OpenClawConfig = {
        ...config,
        transcripts:
          change === "disable"
            ? { enabled: false, autoStart: config.transcripts?.autoStart }
            : {
                autoStart: [
                  entry("first"),
                  retainedSource,
                  ...(change === "replace" || change === "rollback"
                    ? [entry("sibling", "replacement-room")]
                    : []),
                ],
              },
      };
      sibling.unwatch.mockImplementation(() => {
        events.push("unwatch-sibling");
      });
      try {
        await Promise.all([
          first.waitForActiveCapture(1, signal),
          sibling.waitForActiveCapture(2, signal),
        ]);
        const retainedCapture = sibling.getActiveCaptureForChannel(retainedSource);
        const result = await fixture
          .reload(nextConfig, [], ["transcripts.autoStart"])
          .catch((error: unknown) => error);
        if (change === "rollback") {
          expect(result).toMatchObject({ details: { committed: false, pluginIds: [] } });
          expect(fixture.getConfig()).toBe(config);
        } else {
          expect(result).toMatchObject({ runtime: { pluginIds: [] } });
        }
        expect(events).toEqual([
          "unwatch-sibling",
          ...(change === "disable" ? ["unwatch-sibling"] : []),
          "publish",
        ]);
        expect(sibling.stop).toHaveBeenCalledTimes(change === "disable" ? 2 : 1);
        expect(first.stop).toHaveBeenCalledTimes(change === "disable" ? 1 : 0);
        expectSiblingRetained(fixture);
        expect(fixture.firstStart).toHaveBeenCalledOnce();
        expect(fixture.firstStop).not.toHaveBeenCalled();
        expect(providers.sibling).toHaveLength(1);
        if (change === "replace" || change === "rollback") {
          await sibling.waitForCapture(3, signal);
          expect(sibling.watches).toHaveLength(3);
          expectWatch(
            sibling,
            change === "rollback" ? config : nextConfig,
            change === "rollback" ? "original-room" : "replacement-room",
          );
        } else {
          expect([sibling.watches.length, sibling.captures.length]).toEqual([2, 2]);
        }
        expect(activeSessions.get(retainedCapture.session.sessionId)).toBe(
          change === "disable" ? undefined : retainedCapture,
        );
        expect(mocks.log.warn).not.toHaveBeenCalledWith(expect.stringContaining("already owns"));
      } finally {
        await sidecars.stop();
      }
    });
  },
);

it("keeps admitted decisions live when their provider replacement is deferred", () =>
  verifyDeferredDecisionAdmission(createRecoveryFixture));
