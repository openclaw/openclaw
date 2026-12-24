import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { enqueueBatchedSessionEventForHost as enqueueSessionEvent } from "../auto-reply/reply/session-event-batch.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import { captureSessionEventTargetForHost as captureSessionEventTarget } from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../auto-reply/reply/session-event-target.js";
import { runWithoutSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import { isMissingOwedExecRequester } from "../config/sessions/session-pending-input-value.js";
import { captureOrdinaryOperatorRecoverySource } from "../gateway/operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "../gateway/operator-run-recovery.js";
import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../gateway/server-methods/types.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveEventSessionKeyForPolicy } from "../infra/event-session-routing.js";
import { readExecRequestOwners, withExecRequestOwners } from "../infra/exec-request-context.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { isSqliteWorkerError } from "../infra/sqlite-worker-contract.js";
import {
  resolveSystemEventQueueKey,
  withSystemEventOwner,
} from "../infra/system-event-ownership.js";
import {
  enqueueSystemEventWithReceipt,
  SystemEventQueueFullError,
  waitForSystemEventWakeCapacity,
} from "../infra/system-events.js";
import { WorkerTaskError } from "../infra/worker-task-pool.js";
import { logInfo, logWarn } from "../logger.js";
import {
  bindGatewayContextResolver,
  getInProcessGatewayRequestContext,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  getGatewayShutdownCleanupSignal,
  isGatewayRestartDraining,
} from "../process/gateway-work-admission.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import { owe, readPendingOwed, retireOwedOutput, withhold, type Owed } from "../sessions/owed.js";
import { isOneShotRunSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { settlesWithin } from "../shared/settle-within.js";
import { AgentDatabaseExecutionAdmissionClosedError } from "../state/agent-database-admission-error.js";
import {
  beginNotifyOnExit,
  isNotifyOnExitWithdrawn,
  getExecYieldResume,
  hasExecYieldWake,
  listChatRunningSessions,
  listYieldAwaitableExecs,
  markExitNoticeAdopted,
  markProcessAwaitedByYield,
  MAX_JOB_TTL_MS,
  execResultId,
  processSessionInstanceId,
  type RetryLimit,
  recordNotifyOnExitRemoval,
  settleExitWakeRecord,
  settleNotifyOnExit,
  tail,
  type ProcessSession,
} from "./bash-process-registry.js";
import {
  appendExecTimeoutRetryGuidance,
  hasExitWake,
  renderExecDroppedOutputNote,
  renderExecExitLabel,
  renderExecOutputFile,
} from "./bash-tools.exec-output.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

export { hasExecYieldWake, listChatRunningSessions, listYieldAwaitableExecs };

export function prepareExecExitNotification(
  session: ProcessSession,
  subagentSession: boolean,
  sessionsYieldAvailable: boolean,
  runtimePolicySessionKey?: string,
): Promise<void> | undefined {
  if (!session.notifyOnExit || !session.sessionKey) {
    return undefined;
  }
  const hiddenSubagent = subagentSession || isSubagentSessionKey(session.sessionKey);
  if (hiddenSubagent && !sessionsYieldAvailable) {
    return undefined;
  }
  const oneShot = subagentSession || isOneShotRunSessionKey(session.sessionKey);
  const targetKey = oneShot
    ? session.sessionKey
    : resolveEventSessionKeyForPolicy(session.sessionKey, session.eventRouting ?? {});
  const owner = session.agentId ?? parseAgentSessionKey(targetKey)?.agentId;
  if (!owner) {
    return undefined;
  }
  const { operatorAuthority, gatewayContextResolver } = getGatewayToolCallerIdentity() ?? {};
  return captureSessionEventTarget(owner, targetKey, {
    operatorAuthority,
    retainScheduledOrigin: true,
    runtimePolicySessionKey: targetKey === session.sessionKey ? runtimePolicySessionKey : undefined,
    retainRequesterOwner: true,
  }).then(
    async (target) => {
      if (oneShot && sessionsYieldAvailable) {
        session.exitWakeAfterYield = true;
      } else if (sessionsYieldAvailable && session.sessionKey) {
        const childSessionKey = session.sessionKey;
        const { getLatestLiveSubagentRunByChildSessionKey } =
          await import("./subagents/registry/subagent-registry-read.js");
        session.parentAwaitsReply = () => {
          const run = getLatestLiveSubagentRunByChildSessionKey(childSessionKey, undefined, owner);
          return run?.execution.status === "running" && run.expectsCompletionMessage === true;
        };
      }
      bindGatewayContextResolver(target, gatewayContextResolver);
      session.notifySessionTarget = target;
    },
    (error: unknown) => {
      if (!hiddenSubagent) {
        session.notifyOnExit = false;
      }
      logWarn(
        `exec: automatic completion has no destination (${sessionKind(session.sessionKey)} session; ${formatErrorMessage(error)}); use process poll.`,
      );
    },
  );
}

const sessionKind = (sessionKey: string | undefined) =>
  isIncognitoSessionKey(sessionKey) ? "incognito" : "normal";

function notificationOwners(session: ProcessSession) {
  return session.wakeOwners ?? readExecRequestOwners(session);
}

export async function awaitExecsForYield(
  sessions: readonly ProcessSession[],
  runId?: string,
  wakeOwners?: ProcessSession["wakeOwners"],
) {
  const writes: Promise<void>[] = [];
  for (const session of sessions) {
    if (session.independentService && runId) {
      session.wakeOwners = wakeOwners;
    }
    const write = markProcessAwaitedByYield(session, runId);
    if (write) {
      writes.push(write);
    }
    getExecYieldResume(session)?.awaited.add(session);
  }
  await Promise.all(writes);
}

const EXEC_STALL_QUIET_MS = 15 * 60_000;
const execStallDeadlines = new WeakMap<ProcessSession, NodeJS.Timeout>();

export function armExecStallNotice(session: ProcessSession, subagentSession: boolean) {
  const sessionKey = session.sessionKey?.trim();
  if (!sessionKey || subagentSession || isSubagentSessionKey(sessionKey)) {
    return;
  }
  const schedule = (delayMs: number) => {
    const timer = setTimeout(check, delayMs);
    timer.unref?.();
    execStallDeadlines.set(session, timer);
  };
  const check = () => {
    execStallDeadlines.delete(session);
    if (
      session.stallNotice !== undefined ||
      session.durable ||
      session.exitWakeAfterYield ||
      session.resumesYieldedRun !== undefined ||
      session.exited ||
      session.exitNotified ||
      !session.notifyOnExit
    ) {
      return;
    }
    const lastOutputAt = session.processActivity?.lastOutputAtMs ?? session.startedAt;
    const quietMs = Date.now() - lastOutputAt;
    if (!session.backgrounded || quietMs < EXEC_STALL_QUIET_MS) {
      return schedule(Math.max(EXEC_STALL_QUIET_MS - Math.max(quietMs, 0), 60_000));
    }
    session.stallNotice = null;
    notifyExecStall(session, sessionKey, quietMs);
  };
  schedule(EXEC_STALL_QUIET_MS);
}

function notifyExecStall(session: ProcessSession, sessionKey: string, quietMs: number) {
  const target = session.notifySessionTarget;
  const eventSessionKey =
    target?.sessionKey ?? resolveEventSessionKeyForPolicy(sessionKey, session.eventRouting);
  const agentId = session.agentId ?? parseAgentSessionKey(eventSessionKey)?.agentId;
  if (!agentId || !target) {
    return;
  }
  const lastLine = truncateUtf16Safe(session.tail.trim().split("\n").at(-1) ?? "", 200);
  const text = [
    `Exec still running with no output for ${formatDurationCompact(quietMs) ?? "15m"} (${session.id}, running ${
      formatDurationCompact(Date.now() - session.startedAt) ?? "15m"
    }): ${session.title ?? truncateUtf16Safe(session.command, 140)}`,
    lastLine ? `Last output: ${lastLine}` : "No output yet.",
    `Nothing was stopped. Inspect: process poll ${session.id}. Stop: process kill ${session.id}. This notice is sent once per command.`,
  ].join("\n");
  const id = `exec-stall:${processSessionInstanceId(session)}`;
  try {
    runOutsideAsyncWorkScope(() =>
      runWithoutSessionActorStorage(() => {
        const notice = enqueueSessionEvent(
          text,
          withExecRequestOwners(
            {
              agentId,
              sessionKey: eventSessionKey,
              source: "exec" as const,
              contextKey: id,
              sourceTurnId: id,
              sourceRunId: session.startedByRunId,
              deliveryContext: session.notifyDeliveryContext,
              expectedTarget: target,
            },
            notificationOwners(session),
          ),
          "individual",
        );
        session.stallNotice = notice;
        void notice.settled.then((outcome) => {
          session.stallNotice = null;
          if (outcome.status === "failed") {
            logWarn(
              `exec: stall notice ${session.id} was not delivered (${sessionKind(eventSessionKey)} session; ${outcome.error}).`,
            );
          }
        });
      }),
    );
  } catch (error) {
    logWarn(
      `exec: stall notice ${session.id} was not admitted (${sessionKind(eventSessionKey)} session; ${formatErrorMessage(error)}).`,
    );
  }
}

export async function maybeNotifyOnExit(
  session: ProcessSession,
  status: "completed" | "failed",
  subagentSession: boolean,
  resolveGatewayContext: GatewayContextResolver = getInProcessGatewayRequestContext,
) {
  clearTimeout(execStallDeadlines.get(session));
  execStallDeadlines.delete(session);
  const stall = session.stallNotice;
  if (stall) {
    session.stallNotice = null;
    try {
      stall.cancel();
    } catch {
      logWarn("exec: could not withdraw a pending stall notice on command exit");
    }
  }
  const resume = getExecYieldResume(session);
  if (!resume?.awaited.has(session)) {
    return notifyOnExit(session, status, subagentSession, resolveGatewayContext);
  }
  try {
    const eventText = prepareExecExitWake(session, status);
    if (eventText) {
      resume.exits.push(eventText);
    }
  } finally {
    resume.awaited.delete(session);
    resume.changed?.();
  }
}

function prepareExecExitWake(
  session: ProcessSession,
  status: "completed" | "failed",
): string | undefined {
  if (session.exitNotified) {
    return undefined;
  }
  const skipped = !session.backgrounded
    ? "not backgrounded"
    : !session.notifyOnExit
      ? "notify off"
      : session.resumesYieldedRun === false
        ? "yield wake retired"
        : session.requestCancelled
          ? "request cancelled"
          : notificationOwners(session)?.some((owner) => owner.signal.aborted)
            ? "request owner stopped"
            : session.terminalPollObserved
              ? "result already polled"
              : !session.sessionKey?.trim()
                ? "no session"
                : undefined;
  // Log only wakes that were promised: awaited by a yield, or a backgrounded exec whose
  // result told the model its exit wakes the conversation.
  const logSkipped = (reason: string) => {
    if (session.resumesYieldedRun !== undefined || (session.backgrounded && hasExitWake(session))) {
      logInfo(
        `exec: armed exit wake for ${session.id} skipped (${sessionKind(session.sessionKey)} session; ${reason}).`,
      );
    }
  };
  if (skipped) {
    logSkipped(skipped);
    return undefined;
  }
  session.exitNotified = true;
  if (session.exitReason === "manual-cancel" && session.finalizationFailed !== true) {
    logSkipped("stopped by request");
    return undefined;
  }
  if (
    status === "completed" &&
    session.exitCode === 0 &&
    !session.hasNonWhitespaceOutput &&
    session.notifyOnExitEmptySuccess !== true
  ) {
    return undefined;
  }
  const header = `Exec ${status} (${session.id.slice(0, 8)}, ${renderExecExitLabel(session)}, ${
    formatDurationCompact((session.endedAt ?? Date.now()) - session.startedAt) ?? "0s"
  })`;
  const recent = session.tail;
  const output = recent.trim();
  let summary = output ? `${header}:\n${output}` : `${header} with no output.`;
  if (!output && session.hasNonWhitespaceOutput) {
    const earlier = tail(session.aggregated.trimEnd()).trimStart();
    const log = session.outputFile
      ? renderExecOutputFile(session.outputFile)
      : renderExecDroppedOutputNote(session).trimEnd() || "Use process log for the full output.";
    summary = [header, earlier, log].filter(Boolean).join("\n");
  } else if (output && session.totalOutputChars > recent.length) {
    const preview = `${header}, last ${recent.length} of ${session.totalOutputChars} output chars`;
    if (session.outputFile) {
      summary = `${preview}:\n${output}\n${renderExecOutputFile(session.outputFile)}`;
    } else {
      const note = renderExecDroppedOutputNote(session);
      summary = note
        ? `${preview}:\n${note}${output}`
        : `${preview} (process log has the rest):\n${output}`;
    }
  }
  return appendExecTimeoutRetryGuidance(summary, session.exitReason);
}

export function captureExecRequesterSource(target: SessionEventTarget | undefined) {
  return captureOrdinaryOperatorRecoverySource(
    target && readSessionEventTargetOperatorAuthority(target),
  );
}

export async function captureOwedRequesterTarget(
  to: ChatRef,
  source: unknown,
  context: GatewayRequestContext | undefined,
  assertCurrent: () => void,
): Promise<{ target: SessionEventTarget; release: () => void }> {
  if (!context) {
    throw new GatewayOperatorAccessUnavailableError();
  }
  // Load Gateway sharing policy only for owed wakes, before taking custody of the admission.
  const { prepareSessionPrincipalRunAuthority } =
    await import("../gateway/session-sharing-authorization-async.js");
  const admitted = await restoreGatewayQueuedOperatorRecovery({
    agentId: to.agentId,
    context,
    source,
    assertCurrent,
  });
  let assertAuthorized = () => {};
  let target: SessionEventTarget;
  try {
    target = await captureSessionEventTarget(to.agentId, to.sessionKey, {
      operatorAuthority: admitted.authority,
      assertCurrent: () => {
        assertCurrent();
        assertAuthorized();
      },
    });
  } catch (error) {
    admitted.release();
    throw error;
  }
  const authorized = await prepareSessionPrincipalRunAuthority({
    ...to,
    sessionId: target.sessionId,
    profileId: admitted.authority.profileId,
    preserveRecordedSource: true,
    participationCeiling: admitted.authority.participationCeiling,
    restored: admitted,
    context,
    assertCurrent,
  });
  assertAuthorized = authorized.assertCurrent;
  bindGatewayContextResolver(target, context.resolveGatewayContext);
  return { target, release: authorized.release };
}

// Saved results whose wake queue is full, oldest first. Each queue has one capacity wait.
// Results resumed together share the batch lane, so the batch can fold them into one wake.
// A resume settles once its admission attempt has run, not when its wake is delivered.
type ParkedResume = () => Promise<unknown>;
const parkedForCapacity = new Map<string, Set<ParkedResume>>();

function awaitWakeQueueRoom(queueKey: string, waiting: Set<ParkedResume>) {
  parkedForCapacity.set(queueKey, waiting);
  // No wait means the queue has room again; retry one after a short delay, never in a loop.
  const room =
    waitForSystemEventWakeCapacity(queueKey) ??
    new Promise<number>((resolve) => {
      setTimeout(() => resolve(1), 1_000).unref?.();
    });
  void room.then(async (slots) => {
    // Resume only as many as can fit; the rest stay parked without re-reading their rows.
    const resumed = [...waiting].slice(0, slots).map((resume) => {
      waiting.delete(resume);
      return resume();
    });
    // Check again only after the resumed results took their slots, so the next check sees the
    // queue they filled and later results keep their place. Accepted edge case: another event
    // that takes the slot during the row read sends that one result to the back.
    await Promise.allSettled(resumed);
    if (waiting.size > 0) {
      awaitWakeQueueRoom(queueKey, waiting);
    } else {
      parkedForCapacity.delete(queueKey);
    }
  });
}

function retryWhenWakeQueueHasRoom(queueKey: string, retry: ParkedResume): () => boolean {
  let waiting = parkedForCapacity.get(queueKey);
  if (!waiting) {
    waiting = new Set();
    awaitWakeQueueRoom(queueKey, waiting);
  }
  waiting.add(retry);
  const parked = waiting;
  return () => parked.delete(retry);
}

const warnStaysOwed = (owed: Owed) => (cause: unknown) =>
  logWarn(
    `exec: completion ${owed.id} stays owed (${sessionKind(owed.to.sessionKey)} session; ${formatErrorMessage(cause)}).`,
  );

// The result is saved, so a full queue only delays its wake.
function wakeWhenQueueHasRoom(
  owed: Owed,
  onWake: ((cancel: () => boolean) => void) | undefined,
  wake: (stored: Owed) => Promise<void>,
): Promise<void> {
  return new Promise<void>((resolve) => {
    const withdrawn = new AbortController();
    const unpark = retryWhenWakeQueueHasRoom(
      resolveSystemEventQueueKey(owed.to.sessionKey, owed.to.agentId),
      () => {
        if (isGatewayRestartDraining()) {
          resolve();
          return Promise.resolve();
        }
        const limit = (owed.retryLimit ??= {});
        // Wrapped so the admission attempt settles before the wake is delivered.
        const admitted = retryWhileQueuesAreFull(
          async () => (withdrawn.signal.aborted ? undefined : readPendingOwed(owed)),
          withdrawn.signal,
          limit,
        ).then(
          (stored) =>
            stored && !withdrawn.signal.aborted ? { delivered: wake(stored) } : undefined,
          (error: unknown) => ({
            // Only a queue that stayed full to the limit fails the result; otherwise it stays owed.
            delivered:
              isCapacityRefusal(error) && !canRetry(limit)
                ? settleOwedExecWake(owed, failedOutcome(error))
                : warnStaysOwed(owed)(error),
          }),
        );
        resolve(admitted.then((attempt) => attempt?.delivered));
        return admitted;
      },
    );
    // The next wake replaces this once it starts, so a result read until then is not delivered.
    onWake?.(() => {
      withdrawn.abort();
      unpark();
      resolve(settleBeforeShutdown(() => withhold(owed, "user-stop")).catch(warnStaysOwed(owed)));
      return true;
    });
  });
}

function failedOutcome(error: unknown): SessionEventOutcome {
  return {
    status: "failed",
    executionStarted: false,
    delivered: false,
    error: formatErrorMessage(error),
  };
}

export function wakeOwedExec(
  owed: Owed,
  options: Omit<SessionEventOptions, "agentId" | "sessionKey" | "source"> = {},
  onWake?: (cancel: () => boolean) => void,
  storedRetries?: 0 | 1,
  onCompleted?: () => void,
): Promise<void> {
  const wakeAgain =
    storedRetries === 1
      ? (stored: Owed) => wakeOwedExec(stored, options, onWake, 0, onCompleted)
      : undefined;
  let receipt: ReturnType<typeof enqueueSessionEvent>;
  try {
    receipt = enqueueSessionEvent(
      owed.text,
      {
        ...options,
        execResultStored: storedRetries !== undefined,
        agentId: owed.to.agentId,
        sessionKey: owed.to.sessionKey,
        source: "exec",
        sourceRunId: owed.originFacts?.sourceRunId,
        contextKey: owed.id,
        sourceTurnId: owed.id,
      },
      storedRetries === 0 ? "retry" : "shared",
    );
  } catch (error) {
    if (storedRetries !== undefined && error instanceof SystemEventQueueFullError) {
      return wakeWhenQueueHasRoom(owed, onWake, (stored) =>
        wakeOwedExec(stored, options, onWake, storedRetries, onCompleted),
      );
    }
    return settleOwedExecWake(owed, failedOutcome(error), wakeAgain);
  }
  onWake?.(receipt.cancel);
  return receipt.settled.then(async (outcome) => {
    if (outcome.status === "completed") {
      onCompleted?.();
    } else if (outcome.status === "failed") {
      const queuesFull =
        storedRetries !== undefined &&
        !outcome.executionStarted &&
        (await receipt.accepted.then((start) => !start.ok && isTemporaryRefusal(start.cause)));
      // Waiting for a place has no limit. Refused attempts do; then the row is closed as failed.
      const refused = queuesFull && canRetry((owed.retryLimit ??= {}));
      const retryOnce = queuesFull ? undefined : wakeAgain;
      const shared = receipt.retryFolded?.(async (target, bind) => {
        let completed = false;
        const retry = (retriesLeft: typeof storedRetries) => (stored: Owed) =>
          wakeOwedExec(stored, { ...options, expectedTarget: target }, bind, retriesLeft, () => {
            completed = true;
          });
        await (refused
          ? wakeWhenQueueHasRoom(owed, bind, retry(storedRetries))
          : settleOwedExecWake(owed, outcome, retryOnce && retry(0)));
        return completed;
      });
      if (shared) {
        return shared.then((completed) => {
          if (completed) {
            onCompleted?.();
          }
        });
      }
      if (refused) {
        return wakeWhenQueueHasRoom(owed, onWake, (stored) =>
          wakeOwedExec(stored, options, onWake, storedRetries, onCompleted),
        );
      }
      return settleOwedExecWake(owed, outcome, retryOnce);
    }
    return settleOwedExecWake(owed, outcome);
  });
}

async function settleOwedExecWake(
  owed: Owed,
  outcome: SessionEventOutcome,
  wakeAgain?: (stored: Owed) => Promise<void>,
) {
  if (outcome.status === "failed") {
    logWarn(
      `exec: completion delivery failed (${sessionKind(owed.to.sessionKey)} session; ${outcome.error}); inspect the process result.`,
    );
  } else if (outcome.status === "cancelled") {
    logInfo(
      `exec: completion ${owed.id} wake cancelled (${sessionKind(owed.to.sessionKey)} session; turn ${outcome.executionStarted ? "started" : "not started"}).`,
    );
  }
  try {
    const stored = isGatewayRestartDraining()
      ? undefined
      : await retryWhileQueuesAreFull(
          () => readPendingOwed(owed),
          undefined,
          // Recording a delivery that already ended has its own limit.
          wakeAgain && owed.retryLimit,
        );
    if (!stored) {
      return;
    }
    if (outcome.status === "completed") {
      await settleBeforeShutdown(() => withhold(owed, "failed", "interrupted"));
    } else if (outcome.status === "failed" && wakeAgain) {
      await wakeAgain(stored);
    } else {
      await settleBeforeShutdown(() =>
        withhold(owed, outcome.status === "cancelled" ? "user-stop" : "failed"),
      );
    }
  } catch (error) {
    warnStaysOwed(owed)(error);
  }
}

function isCapacityRefusal(error: unknown): boolean {
  return (
    (error instanceof WorkerTaskError && error.code === "overloaded") ||
    isSqliteWorkerError(error, "overloaded") ||
    (error instanceof Error && error.cause !== undefined && isCapacityRefusal(error.cause))
  );
}

async function retryWhile<T>(
  run: () => Promise<T>,
  options: {
    shouldRetry: (error: unknown) => boolean;
    wait: (ms: number, refusal: unknown) => Promise<void>;
  },
): Promise<T> {
  for (let delayMs = 1_000; ; delayMs = Math.min(delayMs * 2, 5_000)) {
    try {
      return await run();
    } catch (error) {
      if (!options.shouldRetry(error)) {
        throw error;
      }
      await options.wait(delayMs, error);
    }
  }
}

/** Aborts when the result is read or its request stops, so nothing waits for a full queue in vain. */
export function watchNotifyOnExitWithdrawal(
  session: ProcessSession,
  onWithdrawn?: () => void,
): AbortSignal {
  const withdrawn = new AbortController();
  recordNotifyOnExitRemoval(session, () => {
    withdrawn.abort();
    onWithdrawn?.();
    return true;
  });
  return withdrawn.signal;
}

// The first refusal starts the clock, so waiting behind a long turn does not use it up.
function canRetry(limit: RetryLimit): boolean {
  limit.until ??= Date.now() + MAX_JOB_TTL_MS;
  return Date.now() < limit.until;
}

// A full queue refuses work before it starts, so asking again is safe. Shutdown ends the wait
// after one last attempt. A withdrawal only ends the wait: `run` decides what to do then.
function retryWhileQueuesAreFull<T>(
  run: () => Promise<T>,
  withdrawn?: AbortSignal,
  limit: RetryLimit = {},
): Promise<T> {
  const signal = getGatewayShutdownCleanupSignal();
  let last = false;
  return retryWhile(
    () => {
      last = signal.aborted;
      return run();
    },
    {
      shouldRetry: (error) => !last && isTemporaryRefusal(error) && canRetry(limit),
      wait: (ms) =>
        sleepWithAbort(ms, withdrawn ? AbortSignal.any([signal, withdrawn]) : signal, {
          ref: false,
        }).catch(() => {}),
    },
  );
}

// Another writer's refused open can close the shared connection. The next attempt opens a new one.
function isTemporaryRefusal(error: unknown): boolean {
  return isCapacityRefusal(error) || error instanceof AgentDatabaseExecutionAdmissionClosedError;
}

/** True when a full queue or the shutdown ended a lookup or save, so it can still succeed later. */
export function isUnfinishedLookup(error: unknown): boolean {
  return isTemporaryRefusal(error) || getGatewayShutdownCleanupSignal().aborted;
}

const CLOSING_SAVE_RETRY_MS = 250;
const resultWrites = new Map<Promise<unknown>, AbortController>();
let closing = new AbortController();
const closingRetries = new Set<() => void>();
let closingRound: NodeJS.Timeout | undefined;
let lastClosingRoundAt = 0;

// One refused write tries again per round, so a backlog does not multiply the attempts. Each round
// asks another one, so a write that cannot succeed does not hold up the rest.
function waitForClosingRound(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const tryAgain = () => {
      signal.removeEventListener("abort", tryAgain);
      closingRetries.delete(tryAgain);
      resolve();
    };
    if (signal.aborted) {
      resolve();
      return;
    }
    closingRetries.add(tryAgain);
    signal.addEventListener("abort", tryAgain);
    scheduleClosingRound();
  });
}

