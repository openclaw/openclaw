import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  prepareSessionStoreCandidatesInWorker,
  sessionStoreLane,
  withSessionHistoryWorkerReadCandidates,
} from "../config/sessions/session-transcript-worker-resources.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptWorkerReply,
} from "../config/sessions/session-transcript-worker.types.js";
import { createOwnedWorkerTaskPool } from "../infra/worker-task-pool.js";
import type { PluginHookHandlerMap } from "../plugins/hook-types.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import * as gatewayWorkAdmission from "../process/gateway-work-admission.js";
import { tryBeginGatewaySuspendAdmission } from "../process/gateway-work-admission.js";
import { createDeferredWorkTracker } from "../shared/async-work-scope.test-support.js";
import { GatewayConnectionWork } from "./server-connection-work.js";
import {
  installGatewayHookModuleLoad,
  installGatewaySubagentModuleLoad,
  type GatewayStartupModuleMocks,
} from "./server-startup-module-mocks.test-support.js";
import type { startGatewayPostAttachRuntime } from "./server-startup-post-attach.js";
import type { GatewayPostReadySidecarHandle } from "./server-startup-sidecar-scheduler.js";
import { createStartupGate } from "./server-startup-state.test-support.js";

type PostAttachParams = Parameters<typeof startGatewayPostAttachRuntime>[0];

