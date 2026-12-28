import {
  execRequestAbortSignal,
  retainExecRequestProcess,
  withExecRequestOwners,
  type ExecRequestOwner,
} from "../infra/exec-request-context.js";
import { isGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { isOneShotRunSessionKey } from "../sessions/session-key-utils.js";
import { runOutsideAsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { isIncognitoSessionKey } from "../shared/incognito-session-key.js";
import type { McpTaskFollower } from "./agent-bundle-mcp-types.js";
import { createProcessSessionId } from "./bash-process-id.js";
import {
  addSession,
  appendOutput,
  createProcessSession,
  deleteSession,
  markBackgrounded,
  markCancellationRequested,
  recordsExitWakes,
  resolveProcessCleanupMs,
  settleExecSessionFinalization,
  waitForExecSession,
  type ProcessSession,
} from "./bash-process-registry.js";
import { maybeNotifyOnExit, prepareExecExitNotification } from "./bash-tools.exec-notify.js";
import {
  buildExecRuntimeErrorOutcome,
  EXEC_MANUAL_COLLECTION_FOLLOW_UP,
  describeExitWake,
  type ExecProcessOutcome,
} from "./bash-tools.exec-output.js";
import { resolveExecNotificationDefaults } from "./bash-tools.exec-request-preparation.js";
import { DEFAULT_MAX_OUTPUT, DEFAULT_PENDING_MAX_OUTPUT } from "./bash-tools.exec-runtime.js";
import { settleExecProcessExit } from "./bash-tools.exec-settlement.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { isAcceptedTurnHandoff } from "./embedded-agent-runner/run/attempt-sessions-yield.js";
import { projectMcpCallToolResult } from "./mcp-content.js";
import { redactMcpDiagnosticError } from "./mcp-error.js";
import { describeUnconfirmedMcpStop, McpTaskLostError } from "./mcp-task.js";
import { isAgentRunRestartAbortReason, readAgentRunAbortCause } from "./run-termination.js";
import { presentToolErrorResult, presentToolErrors, shortenToolStatus } from "./tool-error-text.js";
import { isToolResultValueDelivery } from "./tool-result-limits.js";
import {
  getGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "./tools/gateway-caller-context.js";

const DEFAULT_FOREGROUND_MS = 10_000;
const MAX_RESULT_CHARS = 800_000;

type McpTaskResult = Awaited<ReturnType<McpTaskFollower>>;

async function renderResult(
  result: McpTaskResult,
  session: ProcessSession,
  call: { serverName: string; toolName: string },
): Promise<string> {
  const { content } = presentToolErrorResult(
    projectMcpCallToolResult(result, { mcpServer: call.serverName }),
    { toolName: `${call.serverName}/${call.toolName}` },
  );
  const rendered = await Promise.all(
    content.map(async (block) => {
      if (block.type === "text") {
        return block.text;
      }
      const { saveMediaBuffer } = await import("../media/store.js");
      return await saveMediaBuffer(Buffer.from(block.data, "base64"), block.mimeType).then(
        (saved) => `Image: ${saved.path}`,
        () => "The job returned an image that OpenClaw could not save.",
      );
    }),
  );
  session.mcpTaskImages = rendered
    .filter((_, index) => content[index]?.type === "image")
    .join("\n");
  return rendered.join("\n");
}

export async function followMcpTask(
  defaults: ExecToolDefaults & { requestOwners?: readonly ExecRequestOwner[] },
  ...[task, call, signal]: Parameters<McpTaskFollower>
): Promise<McpTaskResult> {
  const notification = resolveExecNotificationDefaults(defaults);
  const { notifySessionKey } = notification;
  const waits =
    call.waits ||
    defaults.allowBackground === false ||
    !notifySessionKey ||
    isOneShotRunSessionKey(notifySessionKey) ||
    isIncognitoSessionKey(notifySessionKey) ||
    (await notification.resolveSubagentSession());

  const calledByScript = isToolResultValueDelivery();
  const startedAt = Date.now();
  const owners = defaults.requestOwners;
  const session: ProcessSession = createProcessSession(
    withExecRequestOwners(
      {
        id: createProcessSessionId(),
        command: `mcp ${call.serverName} ${call.toolName}`,
        title: call.label,
        mcpTask: true as const,
        scopeKey: defaults.scopeKey,
        sessionKey: notifySessionKey,
        startedByRunId: defaults.runId,
        cleanupMs: resolveProcessCleanupMs(defaults.cleanupMs),
        agentId: defaults.agentId,
        eventRouting: defaults.eventRouting,
        notifyDeliveryContext: notification.notifyDeliveryContext,
        notifyOnExit: !waits,
        notifyOnExitEmptySuccess: true,
        exitNotified: false,
        startedAt,
        maxOutputChars: DEFAULT_MAX_OUTPUT,
        pendingMaxOutputChars: DEFAULT_PENDING_MAX_OUTPUT,
        totalOutputChars: 0,
        pendingStdoutChars: 0,
        pendingStderrChars: 0,
        pendingOutputDropped: false,
        exited: false,
        truncated: false,
        backgrounded: false,
        cursorKeyMode: "normal" as const,
        processActivity: { resultSettled: false, lastOutputAtMs: startedAt },
      },
      owners,
    ),
  );
  const stopController = new AbortController();
  const operatorAuthority = getGatewayToolCallerIdentity()?.operatorAuthority;
  const releaseOperatorAuthority = operatorAuthority?.retain?.();
  withoutGatewayToolCallerIdentity(() => addSession(session));
  const settlement = waitForExecSession(session);
  session.adopted = {
    async stop() {
      markCancellationRequested(session);
      stopController.abort();
      await settlement;
      return session.cleanupUncertain
        ? { status: "uncertain", reason: "the MCP server did not confirm that the job stopped" }
        : { status: "stopped" };
    },
  };
  const restarting = createDeferredCore();
  retainExecRequestProcess(owners, settlement, restarting.promise);
  void settlement.then(() => restarting.resolve());
  const requestSignal = execRequestAbortSignal(owners);
  const onRequestAbort = () => {
    if (isAgentRunRestartAbortReason(requestSignal?.reason)) {
      restarting.resolve();
      return;
    }
    session.requestCancelled = true;
    void session.adopted!.stop();
  };
  requestSignal?.addEventListener("abort", onRequestAbort, { once: true });
  const onAccessLost = () => void session.adopted!.stop();
  operatorAuthority?.signal?.addEventListener("abort", onAccessLost, { once: true });

  const leaveToRestartNotice = () => {
    deleteSession(session.id);
    settleExecSessionFinalization(session);
  };
  const finish = async (outcome: ExecProcessOutcome) => {
    if (
      (!session.cancellationRequested && isAgentRunRestartAbortReason(requestSignal?.reason)) ||
      (session.backgrounded && isGatewayRestartDraining() && !recordsExitWakes())
    ) {
      leaveToRestartNotice();
      return;
    }
    session.finalizing = true;
    await settleExecProcessExit({
      session,
      outcome,
      notifyOnExit: (settled, status) => maybeNotifyOnExit(settled, status, false),
      failureOutcome: (error) =>
        buildExecRuntimeErrorOutcome({
          error,
          aggregated: session.aggregated,
          durationMs: Date.now() - startedAt,
        }),
    });
  };
  const failure = (message: string, exitReason?: "manual-cancel"): ExecProcessOutcome => {
    appendOutput(session, "stderr", `${message}\n`);
    return {
      ...buildExecRuntimeErrorOutcome({
        error: message,
        aggregated: session.aggregated,
        durationMs: Date.now() - startedAt,
      }),
      exitReason,
    };
  };
  let finalStatus: string | undefined;
  const describeFailure = (reason: string) =>
    presentToolErrors(
      { toolName: `${call.serverName}/${call.toolName}` },
      finalStatus ? [finalStatus, reason] : [reason],
    );
  const settled = createDeferredCore<McpTaskResult>();
  void settled.promise.catch(() => undefined);
  await prepareExecExitNotification(
    session,
    false,
    defaults.sessionsYieldAvailabilityRef?.value === true,
    defaults.sessionKey,
  );
  const complete = async (result: McpTaskResult) => {
    const reported =
      result.isError && finalStatus
        ? {
            ...result,
            content: [
              { type: "text" as const, text: shortenToolStatus(finalStatus) },
              ...result.content,
            ],
          }
        : result;
    const text = session.backgrounded ? await renderResult(reported, session, call) : "";
    session.maxOutputChars += Math.min(text.length, MAX_RESULT_CHARS);
    if (result.isError) {
      await finish(failure(text));
      return;
    }
    if (finalStatus) {
      appendOutput(session, "stdout", `${finalStatus}\n`);
    }
    appendOutput(session, "stdout", `\n${text}`);
    await finish({
      status: "completed",
      exitCode: 0,
      exitSignal: null,
      durationMs: Date.now() - startedAt,
      aggregated: session.aggregated,
      timedOut: false,
    });
  };
  const follow = async () => {
    const releaseLease = call.acquireLease();
    try {
      const result = await task.settle({
        signal: stopController.signal,
        onStatus: (message, status) => {
          if (status !== undefined && status !== "working") {
            finalStatus = message;
          } else {
            appendOutput(session, "stdout", `${message}\n`);
          }
        },
      });
      if (!session.backgrounded) {
        settled.resolve(result);
      }
      await complete(result);
      settled.resolve(result);
    } catch (error) {
      settled.reject(error);
      if (stopController.signal.aborted) {
        let result: McpTaskResult | undefined;
        try {
          result = await task.cancel();
        } catch (cancelError) {
          session.cleanupUncertain = true;
          await finish(failure(describeFailure(describeUnconfirmedMcpStop(cancelError))));
          return;
        }
        if (
          result &&
          !operatorAuthority?.signal?.aborted &&
          readAgentRunAbortCause(requestSignal?.reason) !== "authority-revoked"
        ) {
          session.notifyOnExit = false;
          await complete(result);
        } else {
          await finish(
            failure("The MCP server confirmed that the job is no longer running.", "manual-cancel"),
          );
        }
      } else if (error instanceof McpTaskLostError && isGatewayRestartDraining()) {
        leaveToRestartNotice();
      } else {
        await finish(failure(describeFailure(redactMcpDiagnosticError(error))));
      }
    } finally {
      requestSignal?.removeEventListener("abort", onRequestAbort);
      operatorAuthority?.signal?.removeEventListener("abort", onAccessLost);
      releaseOperatorAuthority?.();
      releaseLease();
    }
  };
  void (waits ? follow() : runInDetachedAsyncContext(() => runOutsideAsyncWorkScope(follow)));
  if (requestSignal?.aborted) {
    onRequestAbort();
  }
  if (operatorAuthority?.signal?.aborted) {
    onAccessLost();
  }

  const yielded = createDeferredCore<McpTaskResult>();
  const yieldToBackground = () => {
    markBackgrounded(session);
    const exitWake = describeExitWake(session);
    const notice = [
      `The MCP server is still working on this call; it now runs in the background as session ${session.id}.`,
      exitWake ? `${exitWake} now.` : EXEC_MANUAL_COLLECTION_FOLLOW_UP,
      "Do not call the tool again for the same result.",
      "Use process poll, log or kill with that session to check on it or cancel it.",
    ].join(" ");
    if (calledByScript) {
      yielded.reject(new Error(notice));
    } else {
      yielded.resolve({ content: [{ type: "text", text: notice }] });
    }
  };
  const timer = waits
    ? undefined
    : setTimeout(yieldToBackground, defaults.backgroundMs ?? DEFAULT_FOREGROUND_MS);
  const onAbort = () => {
    if (!waits && isAcceptedTurnHandoff(signal?.reason)) {
      yieldToBackground();
      return;
    }
    void session.adopted!.stop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) {
    onAbort();
  }
  try {
    return await Promise.race([settled.promise, yielded.promise]);
  } catch (error) {
    if (signal?.aborted) {
      await settlement;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
