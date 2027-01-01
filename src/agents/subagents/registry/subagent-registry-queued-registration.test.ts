import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../../test/helpers/promise.js";
import { resolveStateDir } from "../../../config/paths.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import * as agentEvents from "../../../infra/agent-events.js";
import {
  rotateAgentEventLifecycleGeneration,
  type AgentEventPayload,
} from "../../../infra/agent-events.js";
import * as agentRuns from "../../../infra/agent-run-registry.js";
import { SqliteWorkerError } from "../../../infra/sqlite-worker-contract.js";
import * as operationAdmission from "../../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe as probe } from "../../../infra/sqlite-worker-owner-probe.test-support.js";
import {
  getActiveGatewayRootWorkCount,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { chatRef } from "../../../sessions/chat-ref.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import * as databaseLifecycle from "../../../state/openclaw-state-db-cache.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agent-run-terminal-outcome.js";
import { runSpawnPipeline } from "../../spawn-pipeline.js";
import { bindLateExecCompletion } from "./subagent-late-exec-completion.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "./subagent-lifecycle-events.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { createPendingLifecycleScheduler } from "./subagent-registry-pending-lifecycle.js";
import {
  mutateSubagentRuns,
  restoreUncertainSubagentWrites,
} from "./subagent-registry-persistence.js";
import { subscribeSubagentRunChanges } from "./subagent-registry-publication.js";
import * as registryPublication from "./subagent-registry-publication.js";
import { registerQueuedRegistrationAdmissionCases } from "./subagent-registry-queued-admission.test-support.js";
import { registerQueuedCancelledLaunchCases } from "./subagent-registry-queued-cancelled-launch.test-support.js";
import { registerQueuedRegistrationClaimCases } from "./subagent-registry-queued-registration-claims.test-support.js";
import { withQueuedRegistrationFixture } from "./subagent-registry-queued-registration.test-support.js";
import { registerQueuedUnknownKillAuthorityTest } from "./subagent-registry-queued-uncertain-kill.test-support.js";
import type { SubagentLaunchManager } from "./subagent-registry-run-launch.js";
import type { SubagentCompletionRequest } from "./subagent-registry.types.js";

afterEach(() => {
  resetGatewayWorkAdmission();
  vi.restoreAllMocks();
});

const mocks = vi.hoisted(() => ({
  register: vi.fn<SubagentLaunchManager["registerSubagentRun"]>(),
}));
vi.mock("./subagent-registry.js", () => ({
  registerSubagentRun: mocks.register,
  completeCollectorLaunchCleanup: vi.fn(),
  settleFailedQueuedSubagentLaunch: vi.fn(),
  startQueuedSubagentRun: vi.fn(),
}));

it("awaits the queued intent acknowledgement through the spawn pipeline", async () => {
  await withQueuedRegistrationFixture(async (f) => {
    mocks.register.mockImplementation(f.manager.registerSubagentRun);
    const intent = f.holdNextWrite();
    const cleanup = vi.fn(async () => {});
    const release = vi.fn();
    let completed = false;
    const pipeline = f.track(
      runSpawnPipeline({
        adapter: {
          initialize: async () => ({}),
          dispatchTurn: async () => ({ runId: f.registration.runId }),
          cleanupOnFailure: cleanup,
        },
        buildRegistration: () => f.registration,
        progressSessionKey: "agent:main:main",
        admissionReservation: { release },
      }).then((value) => {
        completed = true;
        return value;
      }),
    );
    await intent.entered;
    expect(f.runs.has(f.registration.runId)).toBe(false);
    expect(f.stored()?.execution.status).toBe("queued");
    expect(completed).toBe(false);
    expect(release).not.toHaveBeenCalled();
    intent.release();
    expect(await pipeline).toMatchObject({ ok: true });
    expect(f.current().execution.status).toBe("queued");
    expect(f.writes).toBe(1);
    expect(cleanup).not.toHaveBeenCalled();
  });
});

it("fences an uncertain intent acknowledgement without speculative publication", async () => {
  await withQueuedRegistrationFixture(async (f) => {
    const intent = f.holdNextWrite();
    const registration = f.register();
    await intent.entered;
    intent.loseReceipt(new SqliteWorkerError("acknowledgement lost", "outcome-unknown"));
    await expect(registration).rejects.toMatchObject({ outcome: "unknown" });
    expect(f.runs.has(f.registration.runId)).toBe(false);
    expect(f.scope.canLaunch()).toBe(false);
    expect(f.scope.canCleanupSession()).toBe(false);
    expect(f.scope.canRetireReservation()).toBe(false);
    await expect(f.scope.settleFailedLaunch("retained failure")).rejects.toMatchObject({
      outcome: "unknown",
    });
    const writes = f.writes;
    await expect(
      mutateSubagentRuns([f.registration.runId], () => ({ value: true }), { runs: f.runs }),
    ).rejects.toMatchObject({ outcome: "unknown" });
    expect(f.writes).toBe(writes);
  });
});

it("leaves no speculative intent when registration is refused before native admission", async () => {
  await withQueuedRegistrationFixture(async (f) => {
    const gate = f.holdNextWrite("before");
    let current = true;
    const registration = f.register(() => {
      if (!current) {
        throw new Error("registration retired");
      }
    });
    await gate.entered;
    current = false;
    gate.release();
    await expect(registration).rejects.toThrow("registration retired");
    expect(f.runs.size).toBe(0);
    expect(f.stored()).toBeUndefined();
  });
});

it.each(["main", "research"] as const)(
  "terminalizes a committed intent using its recorded child usage with %s as the configured store owner",
  async (configuredStoreOwner) => {
    await withQueuedRegistrationFixture(async (f) => {
      const cfg = {
        session: { store: path.join(resolveStateDir(), "queued-registration-sessions.sqlite") },
        agents: {
          ownership: "explicit",
          entries: { main: {}, research: {} },
          defaults: { sessionStore: { agentId: configuredStoreOwner } },
        },
      } satisfies OpenClawConfig;
      f.options.getRuntimeConfig = () => cfg;
      f.registration.childSessionKey = "global";
      f.registration.childAgentId = "research";
      f.registration.sessionEntry = {
        sessionId: "research-collector-session",
        lifecycleRevision: "research-collector-lifecycle",
      };
      for (const [agentId, inputTokens, outputTokens] of [
        ["main", 11, 13],
        ["research", 101, 103],
      ] as const) {
        await replaceSessionEntry(
          {
            agentId,
            sessionKey: "global",
            storePath: cfg.session.store,
            defaultAgentId: configuredStoreOwner,
          },
          {
            sessionId: `${agentId}-collector-session`,
            lifecycleRevision: `${agentId}-collector-lifecycle`,
            updatedAt: 1,
            inputTokens,
            outputTokens,
          },
        );
      }
      await f.register();
      await f.scope.settleFailedLaunch("dispatch refused");
      expect(f.current()).toMatchObject({
        execution: { status: "terminal", outcome: { status: "error" } },
        collectorLaunchCleanupPending: true,
      });
      expect(f.stored()?.execution.status).toBe("terminal");
      expect(f.stored()?.collectorCompletion).toEqual({
        status: "failed",
        usage: { inputTokens: 101, outputTokens: 103 },
      });
      expect(f.scope.canLaunch()).toBe(false);
    });
  },
);

it.each([false, true])(
  "refuses delayed launch acceptance during a kill claim after start=%s",
  async (started) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      let emit: ((event: AgentEventPayload) => void) | undefined;
      vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
      vi.spyOn(agentEvents, "onAgentEvent").mockImplementation((handler) => {
        emit = handler;
        return () => {};
      });
      const listener = f.createListener();
      listener.ensure();
      try {
        if (started) {
          const published = createDeferred();
          const stop = subscribeSubagentRunChanges("persistence", () => {
            if (f.current().execution.status === "running") {
              published.resolve();
            }
          });
          emit?.({
            runId: f.registration.runId,
            seq: 1,
            stream: "lifecycle",
            ts: 10,
            data: { phase: "start", startedAt: 10 },
          });
          await published.promise;
          stop();
        }
        const captured = f.current();
        expect(captured.execution.status).toBe(started ? "running" : "queued");
        const gate = f.holdNextWrite();
        const killing = f.track(
          f.manager.claimSubagentRunKill({ runId: captured.runId, expected: captured }),
        );
        await gate.entered;
        const accepting = f.track(
          f.manager.startQueuedSubagentRun(captured.runId, "late-gateway-run"),
        );
        expect(captured.killIntent).toBeUndefined();
        gate.release();
        expect(await killing).toBeDefined();
        expect(await accepting).toBe(false);
        expect(f.runs.has("late-gateway-run")).toBe(false);
        expect(f.current().killIntent).toBeDefined();
      } finally {
        listener.reset();
      }
    });
  },
);

