import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { waitForAbortSignal } from "../../../infra/abort-signal.js";
import {
  getAgentEventLifecycleGeneration,
  isAgentEventLifecycleGenerationCurrent,
} from "../../../infra/agent-events.js";
import { getCompletedSubagentRunTrace } from "../../../infra/diagnostic-events.js";
import {
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
  getGatewayRestartDrainSignal,
  isGatewayRestartDraining,
  runWithGatewayDetachedWorkContinuation,
} from "../../../process/gateway-work-admission.js";
import { SESSION_STALL_ERROR } from "../../../sessions/session-controller.watchdog-error.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { AgentRunTerminalOutcome } from "../../agent-run-terminal-outcome.js";
import { readSubagentRunFinalAnswer } from "../announce/subagent-announce-output.js";
import { subagentTerminalTransition } from "../completion/subagent-terminal-transition.js";
import { classifySubagentTerminalOutcome } from "../subagent-terminal-outcome.js";
import { ownsSwarmRunReservation, releaseSwarmRun } from "../swarm/swarm-scheduler.js";
import {
  matchesSubagentChildSessionOwner,
  resolveSubagentChildAgentId,
} from "./subagent-child-owner-match.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { listCommandsAwaitedByReply } from "./subagent-registry-execution-cleanup.js";
import { GATEWAY_ADMISSION_RETRY_DELAY_MS } from "./subagent-registry-helpers.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForChildSession,
  subagentRuns,
} from "./subagent-registry-memory.js";
import type { SubagentRunMutation } from "./subagent-registry-mutation.types.js";
import { createPendingLifecycleScheduler } from "./subagent-registry-pending-lifecycle.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  isSubagentRegistryReadbackPending,
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
  SubagentRegistryMutationRejectedError,
  SubagentRegistryWriteError,
} from "./subagent-registry-persistence.js";
import type { SubagentRunMutationOptions } from "./subagent-registry-persistence.types.js";
import {
  markSubagentRunPausedAfterYield,
  plainReplyPauses,
  readHeldReplyText,
} from "./subagent-registry-run-pause.js";
import type { SubagentCompletionRequest, SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
} from "./subagent-run-generation.js";
import { resolveSubagentRunEffectiveEndedAt } from "./subagent-run-timeout.js";

const closedMessageWaits = new WeakSet<object>();
const completionTraces = new WeakMap<object, DiagnosticTraceContext>();

export function captureSubagentCompletionTrace(entry: SubagentRunRecord, phase: unknown) {
  if (phase === "start") {
    completionTraces.delete(getSubagentRunRuntimeKey(entry));
  } else if (phase === "end" || phase === "error") {
    const trace = getCompletedSubagentRunTrace(entry.runId);
    if (trace) {
      completionTraces.set(getSubagentRunRuntimeKey(entry), trace);
    }
  }
}

export async function persistWatchdogDecision<T>(params: {
  runId: string;
  runs: Map<string, SubagentRunRecord>;
  context: OpenClawStateWorkerContext;
  isCurrent: () => boolean;
  deadline?: () => number;
  write: () => Promise<T>;
}): Promise<T | undefined> {
  const { runs, context, runId } = params;
  let reconcile = false;
  let reported = false;
  while (params.isCurrent() && (!params.deadline || Date.now() < params.deadline())) {
    assertSubagentRegistryWriteSourceCurrent(context);
    try {
      if (reconcile) {
        await restoreSubagentRunsFromDisk({
          runs,
          context,
          assertCurrent: () => assertSubagentRegistryWriteSourceCurrent(context),
        });
        reconcile = false;
        continue;
      }
      return await params.write();
    } catch (error) {
      if (isGatewayRestartDraining()) {
        throw error;
      }
      reconcile ||= hasSqliteWorkerOutcomeUnknown(error);
      if (reported || params.deadline) {
        const remaining = params.deadline ? Math.max(0, params.deadline() - Date.now()) : Infinity;
        await delay(Math.min(GATEWAY_ADMISSION_RETRY_DELAY_MS, remaining));
      }
      if (!reported) {
        reported = true;
        subagentRegistryLog.warn("watchdog registry write is pending", { runId, error });
      }
    }
  }
  return undefined;
}

async function listAwaitedCommands(entry: SubagentRunRecord, terminal: AgentRunTerminalOutcome) {
  const endedAt = terminal.endedAt ?? Date.now();
  return !entry.collect &&
    classifySubagentTerminalOutcome(terminal) === "success" &&
    resolveSubagentRunEffectiveEndedAt(entry, endedAt, terminal.startedAt) >= endedAt
    ? await listCommandsAwaitedByReply(entry, endedAt)
    : [];
}

