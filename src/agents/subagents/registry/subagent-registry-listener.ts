import {
  type AgentEventPayload,
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
  onAgentEvent,
} from "../../../infra/agent-events.js";
import {
  buildProjectedAgentRunIndex,
  getAgentRunContext,
  resolveProjectedAgentRunProgressState,
  type ProjectedAgentRunIndex,
} from "../../../infra/agent-run-registry.js";
import {
  isGatewayRestartDraining,
  runWithGatewayDetachedWorkContinuation,
  runWithGatewayIndependentRootWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { emitSessionLifecycleEvent } from "../../../sessions/session-lifecycle-events.js";
import { sessionChanges } from "../../../sessions/session-row-changes.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { buildAgentRunTerminalOutcomeFromLifecycleEvent } from "../../agent-run-terminal-outcome.js";
import { normalizeAgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.js";
import { resolveSubagentChildAuthority } from "./subagent-child-owner-match.js";
import { watchdogWorkFor } from "./subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import {
  persistWatchdogDecision,
  prepareSubagentTerminalObservation,
} from "./subagent-registry-completion-runtime.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import {
  getSubagentRunsForChildSession,
  getSubagentRunsForRequesterSession,
} from "./subagent-registry-memory.js";
import { createPendingLifecycleScheduler } from "./subagent-registry-pending-lifecycle.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  mutateSubagentRuns,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import {
  hasRestartResumeCustody,
  settleUnreachableYieldedSubagentRun,
} from "./subagent-registry-sweep-settle.js";
import type { SubagentCompletionRequest, SubagentRunRecord } from "./subagent-registry.types.js";
import { getSubagentRunRuntimeKey, isSameSubagentRunOwner } from "./subagent-run-generation.js";
import { isYieldedSubagentRun } from "./subagent-run-liveness.js";
import { shouldSuppressSubagentSessionEffects } from "./subagent-session-effects-policy.js";

