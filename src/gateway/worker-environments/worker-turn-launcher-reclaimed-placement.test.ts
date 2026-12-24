import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createEmbeddedRunLaneController } from "../../agents/embedded-agent-runner/run/lane-controller.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import {
  isAgentRunRestartAbortReason,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { installSessionPlacementAdmissionProvider } from "../../agents/session-placement-admission.js";
import {
  type AgentEventPayload,
  getAgentEventLifecycleGeneration,
  onAgentEvent as subscribeAgentEvent,
  rotateAgentEventLifecycleGeneration,
} from "../../infra/agent-events.js";
import {
  clearAgentRunContext,
  getAgentRunContext,
  registerAgentRunContext,
  retainQueuedAgentRunContext,
  sweepStaleRunContexts,
} from "../../infra/agent-run-registry.js";
import { getDiagnosticSessionActivitySnapshot } from "../../logging/diagnostic-run-activity.js";
import { setCommandLaneConcurrency } from "../../process/command-queue.js";
import { waitForSessionRunEnd } from "../../sessions/session-controller.native-runtime.js";
import {
  buildPersistedUserTurnMessage,
  createUserTurnTranscriptRecorder,
} from "../../sessions/user-turn-transcript.js";
import { STALE_WORKER_BUILD_REASON } from "./admission.js";
import { DevicePlacementUnavailableError } from "./device-placement-eligibility.js";
import {
  appendNativeRunnerReply,
  createRemoteExecTunnel,
  installLauncherTest,
  createLauncher,
  environmentForTunnel,
  expectUncalled,
  executeTurn,
  localResult,
  runIdentity,
} from "./worker-turn-launcher-flow.test-support.js";
import {
  SESSION_ID,
  SESSION_KEY,
  attachedEnvironment,
  placements,
  root,
  seedActivePlacement,
  seedReclaimedPlacement,
  sessionTarget,
  turn,
  unusedEnvironments,
  type WorkerTurnLauncherOptions,
} from "./worker-turn-launcher.test-support.js";

function queuedWorkerRun(runId: string) {
  let lifecycleGeneration = getAgentEventLifecycleGeneration();
  const waiting = createDeferred();
  const onLaneWait = vi.fn<NonNullable<RunEmbeddedAgentParams["onLaneWait"]>>((wait) => {
    if (wait.waiting) {
      waiting.resolve();
    }
  });
  let params: RunEmbeddedAgentParams & { sessionFile: string } = {
    ...turn(runId),
    lifecycleGeneration,
    trigger: "user",
    onLaneWait,
  };
  const globalLane = `global:${runId}`;
  const controller = createEmbeddedRunLaneController({
    getLifecycleGeneration: () => lifecycleGeneration,
    getParams: () => params,
    globalLane,
    initialQueuedLifecycleGeneration: lifecycleGeneration,
    setLifecycleGeneration: (generation) => {
      lifecycleGeneration = generation;
    },
    setParams: (next) => {
      params = next;
    },
  });
  return {
    lifecycleGeneration,
    globalLane,
    onLaneWait,
    waiting: waiting.promise,
    get params() {
      return params;
    },
    enqueue: (run: () => Promise<{ meta: { durationMs: number } }>) =>
      controller.enqueueSession(() => controller.enqueueGlobal(run)),
  };
}

function expectPlacement(runId: string | null, state = "active") {
  expect(placements.get(SESSION_ID)).toMatchObject({
    state,
    turnClaim: runId === null ? null : { owner: "local", ownerEpoch: null, runId },
  });
}

