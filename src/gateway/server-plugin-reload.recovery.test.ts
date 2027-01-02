import "./server-startup-module-mocks.test-support.js";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AnyAgentTool } from "../agents/tools/common.js";
import { createTranscriptsTool } from "../agents/tools/transcripts-tool.js";
import { clearRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CronService } from "../cron/service.js";
import type { PluginHookGatewayContext } from "../plugins/hook-gateway.types.js";
import { recordPluginManifestInstallOwner } from "../plugins/manifest-install-owner.js";
import {
  createPluginCommandRuntime,
  isActiveRunSafePluginCommand,
} from "../plugins/plugin-command-runtime.js";
import { PluginInvocationScope } from "../plugins/plugin-invocation-scope.js";
import { clearPluginMetadataLifecycleCaches } from "../plugins/plugin-metadata-lifecycle.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { bindPluginRuntimeArtifactSelection } from "../plugins/plugin-runtime-artifact-binding.js";
import type { PluginToolRegistration } from "../plugins/registry-types.js";
import { clearActivePluginRegistry, resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { cleanupTrackedTempDirs, makeTrackedTempDir } from "../plugins/test-helpers/fs-fixtures.js";
import { bindPluginToolCallbacks } from "../plugins/tool-factory-runtime.js";
import type { OpenClawPluginApi, OpenClawPluginServiceContext } from "../plugins/types.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "../state/openclaw-state-db.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { activeSessions } from "../transcripts/capture-startup.js";
import { clearTranscriptCapturesForTest } from "../transcripts/capture.test-support.js";
import type { TranscriptStartRequest } from "../transcripts/provider-types.js";
import { TranscriptsStore } from "../transcripts/store.js";
import { createChannelManager } from "./server-channels.js";
import { startGatewayDiscovery } from "./server-discovery-runtime.js";
import {
  registerPluginReloadHealthTests,
  verifyIndependentPostCommitActivation,
  verifyLifecycleHookSettlement,
  verifyIndependentRollbackRestoration,
  verifyPreparedSidecarRecovery,
  verifyServiceCleanupRecovery,
} from "./server-plugin-reload.activation.test-support.js";
import {
  verifyActiveCallDrainLease,
  verifyAdmittedWorkBudgetIgnoresWallClockStep,
  verifyLateActiveCallDrainObservation,
} from "./server-plugin-reload.active-call.test-support.js";
import { verifyCancelledDrainRollbackLease } from "./server-plugin-reload.cancel-lease.test-support.js";
import {
  verifyDecisionSelectionIsolation,
  verifyDecisionEarlyReloadRecovery,
} from "./server-plugin-reload.decisions.test-support.js";
import {
  heldWork,
  pluginInstance,
  rejectWith,
  observeSettlement,
} from "./server-plugin-reload.fixture-tools.test-support.js";
import {
  verifyManagedCandidateRetirement,
  verifyOverlappingCandidatePreparationFailure,
  verifyOverlappingGenerationRetirement,
  verifySerializedCandidateStartup,
  verifyExpandedReplacementTargets,
  verifyPreCommitRetirementOwnership,
  verifyPendingServiceCleanupRetry,
  verifyGatewayCleanupRefusal,
  verifyPendingServiceCleanupRollback,
} from "./server-plugin-reload.managed-candidate.test-support.js";
import {
  verifyGatewayMemoryReplacement,
  verifyGatewayMemoryWatcherRestart,
  verifyUnchangedMemoryServiceSurvivesReload,
} from "./server-plugin-reload.memory.test-support.js";
import {
  createRecoveryChannelManager,
  invokeReloadMethod,
  observeRetainedWork,
  waitForChannelAbort,
  createPluginReloadRecoveryFixture,
  verifyChannelReplacementContracts,
  verifyColdAccountReplacement,
  verifyChannelCleanupFailureFence,
  verifyMalformedReloadFailureReceipt,
} from "./server-plugin-reload.recovery.test-support.js";
import {
  verifyCandidateResourceCleanup,
  verifyOverlapPublishesDuringAdmittedCall,
  registerPluginRetainedWorkReloadTests,
  verifySharedResourceReplacement,
  verifySerializedSuccessorJoinsOverlappingPredecessor,
} from "./server-plugin-reload.resources.test-support.js";
import { registerPluginServiceRecoveryTests } from "./server-plugin-reload.service-recovery.test-support.js";
import {
  createTranscriptRecoveryFixture,
  expectWatch,
  stopTranscripts,
} from "./server-plugin-reload.transcripts.test-support.js";
import { createReadinessChecker } from "./server/readiness.js";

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

function publicationFailure(outcome: string, failure: Error) {
  const reject = rejectWith(failure);
  return {
    ...(outcome === "rollback" ? { beforePublish: reject } : {}),
    ...(outcome === "after-commit error" ? { afterPublish: reject } : {}),
  };
}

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

it.each(["gateway_stop", "runtime-lifecycle"] as const)(
  "reopens a shared resource closed by %s after a setting changes without restarting its sibling",
  (cleanup) => verifySharedResourceReplacement(createRecoveryFixture, cleanup),
);

it.each([
  "upgrade",
  "same build",
  "refused publication",
  "still live",
  "late success",
  "disable",
  "other plugin",
  "other package",
  "unnamed package",
  "blank package",
  "disable failure",
] as const)(
  "settles a shared plugin singleton only on committed build retirement: %s",
  async (scenario) => {
    const pluginId = scenario === "other plugin" ? "other" : "codex";
    const disable = scenario === "disable" || scenario === "disable failure";
    const late = scenario === "late success" ? createDeferredCore() : undefined;
    const fails = scenario === "still live" || scenario === "disable failure";
    const key = Symbol(`pool:${pluginId}`);
    const pool = resolveGlobalSingleton(key, () => ({ closed: false }));
    cleanups.push(async () => {
      Reflect.deleteProperty(globalThis, key);
    });
    const retireBuild = vi.fn(async ({ packageVersion }: { packageVersion: string }) => {
      expect(packageVersion).toBe("1.0.0");
      if (fails) {
        throw new Error("Writer is still live");
      }
      await late?.promise;
      resolveGlobalSingleton(key, () => ({ closed: false })).closed = true;
    });
    let registrations = 0;
    const fixture = await createRecoveryFixture({
      primaryPluginId: pluginId,
      abortOnCandidateStart: false,
      registerFirst(api, record) {
        record.origin = "global";
        record.packageName =
          scenario === "other package" && registrations > 0 ? "other" : `@fixture/${pluginId}`;
        if (scenario === "unnamed package" || scenario === "blank package") {
          record.packageName = scenario === "blank package" ? "  " : undefined;
        }
        record.packageVersion =
          ++registrations === 1 || scenario === "same build" ? "1.0.0" : "2.0.0";
        if (registrations !== 1 || scenario !== "upgrade") {
          api.lifecycle.registerRuntimeLifecycle({ id: "pool", retireBuild });
        }
      },
      beforePublish: async () => {
        if (registrations === 2) {
          expect(retireBuild).not.toHaveBeenCalled();
        }
        if (scenario === "refused publication") {
          throw new Error("publication refused");
        }
      },
    });
    const held = scenario === "disable failure" ? fixture.instance().retainConsumer() : undefined;
    const drain = held && observeRetainedWork(fixture.instance());
    const reload = fixture.reload(
      disable ? { plugins: { entries: { [pluginId]: { enabled: false } } } } : undefined,
    );
    if (held && drain) {
      const operation = observeSettlement(reload);
      try {
        await Promise.race([drain.entered, operation.result]);
        expect(operation.state.settled).toBe(false);
        expect(retireBuild).not.toHaveBeenCalled();
      } finally {
        held.release();
        drain.restore();
      }
    }
    if (scenario === "refused publication") {
      await expect(reload).rejects.toMatchObject({ details: { committed: false } });
    } else if (fails || late) {
      await expect(reload).rejects.toMatchObject({
        details: { committed: true, phase: "dispose" },
        message: expect.stringContaining(late ? "still retiring" : "Restart the Gateway"),
      });
      expect(fixture.firstStart).toHaveBeenCalledOnce();
      const readiness = createReadinessChecker({
        startedAt: Date.now(),
        channelManager: fixture.runtime.channelManager,
        shouldSkipChannelReadiness: () => true,
        getPluginReloadStatus: fixture.owner.getReloadStatus,
      });
      expect(readiness().coreReady).toBe(true);
      await expect(
        fixture.reload({ plugins: { allow: [pluginId, "sibling"] } }),
      ).rejects.toMatchObject({
        details: { committed: false },
        message: expect.stringContaining("1.0.0"),
      });
      expect(readiness().coreReady).toBe(true);
      if (late) {
        late.resolve();
        await vi.waitFor(() => expect(pool.closed).toBe(true));
        await expect(fixture.reload()).resolves.toMatchObject({
          runtime: { pluginIds: [pluginId] },
        });
      }
    } else {
      await expect(reload).resolves.toMatchObject({ runtime: { pluginIds: [pluginId] } });
    }
    const retained =
      scenario === "same build" ||
      scenario === "refused publication" ||
      scenario === "other package" ||
      scenario === "unnamed package" ||
      scenario === "blank package";
    expect(retireBuild).toHaveBeenCalledTimes(retained ? 0 : 1);
    expect(pool.closed).toBe(!retained && !fails);
    expectSiblingRetained(fixture);
  },
);

it("flushes failed candidate services before closing their shared resources", () =>
  verifyCandidateResourceCleanup(createRecoveryFixture));

registerPluginRetainedWorkReloadTests(createRecoveryFixture);

it("serves retained tools during quiescence and restores fresh calls after drain cancellation", async () => {
  const controller = new AbortController();
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    waitForDrain: true,
    drainSignal: controller.signal,
  });
  const instance = fixture.instance();
  const record = fixture.previousRegistry.plugins.find((candidate) => candidate.id === "first");
  assert(record);
  const scope = new PluginInvocationScope(fixture.previousRegistry, [instance], {
    retained: true,
  });
  const raw: AnyAgentTool = {
    name: "probe",
    label: "Probe",
    description: "probe",
    parameters: { type: "object", properties: {} },
    execute: async () => ({
      content: [{ type: "text", text: instance.wrap(() => "served")() }],
      details: undefined,
    }),
  };
  const entry: PluginToolRegistration = {
    pluginId: record.id,
    source: record.source,
    names: ["probe"],
    optional: false,
    factory: () => raw,
  };
  const tool = bindPluginToolCallbacks(entry, fixture.previousRegistry, raw);
  const reloading = fixture.reload().catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(instance.acceptingCalls).toBe(false), { timeout: 10_000 });
    await expect(tool.execute("fresh", {})).rejects.toThrow("no longer active");
    await expect(scope.run(() => tool.execute("held", {}))).resolves.toMatchObject({
      content: [{ type: "text", text: "served" }],
    });
    controller.abort(new Error("operator cancelled after held call"));
    expect(await reloading).toMatchObject({
      message: expect.stringContaining("operator cancelled"),
    });
    expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
    expect(instance.acceptingCalls).toBe(true);
    await expect(tool.execute("fresh-after-rollback", {})).resolves.toMatchObject({
      content: [{ type: "text", text: "served" }],
    });
  } finally {
    controller.abort();
    scope.release();
    await reloading;
  }
});