function ownsChildSession(runs: Map<string, SubagentRunRecord>, entry: SubagentRunRecord) {
  const current = getCurrentSubagentRunOwner(runs, entry) ?? entry;
  if (current.killReconciliation?.supersededAt !== undefined) {
    return false;
  }
  const agentId = resolveSubagentChildAgentId(current);
  const candidates =
    runs === subagentRuns
      ? getSubagentRunsForChildSession(current.childSessionKey, agentId)
      : runs.values();
  for (const candidate of candidates) {
    if (
      candidate.runId !== current.runId &&
      matchesSubagentChildSessionOwner(candidate, current.childSessionKey, agentId) &&
      compareSubagentRunGeneration(candidate, current) > 0
    ) {
      return false;
    }
  }
  return true;
}

function matchesAttempt(
  current: SubagentRunRecord,
  observedStartedAt: number | undefined,
  baselineStartedAt: number | undefined,
) {
  const startedAt = current.execution.startedAt;
  return observedStartedAt === undefined
    ? startedAt === baselineStartedAt
    : startedAt === undefined ||
        startedAt === observedStartedAt ||
        (baselineStartedAt !== undefined && startedAt === baselineStartedAt);
}

function retainsReadbackOwnership(
  runs: Map<string, SubagentRunRecord>,
  current: SubagentRunRecord | undefined,
): current is SubagentRunRecord {
  return Boolean(
    current &&
    !current.killIntent &&
    current.killReconciliation?.taskCancellationAccepted !== true &&
    ownsChildSession(runs, current),
  );
}

export function canReplaySubagentCompletion(
  current: SubagentRunRecord | undefined,
  runs: Map<string, SubagentRunRecord>,
  allowProvisionalKill: boolean,
): boolean {
  return (
    retainsReadbackOwnership(runs, current) &&
    (current.execution.status === "running" ||
      (allowProvisionalKill &&
        current.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
        current.killReconciliation !== undefined))
  );
}

export async function mutateSubagentObservation<T>(
  runIds: string[],
  plan: (rows: ReadonlyMap<string, SubagentRunRecord>) => SubagentRunMutation<T>,
  options: SubagentRunMutationOptions<SubagentRunMutation<T>>,
  retry?: () => boolean,
): Promise<T | undefined> {
  const drainSignal = getGatewayRestartDrainSignal();
  for (let retries = 0; ; retries += 1) {
    try {
      return await mutateSubagentRuns(runIds, plan, options);
    } catch (error) {
      if (!retry || !(error instanceof SubagentRegistryWriteError && error.readback)) {
        throw error;
      }
      await waitForAbortSignal(drainSignal, error.readback);
      if (drainSignal.aborted || !retry()) {
        return undefined;
      }
      if (retries > 0) {
        await delay(GATEWAY_ADMISSION_RETRY_DELAY_MS, undefined, {
          ref: false,
          signal: drainSignal,
        }).catch(() => undefined);
        if (drainSignal.aborted || !retry()) {
          return undefined;
        }
      }
    }
  }
}