export function registerGatewayStartupAdmissionTests(params: {
  start: (
    params: PostAttachParams,
    runtimeDeps?: GatewayStartupModuleMocks,
  ) => ReturnType<typeof startGatewayPostAttachRuntime>;
  createParams: (overrides?: Partial<PostAttachParams>) => PostAttachParams;
  createRuntimeDeps: (overrides?: Partial<GatewayStartupModuleMocks>) => GatewayStartupModuleMocks;
  startupModuleRestorers: Array<() => void>;
  stopSidecar: (sidecar: GatewayPostReadySidecarHandle) => Promise<void>;
}): void {
  it("opens channel and external input after discovery installs session admission waits", async () => {
    const discovery = createStartupGate();
    const resume = createStartupGate();
    const unlocked = createDeferred();
    const tracked: Promise<unknown>[] = [];
    const lifetime = new AbortController();
    const owner = await import("./session-restart-resume.js");
    const resumeSpy = vi
      .spyOn(owner, "resumeMarkedSessions")
      .mockImplementation(async ({ onPrepared }) => {
        await discovery.run();
        await onPrepared?.();
        await resume.run();
      });
    const unlockStartupMethods = vi.fn(() => unlocked.resolve());
    const onChannelsStarted = vi.fn();
    try {
      const runtime = await params.start(
        params.createParams({
          sidecarStartup: "defer",
          trackStartupWork: (run) => {
            const work = run(lifetime.signal);
            tracked.push(work);
            return work;
          },
          isClosing: () => lifetime.signal.aborted,
          unlockStartupMethods,
          onChannelsStarted,
        }),
        params.createRuntimeDeps(),
      );
      await runtime.startupSettled;
      await discovery.entered;
      expect(unlockStartupMethods).not.toHaveBeenCalled();
      expect(onChannelsStarted).not.toHaveBeenCalled();
      discovery.release();
      await resume.entered;
      await unlocked.promise;
      expect(unlockStartupMethods).toHaveBeenCalledOnce();
      expect(onChannelsStarted).toHaveBeenCalledOnce();
    } finally {
      lifetime.abort();
      discovery.release();
      resume.release();
      await Promise.allSettled(tracked);
      resumeSpy.mockRestore();
    }
  });

  it.each([
    ["session.history.synthetic-private-suffix", "transcript_read"],
    ["synthetic-private-operation\n/private/path", "execute"],
    ["session-target-prepare", "session-target-prepare"],
    ["session-target-inventory", "session-target-inventory"],
  ])("opens external input after failed restart discovery (%s)", async (operation, label) => {
    const pool = createOwnedWorkerTaskPool<
      SessionHistoryWorkerInput,
      SessionTranscriptWorkerReply<SessionHistoryWorkerInput["kind"]>
    >({
      workerUrl: new URL("file:///synthetic-private-root/private-worker.js"),
      maxPendingBytes: 8,
    });
    const originalPool = sessionStoreLane.pool;
    sessionStoreLane.pool = {
      ...pool,
      runDatabaseRead: (prepare, options) => pool.run(prepare, options),
      hasActiveDatabaseReads: () => false,
      canCloseNativeResources: () => false,
    };
    const tracked: Promise<unknown>[] = [];
    const lifetime = new AbortController();
    const owner = await import("./session-restart-resume.js");
    const resumeSpy = vi.spyOn(owner, "resumeMarkedSessions").mockImplementationOnce(async () => {
      if (operation === "session-target-prepare") {
        await prepareSessionStoreCandidatesInWorker({ storePath: "/synthetic-private/store" });
        return;
      }
      if (operation === "session-target-inventory") {
        await withSessionHistoryWorkerReadCandidates(
          [],
          (scope) =>
            scope.readTargetInventory({
              config: {},
              agentIds: [],
              env: { OPENCLAW_STATE_DIR: "/synthetic-private/state" },
              paths: new Map(),
              registeredDatabases: { status: "deferred" },
            }),
          sessionStoreLane,
        );
        return;
      }
      await pool
        .runTask(
          () => {
            throw new Error("Rejected private input must not be prepared");
          },
          {
            inputBytes: 9,
            diagnosticOperation: operation,
          },
        )
        .result.catch((error: unknown) => {
          expect(error).toMatchObject({ code: "overloaded", capacityAvailable: undefined });
          throw error;
        });
    });
    const unlockStartupMethods = vi.fn();
    const onChannelsStarted = vi.fn();
    const failedSpans: string[] = [];
    const startup = params.createParams({
      sidecarStartup: "defer",
      startupTrace: {
        mark: vi.fn(),
        detail: vi.fn(),
        measure: async (name, run) => {
          try {
            return await run();
          } catch (error) {
            failedSpans.push(name);
            throw error;
          }
        },
      },
      trackStartupWork: (run) => {
        const work = run(lifetime.signal);
        tracked.push(work);
        return work;
      },
      isClosing: () => lifetime.signal.aborted,
      unlockStartupMethods,
      onChannelsStarted,
    });
    try {
      const runtime = await params.start(startup, params.createRuntimeDeps());
      await runtime.startupSettled;
      await Promise.allSettled(tracked);
      expect(unlockStartupMethods).toHaveBeenCalledOnce();
      expect(onChannelsStarted).toHaveBeenCalledOnce();
      expect(failedSpans).toEqual(["post-attach.restart-discovery"]);
      expect(startup.log.warn).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            "^Restart resume discovery failed: WorkerTaskError: worker task capacity reached " +
              `\\[task=extension\\.${label} pool pending bytes: pendingBytes=0 maxPendingBytes=8 inputBytes=\\d+\\]$`,
          ),
        ),
      );
    } finally {
      lifetime.abort();
      await Promise.allSettled(tracked);
      resumeSpy.mockRestore();
      sessionStoreLane.pool = originalPool;
      await pool.close();
    }
  });

  it.each(["loading", "hydrating"] as const)(
    "keeps input closed while registry %s is pending and the Gateway closes",
    async (stage) => {
      const tracked: Promise<unknown>[] = [];
      const lifetime = new AbortController();
      const registryLoad = createStartupGate();
      const registryHydration = createStartupGate();
      const unlockStartupMethods = vi.fn();
      const activateSubagentRegistry = vi.fn(registryHydration.run);
      await installGatewaySubagentModuleLoad(
        registryLoad.run,
        activateSubagentRegistry,
        params.startupModuleRestorers,
      );
      const runtime = await params.start(
        {
          ...params.createParams(),
          sidecarStartup: "defer",
          trackStartupWork: (run) => {
            const work = run(lifetime.signal);
            tracked.push(work);
            return work;
          },
          isClosing: () => lifetime.signal.aborted,
          unlockStartupMethods,
        },
        params.createRuntimeDeps(),
      );

      try {
        await runtime.startupSettled;
        await registryLoad.entered;
        if (stage === "hydrating") {
          registryLoad.release();
          await registryHydration.entered;
        } else {
          expect(activateSubagentRegistry).not.toHaveBeenCalled();
        }
        expect(unlockStartupMethods).not.toHaveBeenCalled();
        lifetime.abort();
        registryLoad.release();
        registryHydration.release();
        await Promise.allSettled(tracked);

        expect(activateSubagentRegistry).toHaveBeenCalledTimes(Number(stage === "hydrating"));
        expect(unlockStartupMethods).not.toHaveBeenCalled();
      } finally {
        lifetime.abort();
        registryLoad.release();
        registryHydration.release();
        await Promise.allSettled(tracked);
      }
    },
  );

  it.each(["session-resume", "gateway_start"] as const)(
    "retires startup %s admission parked behind suspension when the Gateway closes",
    async (stage) => {
      const gatewayStart = vi.fn<PluginHookHandlerMap["gateway_start"]>(async () => {});
      const pluginRegistry = createEmptyPluginRegistry();
      pluginRegistry.typedHooks.push({
        pluginId: "startup-suspension-test",
        hookName: "gateway_start",
        handler: gatewayStart,
        source: "startup-suspension-test",
      });
      const hookLoad = createStartupGate();
      const connectionWork = new GatewayConnectionWork();
      const refreshStarted = createDeferred();
      const refresh = vi.fn(async () => {
        refreshStarted.resolve();
        return null;
      });
      const sidecarsReady = vi.fn();
      if (stage === "session-resume") {
        pluginRegistry.typedHooks.length = 0;
        hookLoad.release();
      }
      await installGatewayHookModuleLoad(hookLoad.run, params.startupModuleRestorers);
      const trackStartupWork = createDeferredWorkTracker(connectionWork);
      let suspension: ReturnType<typeof tryBeginGatewaySuspendAdmission> =
        stage === "session-resume" ? tryBeginGatewaySuspendAdmission(() => {}) : null;
      if (suspension) {
        expect(suspension.commit()).toBe(true);
      }
      const admissionParked = createDeferred();
      const runWithAdmission = gatewayWorkAdmission.runWithGatewayIndependentRootWorkAdmission;
      const admissionSpy = vi
        .spyOn(gatewayWorkAdmission, "runWithGatewayIndependentRootWorkAdmission")
        .mockImplementation((run, origin, signal) => {
          const work = runWithAdmission(run, origin, signal);
          if (
            origin ===
            (stage === "session-resume" ? "startup:session-resume" : "hooks:gateway-start")
          ) {
            admissionParked.resolve();
          }
          return work;
        });
      const runtime = await trackStartupWork(() =>
        params.start(
          params.createParams({
            pluginRegistry,
            sidecarStartup: "defer",
            isClosing: () => connectionWork.isClosing,
            trackStartupWork,
            onSidecarsReady: sidecarsReady,
          }),
          params.createRuntimeDeps({
            refreshLatestUpdateRestartSentinel: refresh,
          }),
        ),
      );
      try {
        await runtime.startupSettled;
        if (stage === "gateway_start") {
          await hookLoad.entered;
          await refreshStarted.promise;
          suspension = tryBeginGatewaySuspendAdmission(() => {});
          expect(suspension?.commit()).toBe(true);
        }
        hookLoad.release();
        await admissionParked.promise;
        connectionWork.beginClose();
        await connectionWork.drain();
        expect(sidecarsReady).toHaveBeenCalledOnce();
        expect(gatewayStart).not.toHaveBeenCalled();
        expect(refresh).toHaveBeenCalledTimes(stage === "session-resume" ? 0 : 1);
      } finally {
        admissionSpy.mockRestore();
        suspension?.release();
        hookLoad.release();
        await runtime.startupSettled;
        await connectionWork.drain();
      }
    },
  );
}