it("keeps the failure and its continuation through a failed first watchdog marker write", async ({
  signal,
}) => {
  await withQueuedRegistrationFixture(async (f) => {
    const session = { sessionId: "synthetic-session", lifecycleRevision: "synthetic-revision" };
    f.registration.sessionEntry = session;
    await f.register();
    await f.change((draft) => {
      draft.collect = false;
      draft.completionTarget = "parent";
      draft.execution = { status: "running", startedAt: 10 };
    });
    const { runId, childSessionKey } = f.registration;
    const child = chatRef({
      agentId: "main",
      sessionKey: childSessionKey,
      storePath: path.join(resolveStateDir(), "child.sqlite"),
    });
    await replaceSessionEntry(child, { ...session, updatedAt: 1 });
    vi.spyOn(agentRuns, "getAgentRunContext").mockReturnValue({ watchdogStopped: true });
    let emit: ((event: AgentEventPayload) => void) | undefined;
    vi.spyOn(agentEvents, "onAgentEvent").mockImplementation((handler) => {
      emit = handler;
      return () => {};
    });
    const completeInBackground = vi.fn();
    const pendingLifecycle = createPendingLifecycleScheduler({
      runs: f.runs,
      completeInBackground,
    });
    const errorScheduled = createDeferred();
    const scheduleError = pendingLifecycle.scheduleError;
    const scheduled = vi.spyOn(pendingLifecycle, "scheduleError").mockImplementation((params) => {
      scheduleError(params);
      errorScheduled.resolve();
    });
    const continuationPublished = createDeferred();
    const stopObserving = subscribeSubagentRunChanges("persistence", () => {
      if (f.current().lateExecCompletion) {
        continuationPublished.resolve();
      }
    });
    const listener = f.createListener({ pendingLifecycle });
    const marker = f.holdNextWrite("before");
    const retry = f.holdNextWrite("before");
    vi.useFakeTimers();
    listener.ensure();
    try {
      emit?.({
        runId,
        sessionKey: childSessionKey,
        seq: 1,
        stream: "lifecycle",
        ts: 15,
        data: { phase: "error", error: "run stalled", startedAt: 10, endedAt: 15 },
      });
      await marker.entered;
      marker.reject(new Error("First watchdog marker write unavailable"));
      await retry.entered;
      let finished = false;
      const capture = await bindLateExecCompletion({
        sourceRunId: runId,
        continuationRunId: "C1",
        child,
        assertCurrent() {
          if (finished) {
            throw new Error("Child already finished");
          }
        },
      });
      finished = true;
      retry.release();
      await withinTest(
        Promise.all([errorScheduled.promise, continuationPublished.promise]),
        signal,
      );
      expect(scheduled).toHaveBeenCalledOnce();
      expect(capture).toBeTypeOf("function");
      expect(f.stored()?.lateExecCompletion).toEqual({ runId: "C1" });
      expect(f.stored()?.watchdogStopped).toBe(true);
      expect(completeInBackground).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(AGENT_RUN_TERMINAL_RETRY_GRACE_MS - 1);
      expect(completeInBackground).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(completeInBackground).toHaveBeenCalledOnce();
      expect(completeInBackground.mock.calls[0]?.[0]).toMatchObject({
        runId,
        outcome: { status: "error", error: "run stalled" },
      });
    } finally {
      retry.release();
      stopObserving();
      listener.reset();
      pendingLifecycle.clearAll();
      vi.useRealTimers();
    }
  }, subagentRuns);
});