export async function prepareSubagentTerminalObservation(params: {
  entry: SubagentRunRecord;
  terminal: AgentRunTerminalOutcome;
  yielded: boolean;
  terminalReply?: SubagentCompletionRequest["terminalReply"];
  recoveredAfterReadback?: boolean;
  runs: Map<string, SubagentRunRecord>;
  context: OpenClawStateWorkerContext;
  assertCurrent: () => void;
  clearPending: () => void;
  adoptPaused: (entry: SubagentRunRecord) => Promise<boolean>;
  resumePaused: (entry: SubagentRunRecord) => void;
}): Promise<(SubagentCompletionRequest & { expectedEntry: SubagentRunRecord }) | undefined> {
  const { entry, terminal, runs, context, assertCurrent } = params;
  const awaitedCommands = params.yielded ? [] : await listAwaitedCommands(entry, terminal);
  const awaitsCommand = awaitedCommands.length > 0;
  const heldReply =
    awaitsCommand && params.terminalReply?.disposition === "visible"
      ? readHeldReplyText(
          params.terminalReply,
          await readSubagentRunFinalAnswer(entry).catch(() => undefined),
        )
      : undefined;
  if ((params.yielded || awaitsCommand) && !entry.collect) {
    const pauseEndedAt = terminal.endedAt ?? Date.now();
    const initialStartedAt = entry.execution.startedAt;
    let recovering = params.recoveredAfterReadback === true;
    await mutateSubagentObservation(
      [entry.runId],
      (rows) => {
        const current = rows.get(entry.runId);
        if (!current || !isSameSubagentRunOwner(current, entry)) {
          throw new Error("Subagent yield lost its original run");
        }
        if (
          (recovering &&
            (current.execution.status !== "running" ||
              !matchesAttempt(current, terminal.startedAt, initialStartedAt))) ||
          current.collect ||
          current.killIntent ||
          current.killReconciliation ||
          closedMessageWaits.has(getSubagentRunRuntimeKey(current))
        ) {
          return { value: undefined };
        }
        const draft = structuredClone(current);
        return {
          value: undefined,
          ...(markSubagentRunPausedAfterYield({
            entry: draft,
            heldReply,
            startedAt: terminal.startedAt ?? current.execution.startedAt,
            endedAt: pauseEndedAt,
          })
            ? { postimages: new Map([[entry.runId, draft]]) }
            : {}),
        };
      },
      {
        runs,
        context,
        assertCurrent: () => {
          assertCurrent();
          if (recovering && !ownsChildSession(runs, entry)) {
            throw new SubagentRegistryMutationRejectedError("Subagent pause owner changed");
          }
        },
      },
      () => {
        recovering = true;
        const current = getCurrentSubagentRunOwner(runs, entry);
        if (isSubagentPausedByYield(current) && current.execution.endedAt === pauseEndedAt) {
          return false;
        }
        return (
          current !== undefined &&
          canReplaySubagentCompletion(current, runs, false) &&
          matchesAttempt(current, terminal.startedAt, initialStartedAt)
        );
      },
    );
    if (isGatewayRestartDraining()) {
      return undefined;
    }
    assertCurrent();
    const paused = getCurrentSubagentRunOwner(runs, entry);
    if (
      isSubagentPausedByYield(paused) &&
      (!recovering || (ownsChildSession(runs, paused) && paused.execution.endedAt === pauseEndedAt))
    ) {
      if (awaitsCommand) {
        plainReplyPauses.set(getSubagentRunRuntimeKey(paused), awaitedCommands);
      }
      params.clearPending();
      if (!(await params.adoptPaused(paused)) && paused.requesterSettleWake?.pauseNotice) {
        assertCurrent();
        params.resumePaused(paused);
      }
    }
    return undefined;
  }
  assertCurrent();
  if (params.yielded) {
    params.clearPending();
  }
  const classification = params.yielded ? "success" : classifySubagentTerminalOutcome(terminal);
  const cancelled = classification === "cancellation";
  const error =
    cancelled && terminal.error !== SESSION_STALL_ERROR
      ? "subagent run terminated"
      : terminal.error;
  return {
    runId: entry.runId,
    expectedEntry: entry,
    endedAt: terminal.endedAt ?? Date.now(),
    startedAt: terminal.startedAt,
    terminalReply: params.terminalReply,
    ...(params.recoveredAfterReadback ? { recoveredAfterReadback: true } : {}),
    outcome:
      classification === "success"
        ? { status: "ok" }
        : classification === "timeout"
          ? { status: "timeout" }
          : { status: "error", error },
    reason: cancelled
      ? SUBAGENT_ENDED_REASON_KILLED
      : classification === "success" || classification === "timeout"
        ? SUBAGENT_ENDED_REASON_COMPLETE
        : SUBAGENT_ENDED_REASON_ERROR,
    sendFarewell: true,
    accountId: entry.requesterOrigin?.accountId,
    triggerCleanup: true,
  };
}

