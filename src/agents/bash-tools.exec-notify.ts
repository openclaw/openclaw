import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { captureExecExitDelivery } from "../auto-reply/reply/exec-exit-delivery.js";
import type {
  SessionEventOutcome,
  SessionEventTarget,
  YieldedSourceReply,
} from "../auto-reply/reply/session-event-contract.js";
import {
  captureSessionEventTargetForHost as captureSessionEventTarget,
  enqueueSessionEventForHost as enqueueSessionEvent,
} from "../auto-reply/reply/session-event-handoff.js";
import {
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetProducingRunModel,
  readSessionEventTargetTurnSender,
  renewSessionEventTargetForHost,
} from "../auto-reply/reply/session-event-target.js";
import { runWithoutSessionActorStorage } from "../config/sessions/session-actor-storage-binding.js";
import type { SessionPendingInputEndCause } from "../config/sessions/session-pending-input-end-cause.types.js";
import { isMissingOwedExecRequester } from "../config/sessions/session-pending-input-value.js";
import { browserChannelGuard } from "../gateway/openclaw-id/tunnel-principal.js";
import { captureOrdinaryOperatorRecoverySource } from "../gateway/operator-run-recovery-source.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  restoreScheduledAutomationOperator,
} from "../gateway/operator-run-recovery.js";
import type {
  GatewayContextResolver,
  GatewayRequestContext,
} from "../gateway/server-methods/types.js";
import { isAbortError } from "../infra/abort-signal.js";
import { cronRunAcceptance } from "../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import { sleepWithAbort } from "../infra/backoff.js";
import { runWithChildDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveEventSessionKeyForPolicy } from "../infra/event-session-routing.js";
import {
  execRequestAbortSignal,
  hasUnansweredUserReplyExecRequestOwner,
  readExecRequestOwners,
  setExecRequestOwnersUnansweredUserReply,
  withExecRequestOwners,
} from "../infra/exec-request-context.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import {
  GatewayOperatorAccessUnavailableError,
  isOperatorAuthorityUnavailable,
} from "../infra/operator-authority-error.js";
import { withSystemEventOwner } from "../infra/system-event-ownership.js";
import {
  enqueueSystemEventWithReceipt,
  SystemEventQueueFullError,
} from "../infra/system-events.js";
import { logInfo, logWarn } from "../logger.js";
import {
  bindGatewayContextResolver,
  getGatewayContextResolver,
  getInProcessGatewayRequestContext,
  getPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../routing/session-key.js";
import { wrapExternalContent } from "../security/external-content.js";
import { chatRef, type ChatRef } from "../sessions/chat-ref.js";
import { owe, retireOwedOutput, withhold, type Owed } from "../sessions/owed.js";
import {
  isCronRunSessionKey,
  isOneShotRunSessionKey,
  isSubagentSessionKey,
} from "../sessions/session-key-utils.js";
import { captureSourcePolicy } from "../sessions/source-policy.js";
import {
  resolvePendingInputEndCause,
  resolveStoppedResultEndCause,
} from "../sessions/user-turn-transcript-processing.js";
import { enqueueOwedTurn, openAdmissions, wakeForOwed, type OwedWake } from "../sessions/wake.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import {
  beginNotifyOnExit,
  getExecYieldResume,
  hasExecYieldWake,
  listChatRunningSessions,
  listYieldAwaitableExecs,
  markExitNoticeAdopted,
  markProcessAwaitedByYield,
  processSessionInstanceId,
  recordNotifyOnExitRemoval,
  releaseExitWait,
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
import { captureOperatorModelPolicySnapshot } from "./operator-model-policy.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

export { hasExecYieldWake, listChatRunningSessions, listYieldAwaitableExecs };

export function prepareExecExitNotification(
  session: ProcessSession,
  subagentSession: boolean,
  sessionsYieldAvailable: boolean,
  runtimePolicySessionKey?: string,
  replyOnExit = false,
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
      if (replyOnExit) {
        session.replyOnExit = true;
      }
      session.execDelivery = captureExecExitDelivery(
        target,
        session.notifyDeliveryContext,
        replyOnExit,
        hiddenSubagent || session.mcpTask === true,
      );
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
    const continues = runId ? getAgentRunContext(runId)?.resumesRunId : undefined;
    if (
      runId &&
      (!session.resumeOwnerRunId || (continues && [session.resumeOwnerRunId].includes(continues)))
    ) {
      session.resumeOwnerRunId = runId;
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
      session.resumesYieldedRun === false ||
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
  const owners = notificationOwners(session);
  let answerOwed = false;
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
              deliver: session.execDelivery ? false : undefined,
              sourceTurnId: id,
              sourceRunId: session.startedByRunId,
              deliveryContext: session.notifyDeliveryContext,
              expectedTarget: target,
            },
            owners,
          ),
        );
        session.stallNotice = notice;
        void notice.accepted.then(() => {
          answerOwed = hasUnansweredUserReplyExecRequestOwner(owners);
        });
        void notice.settled.then((outcome) => {
          session.stallNotice = null;
          if (answerOwed && session.resumesYieldedRun) {
            setExecRequestOwnersUnansweredUserReply(owners, true);
          }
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
  resolveGatewayContext: GatewayContextResolver = getPluginRuntimeGatewayRequestScope()
    ?.resolveGatewayContext ?? getInProcessGatewayRequestContext,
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
  if (session.mcpTask && session.exitReason === "spawn-error") {
    return session.tail.trim();
  }
  const duration =
    formatDurationCompact((session.endedAt ?? Date.now()) - session.startedAt) ?? "0s";
  const header = session.mcpTask
    ? `MCP job ${status === "completed" ? "finished" : "did not return a result"} (${session.id}, ${duration})`
    : `Exec ${status} (${session.id}, ${renderExecExitLabel(session)}, ${duration})`;
  const imageLines = new Set(session.mcpTaskImages?.split("\n"));
  const textLines = session.mcpTaskImages
    ? session.aggregated.split("\n").filter((line) => !imageLines.has(line))
    : [];
  const text = textLines.join("\n").trimEnd();
  const recent = text ? tail(text) : session.tail;
  const imageChars = text ? session.aggregated.length - text.length : 0;
  const present = (value: string) =>
    value && session.mcpTask ? wrapExternalContent(value, { source: "api" }) : value;
  const output = present(recent.trim());
  let summary = output ? `${header}:\n${output}` : `${header} with no output.`;
  if (!output && session.hasNonWhitespaceOutput) {
    const earlier = present(tail(session.aggregated.trimEnd()).trimStart());
    const log = session.outputFile
      ? renderExecOutputFile(session.outputFile)
      : renderExecDroppedOutputNote(session).trimEnd() || "Use process log for the full output.";
    summary = [header, earlier, log].filter(Boolean).join("\n");
  } else if (output && session.totalOutputChars - imageChars > recent.length) {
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
  if (session.mcpTaskImages) {
    summary = `${summary}\n${session.mcpTaskImages}`;
  }
  return appendExecTimeoutRetryGuidance(summary, session.exitReason);
}

/** Who asked for a command: from its completion target, or from the tool call when it has none. */
export function captureExecSource(target: SessionEventTarget | undefined) {
  return {
    operatorSource: captureOrdinaryOperatorRecoverySource(
      target
        ? readSessionEventTargetOperatorAuthority(target)
        : getGatewayToolCallerIdentity()?.operatorAuthority,
    ),
    sourcePolicy: target && captureSourcePolicy(target, readSessionEventTargetTurnSender(target)),
  };
}

type Requester = ReturnType<typeof readSessionEventTargetOperatorAuthority>;

function equalRightsKey(
  admitted: SessionEventTarget,
  startedWith: NonNullable<Requester>,
  sourcePolicy: unknown,
) {
  const authority = readSessionEventTargetOperatorAuthority(admitted);
  const source = captureOrdinaryOperatorRecoverySource(authority);
  const models = captureOperatorModelPolicySnapshot(authority?.modelPolicy);
  if (
    !authority ||
    !source ||
    source.kind === "unavailable" ||
    (authority.modelPolicy && !models) ||
    (authority.openclawIdPrincipal && browserChannelGuard(authority.openclawIdPrincipal)) ||
    authority.participationCeiling ||
    authority.signal ||
    authority.ingress ||
    authority.originStartGrant
  ) {
    return undefined;
  }
  return JSON.stringify([
    source,
    authority.profileId,
    authority.canonicalIdentity,
    models,
    startedWith.grant,
    authority.grant,
    authority.scopes,
    authority.gatewayAccessGrant,
    authority.rolePolicy,
    authority.roleOnly,
    authority.device,
    authority.deviceScopeCeiling,
    authority.authPolicy,
    authority.sharedGeneration,
    authority.openclawIdPrincipal,
    authority.openclawIdDeviceId,
    authority.clientId,
    sourcePolicy,
  ]);
}

/** Returns nothing once the permission has ended. */
function holdRequester(requester: Requester) {
  try {
    return requester?.retain?.();
  } catch {
    return undefined;
  }
}

export async function captureOwedRequesterTarget(
  to: ChatRef,
  saved: { operatorSource?: unknown; sourcePolicy?: unknown } | undefined,
  context: GatewayRequestContext | undefined,
  assertCurrent: () => void,
  requester?: Requester,
): Promise<{ target: SessionEventTarget; release: () => void }> {
  if (!context) {
    throw new GatewayOperatorAccessUnavailableError();
  }
  // Load Gateway sharing policy only for owed wakes, before taking custody of the admission.
  const { prepareSessionPrincipalRunAuthority } =
    await import("../gateway/session-sharing-authorization-async.js");
  const scheduled = requester?.originStartGrant === "operator.cron";
  const restore = scheduled
    ? restoreScheduledAutomationOperator
    : restoreGatewayQueuedOperatorRecovery;
  const releaseHeld = holdRequester(requester);
  const checked = await restore({
    agentId: to.agentId,
    context,
    source: releaseHeld ? { kind: "unavailable", reason: "no-source" } : saved?.operatorSource,
    liveAuthority: releaseHeld || !requester?.retain ? requester : undefined,
    held: releaseHeld !== undefined,
    assertCurrent,
  }).catch((error: unknown) => {
    releaseHeld?.();
    throw error;
  });
  const admitted = {
    authority: checked.authority,
    release: () => {
      releaseHeld?.();
      checked.release();
    },
  };
  const authorized = scheduled
    ? { ...admitted, assertCurrent }
    : await prepareSessionPrincipalRunAuthority({
        ...to,
        profileId: admitted.authority.profileId,
        preserveRecordedSource: true,
        retainForRun: true,
        participationCeiling: admitted.authority.participationCeiling,
        restored: admitted,
        context,
        assertCurrent,
      });
  try {
    const target = await captureSessionEventTarget(to.agentId, to.sessionKey, {
      operatorAuthority: authorized.authority,
      assertCurrent: authorized.assertCurrent,
      restored: { policy: saved?.sourcePolicy },
    });
    bindGatewayContextResolver(target, context.resolveGatewayContext);
    return { target, release: authorized.release };
  } catch (error) {
    authorized.release();
    throw error;
  }
}

const CRON_RETRY_MS = 1_000;

/**
 * One attempt, right now. For a result that could not be saved, and for a cron run: its chat ends
 * with the run, so there is no later turn to wait for. A saved cron result does try again while the
 * chat's queue is full or its turn is refused for now; the end of the run or a Stop ends that. The
 * command itself never waits: the receipt is returned after the first attempt. Every attempt checks
 * permission. Either result tries again while that check isn't possible.
 */
async function deliverOnce({ owed, admit, options, diagnosticTrace }: OwedWake, stored: boolean) {
  // Does nothing when the turn read the result or the result was never saved.
  const endUnread = (cause: SessionPendingInputEndCause) =>
    withhold(owed, cause).catch((error: unknown) =>
      logWarn(`exec: completion ${owed.id} stays owed (${formatErrorMessage(error)}).`),
    );
  // A Stop is a plain abort. A restart, lost access or the end of the run names its own cause.
  const endCause = (error: unknown) => {
    const cause = resolvePendingInputEndCause(undefined, error) ?? "failed";
    return cause === "failed" && isAbortError(error)
      ? (resolveStoppedResultEndCause(error) ?? "user-stop")
      : cause;
  };
  const withdrawn = new AbortController();
  const stopped = execRequestAbortSignal(readExecRequestOwners(options ?? {}), withdrawn.signal);
  let admissions = openAdmissions();
  /** Returns nothing while permission can't be checked or the chat's queue is full. */
  const attempt = async () => {
    admissions.release();
    admissions = openAdmissions();
    try {
      const target = await admissions.admit(admit);
      stopped?.throwIfAborted();
      return enqueueOwedTurn({ owed, options }, target, stored);
    } catch (error) {
      const queueFull = stored && error instanceof SystemEventQueueFullError;
      if (!queueFull && !isOperatorAuthorityUnavailable(error)) {
        throw error;
      }
      return undefined;
    }
  };
  const enqueue = () => runWithChildDiagnosticTraceContext(diagnosticTrace, attempt);
  let receipt: Awaited<ReturnType<typeof enqueue>>;
  try {
    receipt = await enqueue();
  } catch (error) {
    admissions.release();
    await endUnread(endCause(error));
    throw error;
  }
  const refusedForNow = (outcome: SessionEventOutcome) =>
    stored && outcome.retryable === true && !outcome.executionStarted;
  const deliver = async () => {
    let outcome = await receipt?.settled;
    while (!outcome || refusedForNow(outcome)) {
      receipt = undefined;
      await sleepWithAbort(CRON_RETRY_MS, stopped, { ref: false }).catch(() => {});
      stopped?.throwIfAborted();
      cronRunAcceptance(owed.to.sessionKey, undefined);
      receipt = await enqueue();
      outcome = await receipt?.settled;
    }
    if (outcome.status === "failed") {
      logWarn(
        `exec: completion delivery failed (${sessionKind(owed.to.sessionKey)} session; ${outcome.error}); inspect the process result.`,
      );
    }
    await endUnread(outcome.status === "cancelled" ? "user-stop" : "failed");
    return outcome.status === "completed";
  };
  const settled = deliver()
    .catch(async (error: unknown) => {
      const cause = endCause(error);
      if (cause !== "user-stop") {
        logWarn(
          `exec: completion was not admitted (${sessionKind(owed.to.sessionKey)} session; ${formatErrorMessage(error)}); inspect the result with process log.`,
        );
      }
      await endUnread(cause);
      return false;
    })
    .finally(() => admissions.release());
  const withdraw = () => {
    withdrawn.abort();
    return receipt ? receipt.cancel() : true;
  };
  return { withdraw, settled };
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
      ...(session.resumesYieldedRun && session.resumeOwnerRunId
        ? { resumesRunId: session.resumeOwnerRunId }
        : {}),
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
      const captured = captureExecSource(target);
      const operatorSource =
        session.operatorSource ??
        captured.operatorSource ??
        ({
          kind: "unavailable",
          reason: "no-source",
        } as const);
      const launch = session.execDelivery;
      const execDelivery =
        launch && session.exitReason === "spawn-error" ? { visibility: launch.visibility } : launch;
      const owed: Owed = {
        id: `exec:${processSessionInstanceId(session)}`,
        to: chatRef({ agentId, storePath: target.storePath, sessionKey: eventSessionKey }),
        kind: "exec",
        text: eventText,
        restartTraceparent: session.restartTraceparent,
        originFacts: {
          operatorSource,
          sourcePolicy: session.sourcePolicy ?? captured.sourcePolicy,
          sourceRunId: session.startedByRunId,
          execDelivery,
          mcpTask: session.mcpTask,
        },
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
          if (session.resumesYieldedRun) {
            logInfo(
              `exec: delivering exit wake ${owed.id} for ${session.id} (${sessionKind(eventSessionKey)} session; yielded run ${session.yieldWaiterRunId ?? "none"}).`,
            );
          }
          const { operatorSource: savedSource } = session;
          const authority = readSessionEventTargetOperatorAuthority(target);
          const neverHadSource = !authority?.retain && isMissingOwedExecRequester(operatorSource);
          const findGateway = () =>
            resolveGatewayContext() ?? getGatewayContextResolver(target)?.();
          const gateway = findGateway();
          const admitRequester = (
            source: unknown,
            assertCurrent = () => {},
            requester?: typeof authority,
          ) =>
            captureOwedRequesterTarget(
              owed.to,
              { operatorSource: source, sourcePolicy: session.sourcePolicy },
              gateway ?? findGateway(),
              assertCurrent,
              requester,
            );
          const sourceReplies = new Set<YieldedSourceReply>();
          const wake: OwedWake = {
            owed,
            diagnosticTrace: session.diagnosticTrace,
            sessionId: target.sessionId,
            requester: JSON.stringify(operatorSource),
            model: readSessionEventTargetProducingRunModel(target),
            admit: savedSource
              ? () => admitRequester(savedSource, () => target.assertCurrent?.())
              : async (share) => {
                  if (!authority || neverHadSource) {
                    return { target };
                  }
                  const own = await share(authority, () =>
                    admitRequester(operatorSource, undefined, authority),
                  );
                  const rights = equalRightsKey(own.target, authority, session.sourcePolicy);
                  const first = rights
                    ? await share(rights, async () => ({ target: own.target }))
                    : own;
                  return { target: renewSessionEventTargetForHost(target, first.target) };
                },
            options: {
              ...eventOptions,
              readYieldedSourceReplies: () => {
                session.yieldedSourceReplies?.forEach((reply) => sourceReplies.add(reply));
                return sourceReplies;
              },
              peekYieldedSourceReplies: () => new Set(session.yieldedSourceReplies ?? []),
            },
            onStartFailed: () => releaseExitWait(session),
          };
          const release = holdRequester(authority);
          session.exitNoticeStored = stored;
          beginNotifyOnExit(session);
          const settle = () => {
            settleNotifyOnExit(session);
            release?.();
          };
          try {
            const { withdraw, settled } =
              stored && !isCronRunSessionKey(eventSessionKey)
                ? wakeForOwed(wake)
                : await deliverOnce(wake, stored);
            recordNotifyOnExitRemoval(session, withdraw);
            void settled
              .then((read) => {
                if (read) {
                  markExitNoticeAdopted(session);
                }
              })
              .finally(settle);
          } catch (error) {
            settle();
            throw error;
          }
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