it.each(["pending", "already dispatched", "next attempt"] as const)(
  "keeps lifecycle error grace on its admitted attempt (%s)",
  async (timing) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      await f.change((draft) => {
        draft.execution = { ...draft.execution, status: "running", startedAt: 10 };
        draft.sessionStartedAt = 10;
      });
      vi.useFakeTimers();
      let emit: ((event: AgentEventPayload) => void) | undefined;
      const completeInBackground = vi.fn<(completion: SubagentCompletionRequest) => void>();
      const pendingLifecycle = createPendingLifecycleScheduler({
        runs: f.runs,
        completeInBackground,
      });
      const warn = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
      vi.spyOn(agentEvents, "onAgentEvent").mockImplementation((handler) => {
        emit = handler;
        return () => {};
      });
      const listener = f.createListener({ pendingLifecycle });
      const restarted = createDeferred();
      const stop = subscribeSubagentRunChanges("persistence", () => {
        if (f.current().execution.startedAt === 20) {
          restarted.resolve();
        }
      });
      const startAck = f.holdNextWrite();
      listener.ensure();
      try {
        if (timing !== "next attempt") {
          emit?.({
            runId: f.registration.runId,
            seq: 1,
            stream: "lifecycle",
            ts: 15,
            data: { phase: "error", error: "rate limit", startedAt: 10, endedAt: 15 },
          });
        }
        emit?.({
          runId: f.registration.runId,
          seq: 2,
          stream: "lifecycle",
          ts: 20,
          data: { phase: "start", startedAt: 20 },
        });
        await startAck.entered;
        expect(f.current().execution.startedAt).toBe(10);
        if (timing === "already dispatched") {
          await vi.advanceTimersByTimeAsync(AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
          expect(completeInBackground).toHaveBeenCalledOnce();
          expect(completeInBackground.mock.calls[0]![0].recoveryCurrent?.isHostCurrent()).toBe(
            true,
          );
        } else if (timing === "next attempt") {
          emit?.({
            runId: f.registration.runId,
            seq: 3,
            stream: "lifecycle",
            ts: 25,
            data: { phase: "error", error: "new attempt failed", endedAt: 25 },
          });
        }
        startAck.release();
        await restarted.promise;
        await mutateSubagentRuns([f.registration.runId], () => ({ value: undefined }), {
          runs: f.runs,
        });
        await vi.advanceTimersByTimeAsync(AGENT_RUN_TERMINAL_RETRY_GRACE_MS);
        expect(warn).not.toHaveBeenCalled();
        expect(f.current().execution).toMatchObject({ status: "running", startedAt: 20 });
        expect(f.scope.canLaunch()).toBe(false);
        expect(f.scope.canAcceptLaunch()).toBe(true);
        if (timing === "pending") {
          expect(completeInBackground).not.toHaveBeenCalled();
        } else {
          expect(completeInBackground).toHaveBeenCalledOnce();
          const completion = completeInBackground.mock.calls[0]![0];
          expect(completion.recoveryCurrent?.isHostCurrent()).toBe(timing === "next attempt");
          expect(await completion.recoveryCurrent?.prepare()).toBe(timing === "next attempt");
          expect(completion.expectedEntry?.execution.startedAt).toBe(
            timing === "next attempt" ? 20 : 10,
          );
        }
      } finally {
        startAck.release();
        stop();
        listener.reset();
        pendingLifecycle.clearAll();
        vi.useRealTimers();
      }
    });
  },
);