export function createSubagentRegistryCompletionRuntime(config: {
  runs: Map<string, SubagentRunRecord>;
  resumed: Set<object>;
  retryTimers: Set<ReturnType<typeof setTimeout>>;
  completeSubagentRun: (params: SubagentCompletionRequest) => Promise<void>;
  resumeRun: (runId: string) => void;
}) {
  const { runs, resumed, retryTimers, completeSubagentRun, resumeRun } = config;
  const readbackRetries = new WeakSet<object>();

  const currentEntry = (params: Pick<SubagentCompletionRequest, "runId" | "expectedEntry">) =>
    params.expectedEntry
      ? getCurrentSubagentRunOwner(runs, params.expectedEntry)
      : runs.get(params.runId);

  async function completeSubagentRunWithRecoveryAttempt(
    params: SubagentCompletionRequest,
    source: string,
    isCurrent: () => Promise<boolean>,
  ) {
    for (const message of [
      "failed to complete subagent run; retrying completion",
      "failed to complete subagent run after retry; retrying ended cleanup",
    ]) {
      if (!(await isCurrent())) {
        return;
      }
      try {
        await completeSubagentRun(params);
        return;
      } catch (error) {
        if (hasSqliteWorkerOutcomeUnknown(error) || isSubagentRegistryReadbackPending(error)) {
          throw error;
        }
        const current = currentEntry(params);
        subagentRegistryLog.warn(message, {
          source,
          runId: params.runId,
          childSessionKey: current?.childSessionKey,
          error,
        });
        if (!(await isCurrent())) {
          return;
        }
      }
    }

    if (!(await isCurrent())) {
      return;
    }
    const retry = subagentTerminalTransition.retry(currentEntry(params), params);
    if (retry.kind === "completion") {
      scheduleSubagentCompletionRetry(params, source, retry.entry);
      return;
    }
    if (retry.kind !== "cleanup") {
      return;
    }
    const latest = retry.entry;
    const resumeKey = getSubagentRunRuntimeKey(latest);
    const resume = await mutateSubagentRuns(
      [latest.runId],
      (rows) => {
        const current = rows.get(latest.runId);
        if (!current || !isSameSubagentRunOwner(current, latest)) {
          throw new SubagentRegistryMutationRejectedError(
            "Subagent cleanup address changed before retry",
          );
        }
        if (typeof current.cleanupCompletedAt === "number" || isSubagentPausedByYield(current)) {
          return { value: false };
        }
        return {
          value: true,
          postimages: new Map([[current.runId, { ...current, cleanupHandled: false }]]),
        };
      },
      {
        runs,
        assertCurrent: () => {
          if (params.recoveryCurrent?.isHostCurrent() === false) {
            throw new SubagentRegistryMutationRejectedError(
              "Subagent completion retry owner changed",
            );
          }
        },
      },
    );
    const resumedEntry = resume ? getCurrentSubagentRunOwner(runs, latest) : undefined;
    if (resumedEntry && params.recoveryCurrent?.isHostCurrent() !== false) {
      resumed.delete(resumeKey);
      resumeRun(resumedEntry.runId);
    }
  }

  function scheduleSubagentCompletionRetry(
    params: SubagentCompletionRequest,
    source: string,
    expectedEntry: SubagentRunRecord,
    retryAfterReadback?: () => Promise<void>,
  ) {
    const key = getSubagentRunRuntimeKey(expectedEntry);
    if (retryAfterReadback) {
      if (readbackRetries.has(key)) {
        return;
      }
      readbackRetries.add(key);
    }
    const expectedGeneration = expectedEntry.generation;
    const ownedParams = { ...params, expectedEntry };
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      if (retryAfterReadback) {
        readbackRetries.delete(key);
      }
      const current = getCurrentSubagentRunOwner(runs, expectedEntry);
      if (!current || current.generation !== expectedGeneration) {
        return;
      }
      completeSubagentRunInBackground(
        ownedParams,
        source,
        "failed to retry live subagent completion",
        retryAfterReadback,
      );
    }, GATEWAY_ADMISSION_RETRY_DELAY_MS);
    timer.unref();
    retryTimers.add(timer);
  }

  async function completeSubagentRunWithRecovery(
    params: SubagentCompletionRequest,
    source: string,
  ) {
    const entry = currentEntry(params);
    if (!entry) {
      return;
    }
    const generation = entry.generation;
    const initialStartedAt = entry.execution.startedAt;
    const lifecycleGeneration = getAgentEventLifecycleGeneration();
    const stateContext = captureOpenClawStateWorkerContext();
    const allowProvisionalKill = params.reason === SUBAGENT_ENDED_REASON_COMPLETE;
    let recoveredAfterReadback = params.recoveredAfterReadback === true;
    let settledYielded: SubagentRunRecord | undefined;
    const isHostCurrent = (enforceReadback = recoveredAfterReadback) => {
      try {
        assertSubagentRegistryWriteSourceCurrent(stateContext);
      } catch {
        return false;
      }
      const current = getCurrentSubagentRunOwner(runs, entry);
      return (
        current !== undefined &&
        entry.generation === generation &&
        isAgentEventLifecycleGenerationCurrent(lifecycleGeneration) &&
        params.recoveryCurrent?.isHostCurrent() !== false &&
        (!enforceReadback ||
          (canReplaySubagentCompletion(current, runs, allowProvisionalKill) &&
            matchesAttempt(current, params.startedAt, initialStartedAt))) &&
        (!settledYielded ||
          (current.execution.status === "terminal" &&
            current.pauseReason === undefined &&
            !current.killIntent &&
            !current.killReconciliation &&
            current.endedReason === settledYielded.endedReason &&
            current.execution.startedAt === settledYielded.execution.startedAt &&
            current.execution.endedAt === settledYielded.execution.endedAt &&
            isDeepStrictEqual(current.execution.outcome, settledYielded.execution.outcome)))
      );
    };
    const isCurrent = async () =>
      isHostCurrent() && (await params.recoveryCurrent?.prepare()) !== false && isHostCurrent();
    const ownedParams: SubagentCompletionRequest = {
      ...params,
      expectedEntry: entry,
      recoveryCurrent: {
        prepare: isCurrent,
        isHostCurrent: () => isHostCurrent(),
        onPublished: (published: SubagentRunRecord) => {
          recoveredAfterReadback = false;
          ownedParams.recoveredAfterReadback = undefined;
          if (ownedParams.settleYielded) {
            if (entry.waitForMessage) {
              closedMessageWaits.add(getSubagentRunRuntimeKey(entry));
            }
            settledYielded = published;
            ownedParams.settleYielded = undefined;
          }
          params.recoveryCurrent?.onPublished?.(published);
        },
      },
    };
    const scheduleAfterReadback = (ready: Promise<void>) => {
      const drainSignal = getGatewayRestartDrainSignal();
      if (drainSignal.aborted) {
        return;
      }
      void waitForAbortSignal(drainSignal, ready)
        .then(() => {
          if (drainSignal.aborted || !isHostCurrent(false)) {
            return;
          }
          const current = currentEntry(ownedParams);
          if (
            !retainsReadbackOwnership(runs, current) ||
            !matchesAttempt(current, ownedParams.startedAt, initialStartedAt)
          ) {
            return;
          }
          if (canReplaySubagentCompletion(current, runs, allowProvisionalKill)) {
            recoveredAfterReadback = true;
            ownedParams.recoveredAfterReadback = true;
            scheduleSubagentCompletionRetry(ownedParams, source, current, runCompletion);
            return;
          }
          if (current.execution.status !== "terminal" || isSubagentPausedByYield(current)) {
            return;
          }
          const key = getSubagentRunRuntimeKey(current);
          const slot = current.schedulerSlotId ?? current.runId;
          if (current.collect && ownsSwarmRunReservation(slot, key)) {
            releaseSwarmRun(slot);
          }
          if (
            ownedParams.triggerCleanup &&
            !current.cleanupHandled &&
            current.delivery?.status === "pending"
          ) {
            resumed.delete(key);
            resumeRun(current.runId);
          }
        })
        .catch((error: unknown) => {
          subagentRegistryLog.warn("subagent completion readback failed", {
            source,
            runId: params.runId,
            error,
          });
        });
    };
    const runCompletion = async () => {
      try {
        await runWithGatewayDetachedWorkContinuation(() => {
          const trace = completionTraces.get(getSubagentRunRuntimeKey(entry));
          const complete = () =>
            completeSubagentRunWithRecoveryAttempt(ownedParams, source, isCurrent);
          return trace ? runWithDiagnosticTraceContext(trace, complete) : complete();
        }, "subagents:completion");
      } catch (error) {
        if (error instanceof SubagentRegistryWriteError && error.readback) {
          scheduleAfterReadback(error.readback);
          throw error;
        }
        if (hasSqliteWorkerOutcomeUnknown(error)) {
          throw error;
        }
        if (!(await isCurrent())) {
          return;
        }
        if (!isGatewayRestartDraining()) {
          throw error;
        }
        subagentRegistryLog.warn("subagent completion deferred during gateway drain", {
          source,
          runId: params.runId,
        });
        scheduleSubagentCompletionRetry(ownedParams, source, entry);
      }
    };
    await runCompletion();
  }

  function completeSubagentRunInBackground(
    params: SubagentCompletionRequest,
    source: string,
    warning = "failed to complete subagent run in background",
    run = () => completeSubagentRunWithRecovery(params, source),
  ) {
    void run().catch((error: unknown) => {
      subagentRegistryLog.warn(warning, { source, runId: params.runId, error });
    });
  }

  const pendingLifecycle = createPendingLifecycleScheduler({
    runs,
    completeInBackground: completeSubagentRunInBackground,
  });

  return {
    pendingLifecycle,
    completeSubagentRunWithRecovery,
  };
}