it.each([false, true])(
  "keeps a file-snapshot predecessor when its candidate fails to register (overlap %s)",
  async (generationOverlap) => {
    let bytes = 100;
    const snapshots: string[] = [];
    const fixture = await createRecoveryFixture({
      generationOverlap,
      abortOnCandidateStart: false,
      registerFirst() {
        if (bytes > 16_384) {
          throw new Error("instruction file 1 could not be loaded");
        }
        snapshots.push(`${bytes} bytes`);
      },
    });
    const predecessor = pluginInstance(fixture.registryOwner.registry);
    bytes = 21_000;
    const failure = await fixture.reload().catch((error: unknown) => error);
    expect(failure).toMatchObject({ details: { committed: false } });
    expect(String(failure)).toContain("instruction file 1 could not be loaded");
    if (!generationOverlap) {
      expect(String(failure)).toContain("previous instance could not be restored");
      expect(() => predecessor.run(() => "stale")).toThrow("reloaded or disabled");
      return;
    }
    expect(String(failure)).not.toContain("could not be restored");
    expect(failure).not.toMatchObject({ details: { runtimeRestorationFailed: true } });
    expect(pluginInstance(fixture.registryOwner.registry)).toBe(predecessor);
    expect(predecessor.run(() => "kept")).toBe("kept");
    expect(snapshots).toEqual(["100 bytes"]);
    bytes = 200;
    await fixture.reload();
    expect(snapshots).toEqual(["100 bytes", "200 bytes"]);
    expect(pluginInstance(fixture.registryOwner.registry)).not.toBe(predecessor);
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
  const reloading = observeSettlement(fixture.reload());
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
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      ...publicationFailure(outcome, new Error("Cron getter rollback")),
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
    if (outcome === "rollback") {
      await expect(fixture.reload()).rejects.toThrow("Cron getter rollback");
    } else {
      await fixture.reload();
    }
    assert(serviceGetter && hookGetter);
    expect(hookGetter()).toBe(first);
    const stale = serviceGetter();
    assert(stale);

    fixture.runtime.runtimeState.cronState.cron = next;
    expect(hookGetter()).toBe(next);
    const current = serviceGetter();
    assert(current);
    expect(current).not.toBe(stale);
    const list = vi.spyOn(next, "list").mockResolvedValue([]);
    await current.list();
    expect(list).toHaveBeenCalledOnce();
    expect(hookSignal?.aborted).toBe(false);
    if (outcome === "commit") {
      fixture.runtime.requestEntryLifetime.beginClose();
    } else {
      markGatewayRestartDraining();
    }
    expect(hookSignal?.aborted).toBe(true);
  },
);