it.each(["transaction", "commit"] as const)(
  "rejects queued launch lifecycle retirement at native %s admission",
  async (stage) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      const original = f.current();
      let rotated = false;
      const admission = probe.admission(operationAdmission, (request, grant, admit) => {
        if (request.stage === stage && !rotated) {
          rotated = true;
          rotateAgentEventLifecycleGeneration();
        }
        admit(request, grant);
      });
      try {
        await expect(
          f.manager.startQueuedSubagentRun(original.runId, "accepted-run"),
        ).rejects.toMatchObject({ outcome: "not-committed" });
        expect(rotated).toBe(true);
        expect(f.current()).toEqual(original);
        expect(f.runs.has("accepted-run")).toBe(false);
        expect(f.stored()).toMatchObject({
          execution: { status: "queued" },
        });
      } finally {
        admission.mockRestore();
      }
    });
  },
);

it.each(["same-id", "different-id"] as const)(
  "settles only its original intent after %s ownership replacement",
  async (replacement) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      const original = f.current();
      const successor = {
        ...structuredClone(original),
        runId: replacement === "same-id" ? original.runId : "successor",
        generation: (original.generation ?? 0) + 1,
      };
      await mutateSubagentRuns(
        [successor.runId],
        () => ({ value: undefined, postimages: new Map([[successor.runId, successor]]) }),
        { runs: f.runs },
      );
      await f.scope.settleFailedLaunch("old launch failed");
      expect(f.runs.get(successor.runId)?.execution.status).toBe("queued");
      expect(f.scope.canCleanupSession()).toBe(false);
      if (replacement === "different-id") {
        expect(f.current()).toMatchObject({
          execution: { status: "terminal", suppressSessionEffects: true },
          collectorLaunchCleanupPending: true,
        });
      }
    });
  },
);

