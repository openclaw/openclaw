import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  enqueueBatchedSessionEventForHost as enqueueSessionEvent,
  takeSessionEventBatchRetry,
} from "../auto-reply/reply/session-event-batch.js";
import type {
  SessionEventOptions,
  SessionEventOutcome,
  SessionEventReceipt,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import { captureSessionEventTargetForHost as captureSessionEventTarget } from "../auto-reply/reply/session-event-handoff.js";
import { readSessionEventTargetOperatorAuthority } from "../auto-reply/reply/session-event-target.js";
import { runWithoutSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { isMissingOwedExecRequester } from "../config/sessions/session-pending-input-value.js";
import { captureQueuedOperatorRecoverySource } from "../gateway/operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "../gateway/operator-run-recovery.js";
import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../gateway/server-methods/types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveEventSessionKeyForPolicy } from "../infra/event-session-routing.js";
import { readExecRequestOwners, withExecRequestOwners } from "../infra/exec-request-context.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import {
  resolveSystemEventQueueKey,
  withSystemEventOwner,
} from "../infra/system-event-ownership.js";
import {
  enqueueSystemEventWithReceipt,
  hasSystemEventWakeCapacity,
  SystemEventQueueFullError,
} from "../infra/system-events.js";
import { logInfo, logWarn } from "../logger.js";
import {
  bindGatewayContextResolver,
  getInProcessGatewayRequestContext,
} from "../plugins/runtime/gateway-request-scope.js";
import { isGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import {
  fold,
  owe,
  readPendingOwed,
  retireOwedOutput,
  withhold,
  type Owed,
} from "../sessions/owed.js";
import { getSessionControllerOperation } from "../sessions/session-controller.js";
import { captureReplyMessageInjectionTarget } from "../sessions/session-controller.message-injection.js";
import { steerSessionControllerOperation } from "../sessions/session-controller.steer.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { isOneShotRunSessionKey, isSubagentSessionKey } from "../sessions/session-key-utils.js";
import { resolvePendingInputEndCause } from "../sessions/user-turn-transcript-processing.js";
import { createUserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  beginNotifyOnExit,
  hasExecYieldWake,
  listChatRunningSessions,
  listYieldAwaitableExecs,
  markExitNoticeAdopted,
  markProcessAwaitedByYield,
  processSessionInstanceId,
  recordNotifyOnExitRemoval,
  settleNotifyOnExit,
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
    (target) => {
      if (oneShot && sessionsYieldAvailable) {
        session.exitWakeAfterYield = true;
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

type ExecYieldResume = { awaited: Set<ProcessSession>; exits: string[]; changed?: () => void };
const execYieldResumes = new Map<string, ExecYieldResume>();

type ExecChat = { agentId: string; sessionKey: string };
const execChatKey = (chat: ExecChat) => `${chat.agentId}\0${chat.sessionKey}`;
const sessionKind = (sessionKey: string | undefined) =>
  isIncognitoSessionKey(sessionKey) ? "incognito" : "normal";
const processChat = (session: ProcessSession) =>
  session.sessionKey && session.agentId
    ? execChatKey({ agentId: session.agentId, sessionKey: session.sessionKey })
    : undefined;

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
    const chat = processChat(session);
    if (chat) {
      execYieldResumes.get(chat)?.awaited.add(session);
    }
  }
  await Promise.all(writes);
}

export function openExecYieldResume(chat: ExecChat) {
  const key = execChatKey(chat);
  const state: ExecYieldResume = { awaited: new Set(), exits: [] };
  execYieldResumes.set(key, state);
  return {
    async next(signal?: AbortSignal): Promise<string | undefined> {
      for (;;) {
        if (state.exits.length > 0) {
          return state.exits.splice(0).join("\n\n");
        }
        if (state.awaited.size === 0 || signal?.aborted) {
          return undefined;
        }
        await new Promise<void>((resolve) => {
          state.changed = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
    [Symbol.dispose]() {
      if (execYieldResumes.get(key) === state) {
        execYieldResumes.delete(key);
      }
    },
  };
}

const EXEC_STALL_QUIET_MS = 15 * 60_000;
const execStallDeadlines = new WeakMap<ProcessSession, NodeJS.Timeout>();
const execStallNotices = new WeakMap<ProcessSession, SessionEventReceipt | null>();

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
      execStallNotices.has(session) ||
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
    execStallNotices.set(session, null);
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
        execStallNotices.set(session, notice);
        void notice.settled.then((outcome) => {
          execStallNotices.set(session, null);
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
  const chat = processChat(session);
  clearTimeout(execStallDeadlines.get(session));
  execStallDeadlines.delete(session);
  const stall = execStallNotices.get(session);
  if (stall) {
    execStallNotices.set(session, null);
    try {
      stall.cancel();
    } catch {
      logWarn("exec: could not withdraw a pending stall notice on command exit");
    }
  }
  const resume = chat ? execYieldResumes.get(chat) : undefined;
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
  const tail = session.tail;
  const output = tail.trim();
  if (
    status === "completed" &&
    session.exitCode === 0 &&
    !output &&
    session.notifyOnExitEmptySuccess !== true
  ) {
    return undefined;
  }
  const header = `Exec ${status} (${session.id.slice(0, 8)}, ${renderExecExitLabel(session)}, ${
    formatDurationCompact((session.endedAt ?? Date.now()) - session.startedAt) ?? "0s"
  })`;
  let summary = output ? `${header}:\n${output}` : `${header} with no output.`;
  if (output && session.totalOutputChars > tail.length) {
    const preview = `${header}, last ${tail.length} of ${session.totalOutputChars} output chars`;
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
  return captureQueuedOperatorRecoverySource(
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

export function wakeOwedExec(
  owed: Owed,
  options: Omit<SessionEventOptions, "agentId" | "sessionKey" | "source"> = {},
  onWake?: (cancel: () => boolean) => void,
  storedRetries?: 0 | 1,
  onCompleted?: () => void,
  startingRunId?: string,
): Promise<void> {
  const wakeAgain =
    storedRetries === 1
      ? (stored: Owed) => wakeOwedExec(stored, options, onWake, 0, onCompleted)
      : undefined;
  const handoff = startingRunId ? createDeferredCore() : undefined;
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
        execResults: owed.execResults,
      },
      "shared",
      handoff?.promise,
    );
  } catch (error) {
    const failure: SessionEventOutcome = {
      status: "failed",
      executionStarted: false,
      delivered: false,
      error: formatErrorMessage(error),
    };
    if (wakeAgain && error instanceof SystemEventQueueFullError) {
      const ready = takeSessionEventBatchRetry(owed.to.agentId, owed.to.sessionKey);
      let stopped = false;
      if (ready) {
        onWake?.(() => {
          if (stopped) {
            return false;
          }
          stopped = true;
          ready.release();
          return true;
        });
      }
      return Promise.resolve(ready?.promise)
        .then(() =>
          settleOwedExecWake(owed, failure, (pending) => {
            if (stopped) {
              return withhold(pending, "user-stop");
            }
            const queueKey = resolveSystemEventQueueKey(pending.to.sessionKey, pending.to.agentId);
            const retry = hasSystemEventWakeCapacity(queueKey)
              ? wakeAgain(pending)
              : withhold(pending, "failed");
            ready?.release();
            return retry;
          }),
        )
        .finally(() => ready?.release());
    }
    return settleOwedExecWake(owed, failure, wakeAgain);
  }
  if (startingRunId && handoff) {
    const controller = new AbortController();
    onWake?.(() => {
      controller.abort();
      return receipt.cancel();
    });
    handoff.resolve(
      controller.signal.aborted
        ? undefined
        : deliverExitToStartingRun(owed, startingRunId, receipt.cancel, controller.signal),
    );
  } else {
    onWake?.(receipt.cancel);
  }
  return receipt.settled.then((outcome) => {
    if (outcome.status === "completed") {
      onCompleted?.();
    }
    return settleOwedExecWake(owed, outcome, wakeAgain);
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
    const stored = isGatewayRestartDraining() ? undefined : await readPendingOwed(owed);
    if (!stored) {
      return;
    }
    if (outcome.status === "completed") {
      await withhold(owed, "failed", "interrupted");
    } else if (outcome.status === "failed" && wakeAgain) {
      await wakeAgain(stored);
    } else {
      await withhold(owed, outcome.status === "cancelled" ? "user-stop" : "failed");
    }
  } catch (error) {
    logWarn(
      `exec: completion ${owed.id} stays owed (${sessionKind(owed.to.sessionKey)} session; ${formatErrorMessage(error)}).`,
    );
  }
}

function startingOperation(to: Owed["to"], runId: string | undefined) {
  if (!runId) {
    return undefined;
  }
  const { agentId, storePath, sessionKey } = to;
  try {
    const operation = getSessionControllerOperation(
      sessionKey,
      captureSessionTarget({ storeScope: storePath, sessionKey, agentId }),
    );
    return operation && captureReplyMessageInjectionTarget(operation)?.runId === runId
      ? operation
      : undefined;
  } catch (error) {
    logWarn(
      `exec: completion stays queued because the starting run could not be resolved (${formatErrorMessage(error)}).`,
    );
    return undefined;
  }
}

async function deliverExitToStartingRun(
  owed: Owed,
  runId: string,
  retireWake: () => void,
  abortSignal: AbortSignal,
) {
  const { agentId, storePath, sessionKey } = owed.to;
  const keepWake = (error: unknown) =>
    logWarn(
      `exec: completion ${owed.id} stays queued for its own turn (${sessionKind(sessionKey)} session; ${formatErrorMessage(error)}).`,
    );
  const markUnsteered = async () => {
    const occurrence = owed.execResults?.[0];
    if (abortSignal.aborted || occurrence?.id !== owed.id) {
      return;
    }
    occurrence.unsteered = true;
    await fold(owed, []);
  };
  let consumed: Promise<void> | undefined;
  const settleConsumed = () =>
    (consumed ??= withhold(owed, "failed", "interrupted")
      .catch(() => withhold(owed, "failed", "interrupted"))
      .then(retireWake, keepWake));
  try {
    const operation = startingOperation(owed.to, runId);
    if (!operation) {
      await markUnsteered();
      return;
    }
    const sessionId = operation.sessionId;
    const settled = createDeferredCore();
    const steer = await steerSessionControllerOperation({
      operation,
      text: owed.text,
      abortOnUnconfirmedTranscript: false,
      options: {
        abortSignal,
        assertCurrent: () => abortSignal.throwIfAborted(),
        debounceMs: 0,
        waitForTranscriptCommit: true,
        userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
          input: {
            text: owed.text,
            idempotencyKey: `${owed.id}:starting-run`,
            provenance: { kind: "internal_system", sourceTool: "exec", runId },
          },
          target: async () => {
            const entry = await readSessionEntryReadOnlyInWorker({ ...owed.to });
            return entry?.sessionId === sessionId
              ? {
                  sessionId,
                  expectedSessionId: sessionId,
                  sessionKey,
                  sessionEntry: entry,
                  storePath,
                  agentId,
                }
              : undefined;
          },
          errorContext: "exec completion steered into its starting run",
        }),
        onExecResultConsumed: () => void settleConsumed(),
        onQueueSettled: () => settled.resolve(),
      },
    });
    if (steer.status === "rejected") {
      await markUnsteered();
    } else if (steer.status === "indeterminate") {
      await Promise.race([settled.promise, operation.ownerSettlement]);
    }
    await consumed;
  } catch (error) {
    if (!abortSignal.aborted) {
      keepWake(error);
    }
  } finally {
    consumed ??= Promise.resolve();
  }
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
      const id = `exec:${processSessionInstanceId(session)}`;
      const to = chatRef({ agentId, storePath: target.storePath, sessionKey: eventSessionKey });
      const startingRunId =
        session.resumesYieldedRun || !startingOperation(to, session.startedByRunId)
          ? undefined
          : session.startedByRunId;
      const occurrence = { id, length: eventText.length };
      const unsteered = [{ ...occurrence, unsteered: true }] as const;
      const owed: Owed = {
        id,
        to,
        execResults: startingRunId ? [occurrence] : unsteered,
        kind: "exec",
        text: eventText,
        originFacts: { operatorSource, sourceRunId: session.startedByRunId },
      };
      await runOutsideAsyncWorkScope(() =>
        runWithoutSessionActorStorage(async () => {
          const stored = await owe(owed).then(
            () => true,
            (error: unknown) => {
              logWarn(
                `exec: completion ${session.id} was not stored (${sessionKind(eventSessionKey)} session; ${formatErrorMessage(error)}); delivering it without restart recovery.`,
              );
              return false;
            },
          );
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
              admitted = await captureOwedRequesterTarget(
                owed.to,
                session.operatorSource,
                resolveGatewayContext(),
                () => target.assertCurrent?.(),
              );
            } catch (error) {
              if (!stored) {
                throw error;
              }
              await withhold(owed, resolvePendingInputEndCause(undefined, error) ?? "failed");
              return;
            }
          }
          const release =
            admitted?.release ??
            (stored ? readSessionEventTargetOperatorAuthority(target)?.retain?.() : undefined);
          if (session.resumesYieldedRun) {
            logInfo(
              `exec: delivering exit wake ${owed.id} for ${session.id} (${sessionKind(eventSessionKey)} session; yielded run ${session.yieldWaiterRunId ?? "none"}).`,
            );
          }
          const runId = stored && !session.resumesYieldedRun ? startingRunId : undefined;
          beginNotifyOnExit(session);
          void wakeOwedExec(
            runId ? owed : { ...owed, execResults: unsteered },
            {
              ...eventOptions,
              expectedTarget: admitted?.target ?? target,
            },
            (cancel) => {
              recordNotifyOnExitRemoval(session, cancel);
            },
            stored ? 1 : undefined,
            () => markExitNoticeAdopted(session),
            runId,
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
