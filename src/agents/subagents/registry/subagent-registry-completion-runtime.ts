import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { getCompletedSubagentRunTrace } from "../../../infra/diagnostic-events.js";
import {
  runWithDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../../../infra/diagnostic-trace-context.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import {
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
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { listCommandsAwaitedByReply } from "./subagent-registry-execution-cleanup.js";
import { GATEWAY_ADMISSION_RETRY_DELAY_MS } from "./subagent-registry-helpers.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { getCurrentSubagentRunOwner } from "./subagent-registry-memory.js";
import type { SubagentRunMutation } from "./subagent-registry-mutation.types.js";
import { createPendingLifecycleScheduler } from "./subagent-registry-pending-lifecycle.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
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
import { getSubagentRunRuntimeKey, isSameSubagentRunOwner } from "./subagent-run-generation.js";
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

export async function mutateSubagentObservation<T>(
  runIds: string[],
  plan: (rows: ReadonlyMap<string, SubagentRunRecord>) => SubagentRunMutation<T>,
  options: SubagentRunMutationOptions<SubagentRunMutation<T>>,
  retry?: () => boolean,
): Promise<T | undefined> {
  for (;;) {
    try {
      return await mutateSubagentRuns(runIds, plan, options);
    } catch (error) {
      if (!retry || !(error instanceof SubagentRegistryWriteError && error.readback)) {
        throw error;
      }
      await error.readback;
      if (!retry() || isGatewayRestartDraining()) {
        return undefined;
      }
      await delay(GATEWAY_ADMISSION_RETRY_DELAY_MS);
    }
  }
}

export async function prepareSubagentTerminalObservation(params: {
  entry: SubagentRunRecord;
  terminal: AgentRunTerminalOutcome;
  yielded: boolean;
  terminalReply?: SubagentCompletionRequest["terminalReply"];
  runs: Map<string, SubagentRunRecord>;
  context: OpenClawStateWorkerContext;
  assertCurrent: () => void;
  ownsSession: (entry: SubagentRunRecord) => boolean;
  onPausePublished?: () => void;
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
    let recovering = false;
    await mutateSubagentObservation(
      [entry.runId],
      (rows) => {
        const current = rows.get(entry.runId);
        if (!current || !isSameSubagentRunOwner(current, entry)) {
          throw new Error("Subagent yield lost its original run");
        }
        if (
          (recovering && current.execution.status !== "running") ||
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
            endedAt: terminal.endedAt,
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
          if (recovering && !params.ownsSession(entry)) {
            throw new SubagentRegistryMutationRejectedError("Subagent pause owner changed");
          }
        },
        onPublished: params.onPausePublished,
      },
      () => {
        recovering = true;
        const current = getCurrentSubagentRunOwner(runs, entry);
        if (isSubagentPausedByYield(current) && current.execution.endedAt === terminal.endedAt) {
          params.onPausePublished?.();
          return false;
        }
        return current?.execution.status === "running" && params.ownsSession(current);
      },
    );
    assertCurrent();
    const paused = runs.get(entry.runId);
    if (
      isSubagentPausedByYield(paused) &&
      (!recovering || (params.ownsSession(paused) && paused.execution.endedAt === terminal.endedAt))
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
        if (hasSqliteWorkerOutcomeUnknown(error)) {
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
    const stateContext = captureOpenClawStateWorkerContext();
    let readbackGuard = params.readbackGuard;
    let settledYielded: SubagentRunRecord | undefined;
    const isHostCurrent = () => {
      try {
        assertSubagentRegistryWriteSourceCurrent(stateContext);
      } catch {
        return false;
      }
      const current = getCurrentSubagentRunOwner(runs, entry);
      return (
        current !== undefined &&
        entry.generation === generation &&
        readbackGuard?.(current) !== false &&
        params.recoveryCurrent?.isHostCurrent() !== false &&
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
        isHostCurrent,
        onReadback: (ready, canResume) => {
          void ready
            .then(() => {
              readbackGuard = undefined;
              const current = currentEntry(ownedParams);
              if (!current || !isHostCurrent() || !canResume(current)) {
                return;
              }
              const unfinished = (row: SubagentRunRecord) =>
                row.execution.status === "running" ||
                (row.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
                  row.killReconciliation !== undefined &&
                  ownedParams.reason === SUBAGENT_ENDED_REASON_COMPLETE);
              if (unfinished(current)) {
                readbackGuard = (row) => unfinished(row) && canResume(row);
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
        },
        onPublished: (published: SubagentRunRecord) => {
          readbackGuard = undefined;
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
    const runCompletion = async () => {
      try {
        await runWithGatewayDetachedWorkContinuation(() => {
          const trace = completionTraces.get(getSubagentRunRuntimeKey(entry));
          const complete = () =>
            completeSubagentRunWithRecoveryAttempt(ownedParams, source, isCurrent);
          return trace ? runWithDiagnosticTraceContext(trace, complete) : complete();
        }, "subagents:completion");
      } catch (error) {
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