it.each(["mixed", "serialized", "overlap", "shared package", "all busy", "wait"] as const)(
  "selects ready packages using effective batch overlap: %s",
  async (mode) => {
    const fixture = await createRecoveryFixture({
      abortOnCandidateStart: false,
      generationOverlap: mode !== "serialized",
      siblingOverlap: mode === "overlap",
      reloadGroups: mode === "shared package" ? [["first", "sibling"]] : [["first"], ["sibling"]],
      waitForDrain: mode === "wait",
    });
    const busy = fixture.instance();
    const release = busy.retainWork("prepared-generation-lease");
    const releaseSibling =
      mode === "all busy" ? fixture.instance("sibling").retainWork() : undefined;
    const draining = createDeferredCore();
    const wait = busy.waitForRetainedWork.bind(busy);
    const drain = vi.spyOn(busy, "waitForRetainedWork").mockImplementation((...args) => {
      draining.resolve();
      return wait(...args);
    });
    const operation = fixture.reload(undefined, ["first", "sibling"]);
    const split = mode === "mixed" || mode === "serialized";
    try {
      await Promise.race([operation, draining.promise]);
      if (mode === "shared package" || mode === "wait" || mode === "all busy") {
        expect(drain).toHaveBeenCalled();
        releaseSibling?.();
        release();
      } else {
        expect(drain).not.toHaveBeenCalled();
      }
      const { runtime } = await operation;
      expect(runtime.pluginIds).toEqual(split ? ["sibling"] : ["first", "sibling"]);
      if (split) {
        expect(busy.retainedWorkCount).toBe(1);
        expect(busy.run(() => "still live")).toBe("still live");
        fixture.expectServices({ firstStop: 0, siblingStop: 1 });
      }
    } finally {
      releaseSibling?.();
      release();
      await operation;
      drain.mockRestore();
    }
  },
);

it("validates expanded replacement targets before draining their live owners", () =>
  verifyExpandedReplacementTargets(createRecoveryFixture));

it.each([
  "channel-retry",
  "publication",
  "notification",
  "memory",
  "sidecar",
  "hook-and-channel",
] as const)("finishes independent post-commit activation after a %s failure", (boundary) =>
  verifyIndependentPostCommitActivation(createRecoveryFixture, boundary),
);

registerPluginReloadHealthTests(createRecoveryFixture);

it.each(["start", "stop"] as const)(
  "joins lifecycle %s hook completion before dependent work",
  (phase) => verifyLifecycleHookSettlement(createRecoveryFixture, phase),
);

it.each(["services", "channel"] as const)(
  "finishes independent rollback restoration after a %s failure",
  (boundary) => verifyIndependentRollbackRestoration(createRecoveryFixture, boundary),
);

it("disables and re-enables a plugin after its service cleanup fails", () =>
  verifyServiceCleanupRecovery(createRecoveryFixture));

it("preserves pending old service cleanup when candidate startup fails", () =>
  verifyPendingServiceCleanupRollback(createRecoveryFixture));

it.for([undefined, false] as const)(
  "keeps registration serialized without generation overlap opt-in (%s)",
  (generationOverlap, { signal }) =>
    verifySerializedCandidateStartup(createRecoveryFixture, generationOverlap, signal),
);

it("serializes mixed plugins without draining an opted predecessor's idle background authority", ({
  signal,
}) => verifySerializedCandidateStartup(createRecoveryFixture, "mixed", signal));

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

it("joins an older overlapping predecessor before registering a serialized successor", ({
  signal,
}) => verifySerializedSuccessorJoinsOverlappingPredecessor(createRecoveryFixture, signal));

it.each([15_000, 70_000])(
  "waits for an admitted write before replacement and keeps serving on timeout (%i ms)",
  (holdMs) =>
    verifyActiveCallDrainLease(
      createRecoveryFixture,
      makeTrackedTempDir("gateway-active-call-drain", tempDirs),
      holdMs,
    ),
);

it("keeps restored plugins serving when an expired drain observation settles late", () =>
  verifyLateActiveCallDrainObservation(createRecoveryFixture));

it("bounds the admitted-work drain budget across a wall-clock step", () =>
  verifyAdmittedWorkBudgetIgnoresWallClockStep(createRecoveryFixture));

it("keeps the lifecycle lease through cancelled drain rollback before admitting another writer", () =>
  verifyCancelledDrainRollbackLease(
    createRecoveryFixture,
    makeTrackedTempDir("gateway-cancelled-drain-lease", tempDirs),
  ));