it.each(["before", "ack"] as const)(
  "withholds failed-launch terminal state until %s settlement and preserves known refusal retry",
  async (phase) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      const terminal = f.holdNextWrite(phase);
      const captured = f.current();
      const settling = f.track(f.scope.settleFailedLaunch("launch failed"));
      await terminal.entered;
      expect(f.current().execution.status).toBe("queued");
      expect(captured.execution.status).toBe("queued");
      if (phase === "before") {
        terminal.reject(new Error("terminal refused"));
        await expect(settling).rejects.toThrow("could not be persisted");
        await f.scope.settleFailedLaunch("retry callback");
      } else {
        terminal.release();
        await settling;
      }
      expect(f.current()).toMatchObject({
        execution: { status: "terminal", outcome: { status: "error", error: "launch failed" } },
        collectorLaunchCleanupPending: true,
      });
      expect(f.stored()?.execution.status).toBe("terminal");
    });
  },
);

it.each(["abort", "drain", "replacement", "database retirement"] as const)(
  "disposes claim-wait subscriptions on %s",
  async (retirement) => {
    await withQueuedRegistrationFixture(async (f) => {
      await f.register();
      const entry = f.current();
      const claim = await f.manager.claimSubagentRunKill({ runId: entry.runId, expected: entry });
      expect(claim).toBeDefined();
      const subscribed = createDeferred();
      const stops: Array<ReturnType<typeof vi.fn>> = [];
      const subscribe = registryPublication.subscribeSubagentRunChanges;
      const observer = vi
        .spyOn(registryPublication, "subscribeSubagentRunChanges")
        .mockImplementation((phase, listener) => {
          if (phase === "projection") {
            return subscribe(phase, listener);
          }
          const stop = vi.fn(subscribe(phase, listener));
          stops.push(stop);
          subscribed.resolve();
          return stop;
        });
      const work = new AsyncWorkScope();
      const settlement = f.track(work.track(() => f.scope.settleFailedLaunch("dispatch failed")));
      try {
        await subscribed.promise;
        if (retirement === "abort") {
          work.beginClose(new Error("work aborted"));
        } else if (retirement === "drain") {
          markGatewayRestartDraining();
        } else if (retirement === "replacement") {
          await f.change((row) => {
            row.generation = (row.generation ?? 0) + 1;
            row.killIntent = undefined;
          });
        } else {
          await databaseLifecycle.closeOpenClawStateDatabaseAsync();
        }
        if (retirement === "replacement") {
          await settlement;
        } else {
          await expect(settlement).rejects.toThrow();
        }
        expect(stops.length).toBeGreaterThan(0);
        for (const stop of stops) {
          expect(stop).toHaveBeenCalledOnce();
        }
        expect(f.scope.canCleanupSession()).toBe(false);
      } finally {
        work.beginClose();
        await work.drain();
        observer.mockRestore();
        resetGatewayWorkAdmission();
      }
    });
  },
);

async function withReadbackListener(
  startedAt: number | undefined,
  run: (ctx: {
    f: Parameters<Parameters<typeof withQueuedRegistrationFixture>[0]>[0];
    runId: string;
    emit: (data: Record<string, unknown>, ts: number, seq?: number) => void;
    complete: ReturnType<typeof vi.fn<(_: SubagentCompletionRequest) => Promise<void>>>;
  }) => Promise<void>,
) {
  await withQueuedRegistrationFixture(async (f) => {
    await f.register();
    await f.change((draft) => {
      draft.collect = false;
      draft.execution =
        startedAt === undefined ? { status: "running" } : { status: "running", startedAt };
    });
    const { runId, childSessionKey } = f.registration;
    let handler: ((event: AgentEventPayload) => void) | undefined;
    vi.spyOn(agentEvents, "onAgentEvent").mockImplementation((cb) => {
      handler = cb;
      return () => {};
    });
    const complete = vi.fn<(_: SubagentCompletionRequest) => Promise<void>>(async () => {});
    const listener = f.createListener({ completeSubagentRunWithRecovery: complete });
    listener.ensure();
    try {
      await run({
        f,
        runId,
        complete,
        emit: (data, ts, seq = 1) =>
          handler?.({ runId, sessionKey: childSessionKey, seq, stream: "lifecycle", ts, data }),
      });
    } finally {
      listener.reset();
      resetGatewayWorkAdmission();
    }
  });
}