function scheduleClosingRound(): void {
  if (closingRound || closingRetries.size === 0) {
    return;
  }
  closingRound = setTimeout(
    () => {
      closingRound = undefined;
      lastClosingRoundAt = Date.now();
      closingRetries.values().next().value?.();
      scheduleClosingRound();
    },
    Math.max(0, lastClosingRoundAt + CLOSING_SAVE_RETRY_MS - Date.now()),
  );
}

/** Shutdown calls this first, because the database workers stop as soon as its cleanup begins. */
export async function settleExecCompletionSaves(timeoutMs: number): Promise<void> {
  if (resultWrites.size === 0) {
    return;
  }
  const drain = async () => {
    while (resultWrites.size > 0) {
      await Promise.allSettled(resultWrites.keys());
    }
  };
  closing.abort();
  try {
    if (!(await settlesWithin(drain(), timeoutMs))) {
      logWarn(`exec: ${resultWrites.size} completion update(s) were still unsaved at shutdown.`);
      for (const stop of resultWrites.values()) {
        stop.abort();
      }
    }
  } finally {
    closing = new AbortController();
  }
}

/** Retries a write that a full queue refused. Shutdown waits for it, up to its own limit. */
export function settleBeforeShutdown<T>(
  run: () => Promise<T>,
  withdrawn?: AbortSignal,
  limit: RetryLimit = {},
): Promise<T> {
  const shutdown = getGatewayShutdownCleanupSignal();
  const stop = new AbortController();
  const write = retryWhile(
    async () => {
      const result = await run();
      if (closing.signal.aborted) {
        // There is room again, so the others need not wait for their round.
        closingRetries.forEach((tryAgain) => tryAgain());
      }
      return result;
    },
    {
      shouldRetry: (error) =>
        !stop.signal.aborted && !shutdown.aborted && isTemporaryRefusal(error),
      wait: async (ms, refusal) => {
        if (!canRetry(limit)) {
          // A new error, so this counts as failed and not as still to be tried at the next start.
          throw new Error("the database queues stayed full too long");
        }
        const ended = AbortSignal.any(withdrawn ? [stop.signal, withdrawn] : [stop.signal]);
        if (!closing.signal.aborted) {
          await sleepWithAbort(ms, AbortSignal.any([closing.signal, shutdown, ended]), {
            ref: false,
          }).catch(() => {});
        }
        if (closing.signal.aborted) {
          await waitForClosingRound(ended);
        }
        if (stop.signal.aborted) {
          throw refusal;
        }
      },
    },
  );
  resultWrites.set(write, stop);
  const settled = () => resultWrites.delete(write);
  write.then(settled, settled);
  return write;
}