it("keeps old cleanup owned when the Gateway closes before replacement publication", () =>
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

it.each(["held-close", "failed-close"] as const)(
  "drains retained memory before Gateway provider replacement (%s)",
  (mode) => verifyGatewayMemoryReplacement(createRecoveryFixture, mode),
);

it.for(["pending", "initialized", "separate-registry", "rollback"] as const)(
  "restarts retained memory watchers after provider-only reload (%s)",
  (providerState, { signal }) =>
    verifyGatewayMemoryWatcherRestart(createRecoveryFixture, providerState, signal),
);

it("keeps an unchanged memory plugin's service running across an unrelated reload", () =>
  verifyUnchangedMemoryServiceSurvivesReload(createRecoveryFixture));

it.for([
  { owner: "retained", failure: "before-drain" },
  { owner: "retained", failure: "checkpoint" },
  { owner: "replaced", failure: "checkpoint" },
  { owner: "retained", failure: "restart" },
  { owner: "replaced", failure: "restart" },
] as const)(
  "recovers $owner memory indexing after early $failure failure",
  (recovery, { signal }) =>
    verifyGatewayMemoryWatcherRestart(createRecoveryFixture, "initialized", signal, recovery),
);

it.each(["retry", "shutdown"] as const)(
  "reports failed candidate startup and retires its dispatch before %s",
  (action) => verifyManagedCandidateRetirement(createRecoveryFixture, action),
);

it("replaces channel command provenance while keeping webhook ingress retryable", () =>
  verifyChannelReplacementContracts(createRecoveryFixture));

it("restarts a third-party adapter that keeps a prepared command when an unrelated plugin reloads", async () => {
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
  await fixture.reload();
  await Promise.all([manager.stopChannel("native"), manager.stopChannel("plain")]);
  expect(starts).toEqual(["plain", "native", "native"]);
  await expect(runRetained()).resolves.toEqual({ text: "ok" });
});

async function reloadWithChatPlugin(
  plugins: NonNullable<OpenClawConfig["plugins"]>,
  installedBefore = false,
) {
  const chatPlugin = (id: string, channel: string) => ({
    id,
    origin: "global" as const,
    channels: [channel],
    enabledByDefault: false,
  });
  const metadata = (withChat: boolean) =>
    Object.assign(
      createPluginMetadataSnapshotFixture({
        plugins: [
          { id: "first" },
          { id: "sibling" },
          chatPlugin("old-plugin", "old-chat"),
          ...(withChat ? [chatPlugin("chat-plugin", "new-chat")] : []),
        ],
      }),
      { discovery: { candidates: [], diagnostics: [] } },
    );
  mocks.resolveConfigWidePluginMetadataSnapshot.mockImplementation(() => metadata(true));
  const fixture = await createRecoveryFixture({
    abortOnCandidateStart: false,
    config: {
      channels: { "new-chat": { enabled: true }, "old-chat": { enabled: true } },
      plugins,
    },
    pluginMetadataSnapshot: metadata(installedBefore),
  });
  await fixture.reload();
  await fixture.reload();
  return mocks.log.warn.mock.calls
    .flat()
    .filter((message) => String(message).includes("configured channel warning"));
}

it.each([
  {
    state: "is not enabled",
    plugins: {},
    fix: "Add plugins.entries.chat-plugin.enabled=true.",
  },
  {
    state: "is missing from plugins.allow",
    plugins: { allow: ["first", "sibling"] },
    fix: 'Include "chat-plugin" in plugins.allow.',
  },
])("says once how to turn on a new channel plugin that $state", async ({ plugins, fix }) => {
  expect(await reloadWithChatPlugin(plugins)).toEqual([expect.stringContaining(fix)]);
});

it.each([
  { state: "is disabled", plugins: { entries: { "chat-plugin": { enabled: false } } } },
  { state: "is denied", plugins: { deny: ["chat-plugin"] } },
  { state: "was installed before", plugins: {}, installedBefore: true },
])("adds no advice for a channel plugin that $state", async ({ plugins, installedBefore }) => {
  expect(await reloadWithChatPlugin(plugins, installedBefore)).toEqual([]);
});

const bundled = { origin: "bundled" as const };
const official = {
  origin: "global" as const,
  trustedOfficialInstall: true,
  packageName: "@openclaw/chat",
};
it.each([
  { reload: "a plugin without skills", adapter: bundled, restarts: [] },
  {
    reload: "a plugin without skills (official install)",
    adapter: official,
    restarts: [],
  },
  {
    reload: "a plugin without skills (unlisted official adapter)",
    adapterId: "new-chat",
    adapter: official,
    restarts: ["native"],
  },
  {
    reload: "a plugin without skills (install that is not official)",
    adapter: { origin: "global" as const },
    restarts: ["native"],
  },
  { reload: "a plugin with skills", adapter: bundled, skills: ["a", "a"], restarts: ["native"] },
  { reload: "a plugin that drops skills", adapter: bundled, skills: ["a"], restarts: ["native"] },
  {
    reload: "a plugin without skills after another plugin's skills moved",
    adapter: bundled,
    skillOwner: "other",
    skills: ["a", "b"],
    restarts: ["native"],
  },
  {
    reload: "a plugin without skills beside unchanged skills",
    adapter: bundled,
    skillOwner: "other",
    skills: ["a", "a"],
    restarts: [],
  },
  {
    reload: "a plugin without skills after a skill plugin was installed",
    adapter: bundled,
    skillOwner: "other",
    skills: [undefined, "a"],
    restarts: ["native"],
  },
  {
    reload: "a plugin without skills after a skill plugin was reinstalled",
    adapter: bundled,
    skillOwner: "other",
    skills: ["a", "a"],
    installedAt: ["2026-01-01", "2026-01-02"],
    restarts: ["native"],
  },
  {
    reload: "a plugin without skills after bundle commands were reinstalled",
    adapter: bundled,
    skillOwner: "other",
    bundleCapabilities: ["commands"],
    installedAt: ["2026-01-01", "2026-01-02"],
    restarts: ["native"],
  },
  {
    reload: "a plugin without skills beside an unchanged installed skill plugin",
    adapter: bundled,
    skillOwner: "other",
    skills: ["a", "a"],
    installedAt: ["2026-01-01", "2026-01-01"],
    restarts: [],
  },
  {
    reload: "a plugin without skills after a skill plugin's install record lost its version pin",
    adapter: bundled,
    skillOwner: "other",
    skills: ["a", "a"],
    installedAt: ["2026-01-01", "2026-01-01"],
    installSpec: ["clawhub:other@1.0.0", "clawhub:other"],
    restarts: [],
  },
  {
    reload: "plugin config",
    adapter: bundled,
    changedPaths: ["plugins.entries.first.config"],
    restarts: ["native"],
  },
  {
    reload: "a plugin that adds a command",
    adapter: bundled,
    addsCommand: true,
    restarts: ["native", "plain"],
  },
  {
    reload: "an overlapping plugin beside another plugin's command",
    adapter: bundled,
    overlap: true,
    restarts: ["native"],
  },
  {
    reload: "an overlapping plugin that adds a command beside another plugin's command",
    adapter: bundled,
    overlap: true,
    addsCommand: true,
    restarts: ["native", "plain"],
  },
])("restarts $restarts when reloading $reload", async (row) => {
  const adapterId = row.adapterId ?? "slack";
  const starts: string[] = [];
  let firstLoads = 0;
  let runRetained = async (): Promise<unknown> => undefined;
  const makeSnapshot = (generation: 0 | 1) => {
    const skill = row.skills?.[generation];
    const installedAt = row.installedAt?.[generation];
    const contributor = {
      id: row.skillOwner ?? "first",
      skills: skill ? [skill] : [],
      bundleCapabilities: row.bundleCapabilities,
    };
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        ...["first", adapterId].filter((id) => id !== contributor.id).map((id) => ({ id })),
        ...(contributor.id === "first" || skill || installedAt
          ? [
              installedAt
                ? recordPluginManifestInstallOwner(contributor, contributor.id)
                : contributor,
            ]
          : []),
      ],
    });
    return Object.assign(snapshot, {
      index: {
        ...snapshot.index,
        installRecords: installedAt
          ? {
              [contributor.id]: {
                source: "clawhub" as const,
                clawhubPackage: contributor.id,
                version: "1.0.0",
                spec: row.installSpec?.[generation],
                installedAt,
              },
            }
          : {},
      },
      discovery: { candidates: [], diagnostics: [] },
    });
  };
  mocks.resolveConfigWidePluginMetadataSnapshot.mockImplementation(() => makeSnapshot(1));
  const fixture = await createRecoveryFixture({
    siblingPluginId: adapterId,
    pluginMetadataSnapshot: makeSnapshot(0),
    abortOnCandidateStart: false,
    generationOverlap: row.overlap,
    register(api, owner, record) {
      const handler = async () => ({ text: "ok" });
      if (owner === "first") {
        firstLoads += 1;
        if (row.addsCommand && firstLoads > 1) {
          api.registerCommand({ name: "added", description: "k", handler });
        }
        return;
      }
      Object.assign(record, row.adapter);
      api.registerCommand({ name: "go", description: "k", activeRunSafe: true, handler });
      for (const id of ["native", "plain"]) {
        const capabilities = { chatTypes: ["direct" as const], nativeCommands: id === "native" };
        const startAccount = async ({ abortSignal }: { abortSignal: AbortSignal }) => {
          starts.push(id);
          const candidate = createPluginCommandRuntime().listNativeCandidates(id)[0];
          const inStartupScope = AsyncLocalStorage.snapshot();
          runRetained = () =>
            inStartupScope(async () => {
              expect(abortSignal.aborted).toBe(false);
              expect(isActiveRunSafePluginCommand("/go", { channel: id })).toBe(true);
              const dispatch = candidate?.prepareDispatch();
              assert(dispatch?.kind === "plugin");
              return dispatch.execute({
                channel: id,
                isAuthorizedSender: true,
                commandBody: "/go",
                config: {},
              });
            });
          await waitForChannelAbort(abortSignal);
        };
        const base = createChannelTestPluginBase({ id, capabilities });
        api.registerChannel({ plugin: { ...base, gateway: { startAccount } } });
      }
    },
  });
  const manager = createRecoveryChannelManager(fixture);
  fixture.runtime.channelManager = manager;
  try {
    await manager.startChannel("plain");
    await manager.startChannel("native");
    await fixture.reload(undefined, undefined, row.changedPaths);
    expect(starts.slice(2).toSorted()).toEqual(row.restarts);
    await expect(runRetained()).resolves.toEqual({ text: "ok" });
  } finally {
    await Promise.all([manager.stopChannel("native"), manager.stopChannel("plain")]);
  }
});