it("keeps a queued start across an uncertain preceding start", async () => {
  await withReadbackListener(undefined, async ({ f, runId, emit, complete }) => {
    const firstStart = f.holdNextWrite("ack");
    try {
      emit({ phase: "start", startedAt: 10 }, 10, 1);
      await firstStart.entered;
      emit({ phase: "start", startedAt: 20 }, 20, 2);
      firstStart.loseReceipt(new SqliteWorkerError("start ack lost", "outcome-unknown"));
      await vi.waitFor(() =>
        expect(
          mutateSubagentRuns([runId], () => ({ value: undefined }), { runs: f.runs }),
        ).rejects.toMatchObject({ outcome: "unknown" }),
      );
      const terminalReply = { disposition: "visible", text: "Attempt B." } as const;
      emit({ phase: "end", startedAt: 20, endedAt: 30, terminalReply }, 30, 3);
      await restoreUncertainSubagentWrites(f.runs);
      await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
      expect(complete.mock.calls[0]?.[0]).toMatchObject({ runId, startedAt: 20, terminalReply });
      expect(f.stored()?.execution.startedAt).toBe(20);
    } finally {
      firstStart.release();
    }
  });
});

it.each(["provisional", "accepted"] as const)(
  "carries a fenced late success through a %s stop",
  async (stopKind) => {
    await withReadbackListener(10, async ({ f, runId, emit, complete }) => {
      const stopWrite = f.holdNextWrite("ack");
      try {
        const writeStop = f.change((draft) => {
          draft.execution = {
            status: "terminal",
            startedAt: 10,
            endedAt: 20,
            outcome: { status: "error", error: "stopped" },
          };
          draft.endedReason = SUBAGENT_ENDED_REASON_KILLED;
          draft.killReconciliation = {
            killedAt: 20,
            ...(stopKind === "accepted" ? { taskCancellationAccepted: true } : {}),
          };
        });
        await stopWrite.entered;
        stopWrite.loseReceipt(new SqliteWorkerError("stop ack lost", "outcome-unknown"));
        await expect(writeStop).rejects.toMatchObject({ outcome: "unknown" });
        const terminalReply = { disposition: "visible", text: "Late answer." } as const;
        emit({ phase: "end", startedAt: 10, endedAt: 25, terminalReply }, 25);
        await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBeGreaterThan(0));
        await restoreUncertainSubagentWrites(f.runs);
        await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
        if (stopKind === "provisional") {
          expect(complete).toHaveBeenCalledOnce();
          expect(complete.mock.calls[0]?.[0]).toMatchObject({
            runId,
            terminalReply,
            recoveredAfterReadback: true,
          });
        } else {
          expect(complete).not.toHaveBeenCalled();
        }
      } finally {
        stopWrite.release();
      }
    });
  },
);

it("releases an observer waiting on readback when restart drain starts", async () => {
  await withReadbackListener(10, async ({ f, emit, complete }) => {
    const fence = f.holdNextWrite("before");
    try {
      const uncertain = f.change((draft) => {
        draft.label = "fenced";
      });
      await fence.entered;
      fence.reject(new SqliteWorkerError("disk full", "outcome-unknown"));
      await expect(uncertain).rejects.toMatchObject({ outcome: "unknown" });
      emit({ phase: "end", startedAt: 10, endedAt: 20 }, 20);
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBeGreaterThan(0));
      markGatewayRestartDraining();
      await vi.waitFor(() => expect(getActiveGatewayRootWorkCount()).toBe(0));
      expect(complete).not.toHaveBeenCalled();
    } finally {
      fence.release();
    }
  });
});

registerQueuedRegistrationClaimCases();
registerQueuedCancelledLaunchCases();
registerQueuedUnknownKillAuthorityTest();
registerQueuedRegistrationAdmissionCases();