async function notifyOnExit(
  session: ProcessSession,
  status: "completed" | "failed",
  subagentSession: boolean,
  resolveGatewayContext: GatewayContextResolver,
) {
  const eventText = prepareExecExitWake(session, status);
  const sessionKey = session.sessionKey?.trim();
  if (!eventText || !sessionKey) {
    return;
  }
  const eventSessionKey =
    session.notifySessionTarget?.sessionKey ??
    resolveEventSessionKeyForPolicy(sessionKey, session.eventRouting);
  const eventOptions = withExecRequestOwners(
    {
      sessionKey: eventSessionKey,
      contextKey: `exec:${session.id}`,
      deliveryContext: session.notifyDeliveryContext,
    },
    notificationOwners(session),
  );
  if (session.resumesYieldedRun || (!subagentSession && !isSubagentSessionKey(sessionKey))) {
    const agentId = session.agentId ?? parseAgentSessionKey(eventSessionKey)?.agentId;
    const target = session.notifySessionTarget;
    if (!agentId || !target?.storePath) {
      logWarn(
        `exec: completion ${session.id} has no admitted session destination (${sessionKind(eventSessionKey)} session); inspect its process result.`,
      );
      return;
    }
    try {
      const operatorSource =
        session.operatorSource ??
        captureExecRequesterSource(target) ??
        ({
          kind: "unavailable",
          reason: "no-source",
        } as const);
      const owed: Owed = {
        id: execResultId(session),
        to: chatRef({ agentId, storePath: target.storePath, sessionKey: eventSessionKey }),
        kind: "exec",
        text: eventText,
        originFacts: { operatorSource, sourceRunId: session.startedByRunId },
        retryLimit: (session.resultRetryLimit ??= {}),
      };
      await runOutsideAsyncWorkScope(() =>
        runWithoutSessionActorStorage(async () => {
          let withdrawn = watchNotifyOnExitWithdrawal(session);
          // Nothing is delivered until this settles, so a late save cannot repeat a delivery.
          const stored = await settleBeforeShutdown(
            async () => {
              if (!isNotifyOnExitWithdrawn(session)) {
                await owe(owed);
                // Within the save, so that shutdown also waits for this deletion.
                settleExitWakeRecord(session);
              }
            },
            withdrawn,
            owed.retryLimit,
          ).then(
            () => true,
            (error: unknown) => {
              if (isUnfinishedLookup(error)) {
                // Its record stays, so the next start delivers a restored service's result and
                // reports an ordinary command's outcome as unknown.
                session.notifyOnNextStart = true;
                return false;
              }
              logWarn(
                `exec: completion ${session.id} was not stored (${sessionKind(eventSessionKey)} session; ${formatErrorMessage(error)}); delivering it without restart recovery.`,
              );
              return false;
            },
          );
          if (stored) {
            // The next start would repeat a result that is read before its wake is queued.
            withdrawn = watchNotifyOnExitWithdrawal(session, () => {
              settleBeforeShutdown(() => withhold(owed, "user-stop")).catch(warnStaysOwed(owed));
            });
          }
          if (isNotifyOnExitWithdrawn(session)) {
            session.notifyOnNextStart = undefined;
            settleNotifyOnExit(session);
            return;
          }
          if (session.notifyOnNextStart) {
            settleNotifyOnExit(session);
            return;
          }
          if (
            stored &&
            session.operatorSource &&
            isMissingOwedExecRequester(session.operatorSource)
          ) {
            await retireOwedOutput(owed, target.sessionId, () => target.assertCurrent?.());
            return;
          }
          let admitted: { target: SessionEventTarget; release: () => void } | undefined;
          if (session.operatorSource) {
            try {
              admitted = await retryWhileQueuesAreFull(
                async () =>
                  isNotifyOnExitWithdrawn(session)
                    ? undefined
                    : await captureOwedRequesterTarget(
                        owed.to,
                        session.operatorSource,
                        resolveGatewayContext(),
                        () => target.assertCurrent?.(),
                      ),
                withdrawn,
                owed.retryLimit,
              );
            } catch (error) {
              if (!stored) {
                throw error;
              }
              // The next start delivers a saved result, so shutdown must not withhold it.
              if (isGatewayRestartDraining()) {
                warnStaysOwed(owed)(error);
                return;
              }
              await settleBeforeShutdown(() =>
                withhold(owed, resolvePendingInputEndCause(undefined, error) ?? "failed"),
              );
              return;
            }
          }
          if (isNotifyOnExitWithdrawn(session)) {
            admitted?.release();
            settleNotifyOnExit(session);
            return;
          }
          const release =
            admitted?.release ??
            (stored ? readSessionEventTargetOperatorAuthority(target)?.retain?.() : undefined);
          if (session.resumesYieldedRun) {
            logInfo(
              `exec: delivering exit wake ${owed.id} for ${session.id} (${sessionKind(eventSessionKey)} session; yielded run ${session.yieldWaiterRunId ?? "none"}).`,
            );
          }
          session.exitNoticeStored = stored;
          beginNotifyOnExit(session);
          void wakeOwedExec(
            owed,
            {
              ...eventOptions,
              expectedTarget: admitted?.target ?? target,
            },
            (cancel) => recordNotifyOnExitRemoval(session, cancel),
            stored ? 1 : undefined,
            () => markExitNoticeAdopted(session),
          ).finally(() => {
            settleNotifyOnExit(session);
            release?.();
          });
        }),
      );
    } catch (error) {
      logWarn(
        `exec: completion was not admitted (${sessionKind(eventSessionKey)} session; ${formatErrorMessage(error)}); inspect the result with process log.`,
      );
    }
    return;
  }
  try {
    const remove = enqueueSystemEventWithReceipt(
      eventText,
      session.agentId ? withSystemEventOwner(eventOptions, session.agentId) : eventOptions,
      {
        allowDuplicate: true,
        onSettled: (adopted) => {
          if (adopted) {
            markExitNoticeAdopted(session);
          }
        },
      },
    );
    if (remove) {
      recordNotifyOnExitRemoval(session, remove);
    }
  } catch (error) {
    if (!(error instanceof SystemEventQueueFullError)) {
      throw error;
    }
    logWarn(
      `exec: completion ${session.id} was not queued (${sessionKind(sessionKey)} session; ${error.message}); use process poll.`,
    );
  }
}