it.each([
  { cleanup: "succeeds", cleanupFails: false },
  { cleanup: "fails", cleanupFails: true },
])(
  "keeps replies and the published plugin when an overlapping plugin adds the first command (cleanup $cleanup)",
  async (row) => {
    const work = heldWork();
    const cleanupFailure = new Error("candidate cleanup failed");
    const replies: Promise<string>[] = [];
    let loads = 0;
    const fixture = await createRecoveryFixture({
      siblingPluginId: "slack",
      generationOverlap: true,
      abortOnCandidateStart: false,
      candidateStart: () => assert.fail("candidate start failed"),
      expectedMetadataCloseError: row.cleanupFails ? cleanupFailure : undefined,
      register(api, owner, record) {
        if (owner === "first") {
          const load = ++loads;
          api.registerGatewayMethod("first.answer", ({ respond }) => respond(true, { load }));
          if (load > 1) {
            api.registerCommand({ name: "added", description: "k", handler: async () => ({}) });
            assert(api.lifecycle.onDispose);
            api.lifecycle.onDispose(() => {
              if (row.cleanupFails) {
                throw cleanupFailure;
              }
            });
          }
          return;
        }
        Object.assign(record, bundled);
        const startAccount = async ({ abortSignal }: { abortSignal: AbortSignal }) => {
          const answer = work.run();
          const cancelled = waitForChannelAbort(abortSignal);
          replies.push(
            Promise.race([answer.then(() => "delivered"), cancelled.then(() => "cancelled")]),
          );
          await cancelled;
        };
        const capabilities = { chatTypes: ["direct" as const], nativeCommands: true };
        const base = createChannelTestPluginBase({ id: "chat", capabilities });
        api.registerChannel({ plugin: { ...base, gateway: { startAccount } } });
      },
    });
    const manager = createRecoveryChannelManager(fixture);
    fixture.runtime.channelManager = manager;
    try {
      await manager.startChannel("chat");
      await work.entered;
      const failure = await fixture.reload().catch((error: unknown) => error);
      const answer = await invokeReloadMethod(fixture.registryOwner.registry, "first.answer");
      expect(answer.mock.calls[0]?.slice(0, 2)).toEqual([true, { load: 1 }]);
      work.release();
      await expect(Promise.all(replies)).resolves.toEqual(["delivered"]);
      expect(String(failure)).toContain("remove generationOverlap from its manifest");
    } finally {
      work.release();
      await manager.stopChannel("chat");
    }
  },
);