describe("worker turn launcher reclaimed placement", () => {
  installLauncherTest();
  it.each([
    ["agent id", { agentId: "other", sessionKey: SESSION_KEY }],
    ["session key", { agentId: "main", sessionKey: "agent:main:other" }],
    ["blank session key", { agentId: "main", sessionKey: " " }],
  ])("rejects a conflicting supplied %s before redispatch", async (_label, identity) => {
    await seedReclaimedPlacement();
    const redispatchPlacement = vi.fn(async () => {
      throw new Error("redispatch should not run");
    });
    const provider = createLauncher({ redispatchPlacement });

    await expect(
      provider.executeTurn(
        { sessionId: SESSION_ID, ...identity, runId: `run-reclaimed-conflict-${_label}` },
        turn(`run-reclaimed-conflict-${_label}`),
        vi.fn(),
      ),
    ).rejects.toThrow(/Worker turn (agent id|session key) (?:is required|does not match)/u);
    expect(redispatchPlacement).not.toHaveBeenCalled();
    expectPlacement(null, "reclaimed");
  });

  it("redispatches a reclaimed placement from an older version as remote-exec", async () => {
    await seedReclaimedPlacement("worker-turn");
    const redispatchPlacement = vi.fn<
      NonNullable<WorkerTurnLauncherOptions["redispatchPlacement"]>
    >(async () => {
      throw new Error("no machine available");
    });
    const provider = createLauncher({ redispatchPlacement });
    const runId = "run-reclaimed-old";

    await expect(provider.executeTurn(runIdentity(runId), turn(runId), vi.fn())).rejects.toThrow(
      "no machine available",
    );
    expect(redispatchPlacement.mock.calls[0]?.[0]).toMatchObject({
      state: "reclaimed",
      executionMode: "remote-exec",
    });
    expectPlacement(null, "reclaimed");
  });

  it("saves the message before reporting that its device is offline", async () => {
    await seedReclaimedPlacement();
    const provider = createLauncher({
      redispatchPlacement: async () => {
        throw new DevicePlacementUnavailableError(
          "device-1",
          "device worker node is not connected",
          true,
        );
      },
    });
    const runId = "run-reclaimed-offline";
    const recorder = createUserTurnTranscriptRecorder({
      message: buildPersistedUserTurnMessage({ text: "Add a second note" }),
      target: { ...sessionTarget, sessionEntry: { sessionId: SESSION_ID, updatedAt: 1 } },
    });

    await expect(
      provider.executeTurn(
        runIdentity(runId),
        { ...turn(runId), userTurnTranscriptRecorder: recorder },
        vi.fn(),
      ),
    ).rejects.toMatchObject({ code: "runner-offline", providerDispatchStarted: false });
    expect(recorder.hasPersisted()).toBe(true);
  });

  it("redispatches a reclaimed placement before running the remote-exec turn", async () => {
    const reclaimed = await seedReclaimedPlacement();
    const runId = "run-reclaimed-worker";
    const contextTtlMs = 1;
    const registeredAt = Date.now();
    const admissionAt = registeredAt + contextTtlMs + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(registeredAt);
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    registerAgentRunContext(runId, {
      lifecycleGeneration,
      registeredAt,
      sessionKey: SESSION_KEY,
    });
    const releaseQueuedContext = retainQueuedAgentRunContext(runId, lifecycleGeneration);
    const redispatchEntered = createDeferred();
    const resumeRedispatch = createDeferred();
    const workerStarted = createDeferred();
    const resumeWorker = createDeferred();
    let redispatchCalls = 0;
    const redispatchPlacement: NonNullable<
      WorkerTurnLauncherOptions["redispatchPlacement"]
    > = async (placement) => {
      redispatchCalls += 1;
      expect(placement).toEqual(reclaimed);
      expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
      redispatchEntered.resolve();
      await resumeRedispatch.promise;
      await seedActivePlacement();
      const active = placements.get(SESSION_ID);
      if (active?.state !== "active") {
        throw new Error("expected active redispatched placement");
      }
      return active;
    };
    const input = turn(runId);
    const runLocal = vi.fn(async () => {
      await input.preparedRunAdmission.admit("embedded");
      workerStarted.resolve();
      await resumeWorker.promise;
      expectPlacement(runId);
      return await appendNativeRunnerReply("Redispatched worker reply", 51);
    });
    const environments = environmentForTunnel({
      startTunnel: vi.fn(async () => createRemoteExecTunnel()),
    });
    const provider = createLauncher({ environments, redispatchPlacement });
    const onAdmitted = vi.fn(() => {
      expectPlacement(runId);
      releaseQueuedContext?.("admitted");
    });
    const events: AgentEventPayload[] = [];
    const unsubscribe = subscribeAgentEvent((event) => events.push(event));
    const pending = provider.executeTurn(runIdentity(runId), input, runLocal, onAdmitted);
    let result: Awaited<typeof pending>;
    try {
      await redispatchEntered.promise;
      clock.mockReturnValue(admissionAt);
      expect(sweepStaleRunContexts(contextTtlMs)).toBe(0);
      expect(getAgentRunContext(runId)).toMatchObject({ lifecycleGeneration, registeredAt });
      expect(onAdmitted).not.toHaveBeenCalled();

      resumeRedispatch.resolve();
      await Promise.race([workerStarted.promise, pending]);
      expect(onAdmitted).toHaveBeenCalledOnce();
      expect(getAgentRunContext(runId)?.lastActiveAt).toBe(admissionAt);

      clock.mockReturnValue(admissionAt + contextTtlMs + 1);
      expect(sweepStaleRunContexts(contextTtlMs)).toBe(0);
      expect(getAgentRunContext(runId)).toBeDefined();
      expectPlacement(runId);

      clock.mockReturnValue(admissionAt);
      resumeWorker.resolve();
      result = await pending;
    } finally {
      resumeRedispatch.resolve();
      resumeWorker.resolve();
      await pending.catch(() => {});
      unsubscribe();
      releaseQueuedContext?.("abandoned");
      input.preparedRunAdmission.close();
      clearAgentRunContext(runId);
      clock.mockRestore();
    }

    expect(events).toContainEqual(
      expect.objectContaining({
        runId,
        stream: "run_status",
        sessionKey: SESSION_KEY,
        agentId: "main",
        data: { phase: "provisioning_environment" },
      }),
    );
    expect(result.payloads).toEqual([{ text: "Redispatched worker reply" }]);
    expect(redispatchCalls).toBe(1);
    expect(runLocal).toHaveBeenCalledOnce();
    await waitForSessionRunEnd(SESSION_ID, null);
    expectPlacement(null);
  });

  it("rejects a rotated foreground run before an actual remote worker starts", async () => {
    await seedActivePlacement();
    const runId = "run-rotated-worker";
    const queued = queuedWorkerRun(runId);
    const { globalLane, waiting } = queued;
    const environments = unusedEnvironments();
    environments.get = vi.fn(() => attachedEnvironment());
    const provider = createLauncher({ environments });
    const uninstall = installSessionPlacementAdmissionProvider(provider);
    const local = vi.fn(localResult);
    setCommandLaneConcurrency(globalLane, 0);
    const pending = queued.enqueue(local);
    const outcome = expect(pending).rejects.toMatchObject({
      name: "AbortError",
      code: "OPENCLAW_RESTART_ABORT",
    });
    try {
      await waiting;
      rotateAgentEventLifecycleGeneration();
      setCommandLaneConcurrency(globalLane, 1);
      await outcome;
      expect(environments.startTunnel).not.toHaveBeenCalled();
      expect(local).not.toHaveBeenCalled();
      expectPlacement(null);
    } finally {
      setCommandLaneConcurrency(globalLane, 1);
      await Promise.allSettled([pending]);
      uninstall();
    }
  });

  it.each(["placement admission", "worker preparation"] as const)(
    "rejects an actual worker turn when its lifecycle rotates during %s",
    async (phase) => {
      await seedActivePlacement();
      const runId = "run-worker-rotated-during-admission";
      const registeredAt = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(registeredAt);
      const queued = queuedWorkerRun(runId);
      const { lifecycleGeneration, onLaneWait } = queued;
      registerAgentRunContext(runId, {
        lifecycleGeneration,
        registeredAt,
        sessionKey: SESSION_KEY,
      });

      const workspaceResolutionStarted = createDeferred();
      const resumeWorkspaceResolution = createDeferred();
      const environments = unusedEnvironments();
      const claimTurn = placements.claimTurn.bind(placements);
      if (phase === "placement admission") {
        vi.spyOn(placements, "claimTurn").mockImplementation(async (...args) => {
          workspaceResolutionStarted.resolve();
          await resumeWorkspaceResolution.promise;
          return await claimTurn(...args);
        });
      }
      const provider = createLauncher({
        environments,
        resolveWorkspace: async () => {
          workspaceResolutionStarted.resolve();
          await resumeWorkspaceResolution.promise;
          return { kind: "local", path: root };
        },
      });
      const uninstallPlacement = installSessionPlacementAdmissionProvider(provider);
      const runLocal = vi.fn(localResult);
      const pending = queued.enqueue(runLocal);

      try {
        await workspaceResolutionStarted.promise;
        expect(placements.get(SESSION_ID)?.turnClaim?.runId).toBe(
          phase === "worker preparation" ? runId : undefined,
        );
        expect(onLaneWait.mock.calls).toEqual([]);
        clock.mockReturnValue(registeredAt + 30 * 60 * 1000 + 1);
        const replacementGeneration = rotateAgentEventLifecycleGeneration();
        expect(sweepStaleRunContexts()).toBe(1);
        registerAgentRunContext(runId, {
          lifecycleGeneration: replacementGeneration,
          registeredAt: Date.now(),
          sessionId: "replacement-session",
          sessionKey: "agent:main:replacement",
        });
        const replacementContext = getAgentRunContext(runId);

        if (phase === "placement admission") {
          resumeWorkspaceResolution.resolve();
        }
        const rejection = await pending.catch((error: unknown) => error);
        expect(isAgentRunRestartAbortReason(rejection)).toBe(true);
        expect(resolveAgentRunErrorLifecycleFields(rejection, queued.params.abortSignal)).toEqual({
          aborted: true,
          stopReason: "restart",
        });
        expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
        resumeWorkspaceResolution.resolve();
        expect(
          getDiagnosticSessionActivitySnapshot({ sessionId: SESSION_ID }).activeWorkKind,
        ).toBeUndefined();
        expect(getAgentRunContext(runId)).toMatchObject({
          lifecycleGeneration: replacementGeneration,
          sessionId: "replacement-session",
          sessionKey: "agent:main:replacement",
        });
        expect(getAgentRunContext(runId)).toBe(replacementContext);
        expect(onLaneWait).not.toHaveBeenCalledWith(expect.objectContaining({ waiting: false }));
        expectPlacement(null);
        expectUncalled(
          environments.ensureRetainedRunning,
          environments.acquireTurnCredential,
          environments.startTunnel,
          runLocal,
        );
      } finally {
        resumeWorkspaceResolution.resolve();
        uninstallPlacement();
        await pending.catch(() => {});
        clearAgentRunContext(runId);
        clock.mockRestore();
      }
    },
  );

  it.each(["requested", "failed"] as const)(
    "rejects %s placement without local fallback",
    async (state) => {
      await placements.startDispatch(runIdentity(`run-${state}`));
      if (state === "failed") {
        await placements.fail({
          sessionId: SESSION_ID,
          recoveryError: "stale terminal worker failure",
        });
        await placements.fail({ sessionId: SESSION_ID, recoveryError: STALE_WORKER_BUILD_REASON });
      }
      const provider = createLauncher();
      const runLocal = vi.fn(localResult);

      const run = executeTurn(provider, `run-${state}`, runLocal);
      await expect(run).rejects.toMatchObject({
        message:
          state === "failed"
            ? `Worker turn rejected in placement failed: ${STALE_WORKER_BUILD_REASON}`
            : expect.stringContaining("Worker setup has no live dispatch owner."),
      });
      expect(runLocal).not.toHaveBeenCalled();
      expect(placements.get(SESSION_ID)?.turnClaim).toBeNull();
    },
  );
});