export function createSubagentRegistryListener(config: {
  runs: Map<string, SubagentRunRecord>;
  pendingLifecycle: ReturnType<typeof createPendingLifecycleScheduler>;
  newerGenerationOwnsSession: (entry: SubagentRunRecord) => boolean;
  resumeRequesterSettleWake: (runId: string, entry: SubagentRunRecord) => void;
  adoptPausedSubagentRunIntoSuccessor: (entry: SubagentRunRecord) => Promise<boolean>;
  completeSubagentRunWithRecovery: (
    params: SubagentCompletionRequest,
    source: string,
  ) => Promise<void>;
  detachRequester: (entry: SubagentRunRecord) => Promise<void>;
}) {
  const { runs, pendingLifecycle, completeSubagentRunWithRecovery } = config;
  let listenerStop: (() => void) | null = null;

  function ensureListener() {
    if (listenerStop) {
      return;
    }
    const isRunning = (child: SubagentRunRecord, index: ProjectedAgentRunIndex) =>
      resolveProjectedAgentRunProgressState({
        sessionKeys: [child.childSessionKey],
        agentId: child.childAgentId,
        index,
      }) === "running";
    const collectors = [...runs.values()].filter((child) => child.collect);
    const runningCollectors = new WeakSet<object>();
    if (collectors.length > 0) {
      const index = buildProjectedAgentRunIndex();
      for (const child of collectors) {
        if (isRunning(child, index)) {
          runningCollectors.add(getSubagentRunRuntimeKey(child));
        }
      }
    }
    const stopSession = sessionChanges.subscribe((evt) => {
      if ("all" in evt || evt.scope !== "runtime" || isGatewayRestartDraining()) {
        return;
      }
      const parents = new Map<string, { sessionKey: string; agentId: string }>();
      let index: ProjectedAgentRunIndex | undefined;
      for (const child of getSubagentRunsForChildSession(evt.sessionKey, evt.agentId)) {
        if (
          child.collect &&
          child.swarmRequesterSessionKey &&
          child.requesterAgentId &&
          child.groupId
        ) {
          const running = isRunning(child, (index ??= buildProjectedAgentRunIndex()));
          const runtimeKey = getSubagentRunRuntimeKey(child);
          if (running === runningCollectors.has(runtimeKey)) {
            continue;
          }
          if (running) {
            runningCollectors.add(runtimeKey);
          } else {
            runningCollectors.delete(runtimeKey);
          }
          const target = {
            sessionKey: child.swarmRequesterSessionKey,
            agentId: child.requesterAgentId,
          };
          parents.set(JSON.stringify([target.sessionKey, target.agentId]), target);
        }
      }
      for (const target of parents.values()) {
        emitSessionLifecycleEvent({ ...target, reason: "subagent-status", scope: "runtime" });
      }
      void runWithGatewayIndependentRootWorkContinuation(async () => {
        for (const child of getSubagentRunsForRequesterSession(evt.sessionKey)) {
          if (child.waitForMessage && isYieldedSubagentRun(child)) {
            await settleUnreachableYieldedSubagentRun({
              runId: child.runId,
              entry: child,
              complete: completeSubagentRunWithRecovery,
              detachRequester: config.detachRequester,
            });
          }
        }
      }, "subagents:requester-settlement").catch((err: unknown) => {
        subagentRegistryLog.warn("requester settlement handler failed", { err });
      });
    });
    const uncertainStarts = new WeakMap<object, { previous?: number; startedAt: number }>();
    const stopAgent = onAgentEvent((evt) => {
      if (evt.stream !== "lifecycle") {
        return;
      }
      const entry = runs.get(evt.runId);
      if (entry) {
        void handleLifecycleEvent(evt, entry).catch((err: unknown) => {
          subagentRegistryLog.warn("lifecycle event handler failed", { err, runId: evt.runId });
        });
      }
    });

    async function handleLifecycleEvent(
      evt: AgentEventPayload,
      original: SubagentRunRecord,
      readbackGuard?: SubagentCompletionRequest["readbackGuard"],
    ) {
      const run = evt.data.phase === "error" ? getAgentRunContext(evt.runId) : undefined;
      const watchdogStopped = run?.watchdogStopped === true;
      // Capture before admission so emitter teardown cannot erase the event owner.
      // A closing database rejects this handler through the same warning as a failed write.
      const lifecycleGeneration = evt.lifecycleGeneration ?? getAgentEventLifecycleGeneration();
      const context = captureOpenClawStateWorkerContext();
      return runWithGatewayDetachedWorkContinuation(async () => {
        let entry = original;
        const runId = entry.runId;
        const owner = getSubagentRunRuntimeKey(entry);
        let pausePublished = false;
        const isCurrent = () => {
          const current = runs.get(runId);
          return (
            isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) &&
            current !== undefined &&
            isSameSubagentRunOwner(current, entry) &&
            (pausePublished || readbackGuard?.(current) !== false)
          );
        };
        if (!isCurrent()) {
          return;
        }
        assertSubagentRegistryWriteSourceCurrent(context);
        const phase = evt.data?.phase;
        const startedAt = typeof evt.data?.startedAt === "number" ? evt.data.startedAt : undefined;
        const assertCurrent = () => {
          assertSubagentRegistryWriteSourceCurrent(context);
          if (!isCurrent()) {
            throw new Error("Subagent lifecycle event lost its original run");
          }
        };
        if (phase === "start") {
          if (startedAt) {
            const pendingStart = uncertainStarts.get(owner);
            if (pendingStart) {
              pendingStart.startedAt = startedAt;
            }
            let attempt: { previous?: number; startedAt: number } | undefined;
            await mutateSubagentRuns(
              [runId],
              (rows) => {
                const current = rows.get(runId)!;
                if (
                  current.execution.status === "terminal" ||
                  current.killIntent ||
                  current.killReconciliation ||
                  (shouldSuppressSubagentSessionEffects(current) &&
                    resolveSubagentChildAuthority(current).status !== "legacy-unverified") ||
                  (current.execution.status === "running" &&
                    current.execution.startedAt === startedAt &&
                    typeof current.sessionStartedAt === "number")
                ) {
                  return { value: undefined };
                }
                attempt = { previous: current.execution.startedAt, startedAt };
                return {
                  value: undefined,
                  postimages: new Map([
                    [
                      runId,
                      {
                        ...current,
                        sessionStartedAt: current.sessionStartedAt ?? startedAt,
                        execution: { ...current.execution, status: "running" as const, startedAt },
                      },
                    ],
                  ]),
                };
              },
              {
                runs,
                context,
                assertCurrent,
                onUncertain: () => {
                  if (attempt) {
                    uncertainStarts.set(owner, attempt);
                  }
                },
                onPublished: () => uncertainStarts.delete(owner),
              },
            );
          }
          assertCurrent();
          pendingLifecycle.clearPriorAttempt(runId);
          return;
        }
        if (phase !== "end" && phase !== "error") {
          return;
        }
        if (evt.data?.stopReason === "restart" && (await hasRestartResumeCustody(entry))) {
          return;
        }
        const observe = () =>
          mutateSubagentRuns(
            [runId],
            (rows) => {
              const current = rows.get(runId)!;
              if (
                watchdogStopped &&
                current.completionTarget === "parent" &&
                current.childSessionKey === evt.sessionKey &&
                current.watchdogStopped !== true &&
                (startedAt === undefined || current.execution.startedAt === startedAt)
              ) {
                const next = { ...current, watchdogStopped: true as const };
                return { value: next, postimages: new Map([[runId, next]]) };
              }
              return { value: current };
            },
            { runs, context, assertCurrent },
          );
        let observed: SubagentRunRecord | undefined;
        if (watchdogStopped) {
          const work = watchdogWorkFor(entry);
          const marker = persistWatchdogDecision({
            runId,
            runs,
            context,
            isCurrent,
            write: observe,
          });
          work.marker = marker;
          try {
            observed = await marker;
          } finally {
            if (work.marker === marker) {
              work.marker = undefined;
            }
          }
        } else {
          try {
            observed = await observe();
          } catch (error) {
            if (!(error instanceof SubagentRegistryWriteError && error.readback)) {
              throw error;
            }
            void error.readback
              .then(() => {
                assertCurrent();
                return handleLifecycleEvent(
                  evt,
                  original,
                  (current) =>
                    current.execution.status === "running" &&
                    !current.killIntent &&
                    !current.killReconciliation &&
                    !config.newerGenerationOwnsSession(current),
                );
              })
              .catch((err: unknown) => {
                subagentRegistryLog.warn("lifecycle event recovery failed", { err, runId });
              });
            return;
          }
        }
        if (!observed) {
          return;
        }
        const attempt = uncertainStarts.get(owner);
        const observedStart =
          attempt &&
          attempt.previous !== undefined &&
          attempt.previous === observed.execution.startedAt
            ? attempt.startedAt
            : observed.execution.startedAt;
        if (startedAt !== undefined && observedStart !== undefined && observedStart !== startedAt) {
          return;
        }
        entry = observed;
        const endedAt = typeof evt.data?.endedAt === "number" ? evt.data.endedAt : Date.now();
        const terminalReply = normalizeAgentRunTerminalReplySnapshot(evt.data?.terminalReply);
        const terminalOutcome = buildAgentRunTerminalOutcomeFromLifecycleEvent({
          phase,
          data: evt.data,
          startedAt,
          endedAt,
        });
        const completion = await prepareSubagentTerminalObservation({
          entry,
          terminal: terminalOutcome,
          yielded:
            evt.data?.yielded === true &&
            (!entry.collect ||
              (terminalOutcome.status !== "timeout" && terminalOutcome.reason !== "blocked")),
          terminalReply,
          runs,
          context,
          assertCurrent,
          onPausePublished: () => {
            pausePublished = true;
          },
          clearPending: () => pendingLifecycle.clear(runId),
          adoptPaused: config.adoptPausedSubagentRunIntoSuccessor,
          resumePaused: (paused) => config.resumeRequesterSettleWake(paused.runId, paused),
        });
        if (!completion) {
          return;
        }
        assertCurrent();
        const pendingTerminal = {
          runId,
          expectedEntry: completion.expectedEntry,
          readbackGuard,
          endedAt,
          startedAt,
          terminalReply,
        };
        if (
          completion.reason === SUBAGENT_ENDED_REASON_KILLED &&
          evt.data?.aborted === true &&
          evt.data.stopReason === undefined &&
          evt.data.status === undefined &&
          evt.data.timeoutPhase === undefined
        ) {
          pendingLifecycle.scheduleCancellation(pendingTerminal);
          return;
        }
        if (completion.outcome.status === "timeout") {
          pendingLifecycle.scheduleTimeout(pendingTerminal);
          return;
        }
        if (phase === "error" && completion.reason === SUBAGENT_ENDED_REASON_ERROR) {
          pendingLifecycle.scheduleError({
            ...pendingTerminal,
            error: terminalOutcome.error,
          });
          return;
        }
        pendingLifecycle.clear(runId);
        await completeSubagentRunWithRecovery(
          readbackGuard ? { ...completion, readbackGuard } : completion,
          `lifecycle-${terminalOutcome.reason}-event`,
        );
      }, "subagents:lifecycle-event");
    }

    listenerStop = () => {
      stopAgent();
      stopSession();
    };
  }

  return {
    ensure: ensureListener,
    reset: () => {
      listenerStop?.();
      listenerStop = null;
    },
  };
}