it("keeps cold accounts isolated while replacing their plugin and healthy accounts", () =>
  verifyColdAccountReplacement(createRecoveryFixture));

it.each(["rejection", "timeout"] as const)(
  "refuses recovery after channel cleanup %s while retaining predecessor fences",
  (failure) => verifyChannelCleanupFailureFence(createRecoveryFixture, failure),
);

it("does not reopen a sibling fenced before this replacement rolls back", async () => {
  const fixture = await createRecoveryFixture();
  const first = pluginInstance(fixture.previousRegistry);
  const sibling = pluginInstance(fixture.previousRegistry, "sibling");
  sibling.quiesce();
  await expect(fixture.reload()).rejects.toMatchObject({ details: { committed: false } });
  expect(() => sibling.run(() => "stale")).toThrow("reloaded or disabled");
  expect(() => first.run(() => "stale")).toThrow("reloaded or disabled");
  const restored = pluginInstance(fixture.registryOwner.registry);
  expect(restored.run(() => "restored")).toBe("restored");
  expectSiblingRetained(fixture);
});

it.each(["OPENCLAW_SKIP_CHANNELS", "OPENCLAW_SKIP_PROVIDERS"])(
  "preserves %s suppression when a candidate rolls back",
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
    await expect(fixture.reload()).rejects.toMatchObject({ details: { committed: false } });
    expect(startAccount).not.toHaveBeenCalled();
    expect(fixture.firstStart).toHaveBeenCalledTimes(2);
  },
);

it("refuses recovery after gateway cleanup times out while retaining sibling channels", () =>
  verifyGatewayCleanupRefusal(createRecoveryFixture));

it("bounds the wait for service startup and keeps retired dispatch fenced across retry", () =>
  verifyPendingServiceCleanupRetry(createRecoveryFixture));

it.each(["commit", "rollback"])(
  "restarts pending channel preparation after command changes: %s",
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
    cleanups.push(() => manager.stopChannel(channelId));
    await manager.stopChannel(channelId, "parked");
    const original = manager.startChannel(channelId).catch((error: unknown) => error);
    try {
      await preparing.promise;
      if (outcome === "rollback") {
        await expect(fixture.reload()).rejects.toThrow("rollback probe");
      } else {
        await fixture.reload();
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
    }
  },
);

it.each(["rollback", "after-commit error", "late startup", "stop refused"] as const)(
  "keeps discovery handles owned across plugin replacement: %s",
  async (outcome) => {
    await withEnvAsync(
      {
        NODE_ENV: "development",
        VITEST: undefined,
        OPENCLAW_DISABLE_BONJOUR: undefined,
        OPENCLAW_GATEWAY_DISCOVERY_ADVERTISE_TIMEOUT_MS: "10",
      },
      async () => {
        const releaseStartup = createDeferredCore();
        const registrations = {
          first: [] as OpenClawPluginApi[],
          sibling: [] as OpenClawPluginApi[],
        };
        const handles: Array<{ api: OpenClawPluginApi; stops: number }> = [];
        const failure = new Error("publication rejected");
        const fixture = await createRecoveryFixture({
          abortOnCandidateStart: false,
          ...(outcome === "stop refused" ? { initialStop: rejectWith(failure) } : {}),
          register: (api, owner) => {
            registrations[owner].push(api);
            api.registerGatewayDiscoveryService({
              id: owner,
              advertise: async () => {
                const handle = { api, stops: 0 };
                handles.push(handle);
                if (outcome === "late startup" && handles.length === 1) {
                  await releaseStartup.promise;
                }
                return {
                  stop: () => {
                    handle.stops += 1;
                  },
                };
              },
            });
          },
          ...publicationFailure(outcome, failure),
        });
        cleanups.push(async () => {
          releaseStartup.resolve();
          await fixture.runtime.runtimeState.discovery?.stop();
        });
        const discovery = await startDiscovery(fixture, true);
        try {
          expect(handles).toHaveLength(2);
          if (outcome !== "late startup") {
            await expect(fixture.reload()).rejects.toMatchObject({
              details: { committed: outcome === "after-commit error" },
              ...(outcome === "stop refused" ? {} : { cause: failure }),
            });
          } else {
            const reloading = fixture.reload();
            void reloading.catch(() => {});
            try {
              await vi.waitFor(() =>
                expect(fixture.owner.getReloadStatus()).toMatchObject({
                  phase: "reloading",
                  deadlineAtMs: expect.any(Number),
                }),
              );
              expect(fixture.firstStop).not.toHaveBeenCalled();
            } finally {
              releaseStartup.resolve();
              await reloading;
            }
          }
          expect(
            handles.filter((handle) => handle.stops === 0).map((handle) => handle.api),
          ).toEqual(
            expect.arrayContaining([
              registrations.sibling[0],
              ...(outcome === "stop refused" ? [] : [registrations.first.at(-1)]),
            ]),
          );
          expect(handles.filter((handle) => handle.stops === 0)).toHaveLength(
            outcome === "stop refused" ? 1 : 2,
          );
          expect(registrations.sibling).toHaveLength(1);
          expectSiblingRetained(fixture);
        } finally {
          releaseStartup.resolve();
          await discovery.stop();
        }
        expect(handles.every((handle) => handle.stops === 1)).toBe(true);
      },
    );
  },
);

it.for([
  "commit",
  "rollback",
  "after-commit error",
  "stop refused",
  "deferred startup",
  "delayed stop",
  "manual stop",
] as const)(
  "keeps startup transcript capture owned across plugin replacement: %s",
  async (outcome, { signal }) => {
    const stateDir = makeTrackedTempDir("gateway-transcript-replacement-", tempDirs);
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      const entry = (owner: string, channelId?: string) =>
        transcriptSource(owner === "sibling" ? "sibling-capture" : `${owner}-room`, channelId);
      const config: OpenClawConfig = {
        plugins: { allow: ["first", "sibling"] },
        transcripts: { autoStart: [entry("first"), entry("sibling")] },
      };
      const failure = new Error("fixture publication rejected");
      const startupReady = outcome === "deferred startup" ? createDeferredCore() : undefined;
      const { fixture, sidecars, providers, first, sibling } =
        await createTranscriptRecoveryFixture(
          { createRecoveryFixture, log: mocks.log, cleanups },
          stateDir,
          config,
          {
            ...publicationFailure(outcome, failure),
            ready: startupReady?.promise,
          },
        );
      const acceptedConfig = {
        ...config,
        transcripts: { autoStart: [entry("first", "replacement-room"), entry("sibling")] },
      };
      const stopEntered = createDeferredCore();
      const stopRelease = createDeferredCore();
      let manualStop: Promise<unknown> | undefined;
      let pendingReload: Promise<unknown> | undefined;
      try {
        if (outcome === "deferred startup") {
          expect(first.watches).toHaveLength(0);
          expect(sibling.watches).toHaveLength(0);
          const receipt = await fixture.reload(acceptedConfig);
          expect(receipt).toMatchObject({ runtime: { pluginIds: ["first"] } });
          startupReady!.resolve();
          const current = providers.first[1]!;
          await current.waitForActiveCapture(1, signal);
          await sibling.waitForActiveCapture(1, signal);
          expect(first).toMatchObject({ watches: [], captures: [] });
          expectWatch(current, acceptedConfig, "replacement-room", 0);
          expect(sibling.watches).toHaveLength(1);
          await stopTranscripts(sidecars, sibling);
          return;
        }
        const oldCapture = await first.waitForActiveCapture(1, signal);
        const siblingCapture = await sibling.waitForActiveCapture(1, signal);
        const oldOwner = activeSessions.get(oldCapture.session.sessionId);
        const siblingOwner = activeSessions.get(siblingCapture.session.sessionId);
        const expectPendingCleanup = () => {
          expect(fixture.registryOwner.registry).toBe(fixture.previousRegistry);
          expect(fixture.firstStop).not.toHaveBeenCalled();
          expect(first.stop).toHaveBeenCalledOnce();
          expect(activeSessions.get(oldCapture.session.sessionId)).toBe(oldOwner);
          expect(first.watches).toHaveLength(1);
          expect(providers.first).toHaveLength(1);
          expect(activeSessions.get(siblingCapture.session.sessionId)).toBe(siblingOwner);
        };
        if (outcome === "stop refused") {
          first.stop.mockResolvedValue({ ok: false, error: "fixture capture still active" });
        }
        const boundedStop = outcome === "delayed stop" || outcome === "manual stop";
        let result: unknown;
        if (boundedStop) {
          vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
          first.stop.mockImplementation(async ({ sessionId }) => {
            stopEntered.resolve();
            await stopRelease.promise;
            return { ok: true, sessionId };
          });
          if (outcome === "manual stop") {
            const tool = createTranscriptsTool({
              config,
              caller: { kind: "operator", source: "local" },
            });
            manualStop = withPluginRuntimeRegistryScope(fixture.registryOwner.registry, () =>
              tool.execute("manual-stop-before-reload", {
                action: "stop",
                sessionId: oldCapture.session.sessionId,
              }),
            ).catch((error: unknown) => error);
            await Promise.race([
              stopEntered.promise,
              manualStop.then(() => expect(first.stop).toHaveBeenCalledOnce()),
            ]);
          }
          const reload = observeSettlement(fixture.reload(acceptedConfig));
          pendingReload = reload.result;
          await Promise.race([
            stopEntered.promise,
            pendingReload.then(() => expect(first.stop).toHaveBeenCalledOnce()),
          ]);
          await vi.advanceTimersByTimeAsync(5_000);
          vi.useRealTimers();
          if (outcome === "manual stop") {
            await vi.waitFor(() => expect(reload.state.settled).toBe(true));
            expect(await pendingReload).toMatchObject({
              details: { phase: "drain", committed: false },
            });
          } else {
            expect(reload.state.settled).toBe(false);
          }
          expectPendingCleanup();
          expect(oldOwner?.stopping).toBe(true);
          stopRelease.resolve();
          if (manualStop) {
            expect(await manualStop).toMatchObject({
              details: { sessionId: oldCapture.session.sessionId },
            });
            result = await fixture.reload(acceptedConfig);
          } else {
            result = await pendingReload;
          }
          expect(activeSessions.get(oldCapture.session.sessionId)).not.toBe(oldOwner);
        } else {
          result = await fixture.reload(acceptedConfig).catch((error: unknown) => error);
        }
        if (outcome === "stop refused") {
          expect(result).toMatchObject({ details: { phase: "drain", committed: false } });
          expectPendingCleanup();
          expect(oldOwner?.cleanupPending).toBe(true);
          expect(first.captures).toHaveLength(1);
          expect(sibling.watches).toHaveLength(1);
          expect(sibling.unwatch).not.toHaveBeenCalled();
          first.stop.mockImplementation(async ({ sessionId }) => ({ ok: true, sessionId }));
          result = await fixture.reload(acceptedConfig);
        }
        if (outcome === "commit" || outcome === "stop refused" || boundedStop) {
          expect(result).toMatchObject({ runtime: { pluginIds: ["first"] } });
        } else {
          expect(result).toMatchObject({
            details: { committed: outcome !== "rollback" },
            cause: failure,
          });
        }
        expect(first.unwatch).toHaveBeenCalledOnce();
        expect(first.unwatch.mock.invocationCallOrder[0]).toBeLessThan(
          fixture.firstStop.mock.invocationCallOrder[0]!,
        );
        expect(first.stop).toHaveBeenCalledTimes(outcome === "stop refused" ? 2 : 1);
        const current = providers.first.at(-1)!;
        const currentCapture = await current.waitForActiveCapture(1, signal);
        expectWatch(
          current,
          outcome === "rollback" ? config : acceptedConfig,
          outcome === "rollback" ? "original-room" : "replacement-room",
        );
        expect([sibling.watches.length, sibling.captures.length]).toEqual([1, 1]);
        expect(sibling.unwatch).not.toHaveBeenCalled();
        expect(sibling.stop).not.toHaveBeenCalled();
        expect(activeSessions.get(siblingCapture.session.sessionId)).toBe(siblingOwner);
        const store = new TranscriptsStore(path.join(stateDir, "transcripts"), {
          env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        });
        const readUtteranceTexts = async (capture: TranscriptStartRequest) =>
          (await store.readUtterancesForSession(capture.session)).map(
            (utterance) => utterance.text,
          );
        await oldCapture.onUtterance({ text: "stale capture", final: true });
        await currentCapture.onUtterance({ text: "current capture", final: true });
        await siblingCapture.onUtterance({ text: "retained sibling", final: true });
        expect(await readUtteranceTexts(oldCapture)).not.toContain("stale capture");
        expect(await readUtteranceTexts(currentCapture)).toEqual(["current capture"]);
        expect(await readUtteranceTexts(siblingCapture)).toEqual(["retained sibling"]);
        if (outcome === "commit") {
          await fixture.reload({
            ...acceptedConfig,
            plugins: { ...config.plugins, entries: { first: { enabled: false } } },
          });
          expect(current.unwatch).toHaveBeenCalledOnce();
          expect(current.stop).toHaveBeenCalledOnce();
          expect(activeSessions.has(currentCapture.session.sessionId)).toBe(false);
          expect(providers.first).toHaveLength(2);
          expect(current.watches).toHaveLength(1);
          expect(sibling.watches).toHaveLength(1);
          await fixture.reload(acceptedConfig);
          const enabled = providers.first[2]!;
          await enabled.waitForActiveCapture(1, signal);
          expect(enabled.watches[0]?.source.channelId).toBe("replacement-room");
          expect(sibling.watches).toHaveLength(1);
          expect(activeSessions.get(siblingCapture.session.sessionId)).toBe(siblingOwner);
        }
        await stopTranscripts(sidecars, sibling);
      } finally {
        stopRelease.resolve();
        startupReady?.resolve();
        vi.useRealTimers();
        await manualStop;
        await pendingReload;
        await sidecars.stop().catch(() => {});
      }
    });
  },
);

registerPluginServiceRecoveryTests(createRecoveryFixture);

it("starts the first configured capture and resumes it on re-enable", async ({ signal }) => {
  const stateDir = makeTrackedTempDir("gateway-transcript-first-start-", tempDirs);
  await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
    const {
      fixture,
      sidecars,
      sibling: provider,
    } = await createTranscriptRecoveryFixture(
      { createRecoveryFixture, log: mocks.log, cleanups },
      stateDir,
      { plugins: { allow: ["first", "sibling"] } },
      { onlySibling: true },
    );
    try {
      expect(provider.watches).toHaveLength(0);
      const config: OpenClawConfig = {
        ...fixture.getConfig(),
        transcripts: {
          autoStart: [{ ...transcriptSource("sibling-capture", "room"), title: "Weekly sync" }],
        },
      };
      await fixture.reload(config, [], ["transcripts.autoStart"]);
      const original = await provider.waitForActiveCapture(1, signal);
      expect(provider.watches).toHaveLength(1);
      expect(provider.watches[0]?.cfg).toEqual(config);
      const store = new TranscriptsStore(path.join(stateDir, "transcripts"), {
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      });
      const disabled = { ...config, transcripts: { ...config.transcripts, enabled: false } };
      const owner = activeSessions.get(original.session.sessionId);
      assert(owner);
      using persist = vi.spyOn(TranscriptsStore.prototype, "writeSession");
      const appended = vi.fn();
      const release = createDeferredCore();
      const hold = owner.appends.run(() => release.promise);
      const speech = Promise.resolve(
        original.onUtterance({ text: "Before disable", final: true }),
      ).then(appended);
      const disabling = fixture.reload(disabled, [], ["transcripts.enabled"]);
      const reload = observeSettlement(disabling);
      try {
        await vi.waitFor(() => expect(owner.phase).toBe("terminal"));
        expect(reload.state.settled).toBe(false);
      } finally {
        release.resolve();
        await Promise.all([hold, speech, disabling]);
      }
      expect(persist.mock.calls[0]?.[0]).toMatchObject({
        sessionId: original.session.sessionId,
        stoppedAt: expect.any(String),
      });
      expect(appended).toHaveBeenCalledBefore(persist);
      expect(provider.unwatch).toHaveBeenCalledOnce();
      expect(provider.stop).toHaveBeenCalledOnce();
      expect(provider.watches).toHaveLength(1);
      expect(provider.captures).toHaveLength(1);
      await original.onUtterance({ text: "While disabled", final: true });
      expect((await store.readSummary(original.session)).summary?.transcript).toEqual([
        "Before disable",
      ]);

      await fixture.reload(config, [], ["transcripts.enabled"]);
      const resumed = await provider.waitForActiveCapture(2, signal);
      expect(provider.watches).toHaveLength(2);
      expect(resumed.session).toMatchObject({
        sessionId: original.session.sessionId,
        startedAt: original.session.startedAt,
        title: "Weekly sync",
      });
      await original.onUtterance({ text: "Retired callback", final: true });
      assert(original.onStatus);
      await original.onStatus({ active: false, sessionId: original.session.sessionId });
      await resumed.onUtterance({ text: "After re-enable", final: true });
      const lines = await store.readUtterancesForSession(resumed.session);
      expect(lines.map((line) => line.text)).toEqual(["Before disable", "After re-enable"]);
      expectSiblingRetained(fixture);
    } finally {
      await sidecars.stop();
    }
    expect(provider.unwatch).toHaveBeenCalledTimes(2);
    expect(provider.stop).toHaveBeenCalledTimes(2);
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
        await createTranscriptRecoveryFixture(
          { createRecoveryFixture, log: mocks.log, cleanups },
          stateDir,
          config,
          {
            beforePublish: async () => {
              events.push("publish");
              if (change === "rollback") {
                throw new Error("fixture publication rejected");
              }
            },
          },
        );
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

it.each(["prepare", "drain", "discovery"] as const)(
  "recovers decision admission after early %s failure",
  (boundary) => verifyDecisionEarlyReloadRecovery(createRecoveryFixture, boundary),
);
