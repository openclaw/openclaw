import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Static } from "typebox";
import {
  acknowledgeInternalToolResult,
  attachInternalToolResultAcknowledgement,
  attachInternalToolResultContentSource,
} from "../../packages/agent-core/src/internal-hooks.js";
import { getAgentToolExecutionContext } from "../../packages/agent-core/src/tool-execution-context.js";
import { ToolInterruptedByUser } from "../../packages/agent-core/src/tool-interruption.js";
import { createAbortError as createNamedAbortError } from "../infra/abort-signal.js";
import { formatDurationCompact } from "../infra/format-time/format-duration.ts";
import { getDiagnosticSessionState } from "../logging/diagnostic-session-state.js";
import type { ManagedRunStdin } from "../process/supervisor/types.js";
import type { SessionControllerWatchdogAttempt } from "../sessions/session-controller.watchdog.types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { cancelBackgroundExecSession, isConfirmedRequestedStop } from "./bash-process-control.js";
import { missingProcessMessage } from "./bash-process-id.js";
import {
  acknowledgeNotifyOnExitFrom,
  type ProcessSession,
  compareProcessSessionStartOrder,
  deleteSession,
  getFinishedSession,
  getSession,
  listFinishedSessions,
  listRunJobs,
  releaseRunJob,
  listRunningSessions,
  prepareSessionPoll,
  waitForExecSession,
  waitForSessionPoll,
} from "./bash-process-registry.js";
import { createProcessToolScope } from "./bash-process-scope.js";
import { describeProcessTool } from "./bash-tools.descriptions.js";
import {
  EXEC_MANUAL_COLLECTION_FOLLOW_UP,
  renderExecDroppedOutputNote,
  appendExecTimeoutRetryGuidance,
  describeExitWake,
  hasExitWake,
  renderExecExitLabel,
} from "./bash-tools.exec-output.js";
import { PROCESS_ACTION_GUIDANCE, PROCESS_TOOL_ACTIONS } from "./bash-tools.process-actions.js";
import {
  getProcessPollDelivery,
  markProcessControl,
  markProcessControlError,
  markProcessOutput,
} from "./bash-tools.process-output.js";
import { ProcessToolOutputSchema } from "./bash-tools.process-schema.js";
import {
  isProcessObservationAction,
  PROCESS_OBSERVATION_REPEATABLE,
  processSchema,
} from "./bash-tools.schemas.js";
import {
  clampWithDefault,
  deriveSessionName,
  formatProcessListLabel,
  readEnvInt,
  sliceLogLines,
} from "./bash-tools.shared.js";
import { recordCommandPoll, resetCommandPollCount } from "./command-poll-backoff.js";
import { encodeKeySequence, encodePaste, hasCursorModeSensitiveKeys } from "./pty-keys.js";
import type { AgentToolResult } from "./runtime/index.js";
import { markShellPollResult } from "./shell-call-receipt.js";
import { PROCESS_TOOL_DISPLAY_SUMMARY } from "./tool-description-presets.js";
import { waitForInFlightExecWorkIdle } from "./tool-search-scheduling.js";
import { ToolInputError, type AgentToolWithMeta } from "./tools/common.js";
import { failText, textResult } from "./tools/tool-results.js";

export type ProcessToolDefaults = {
  readOnly?: boolean;
  includeAncestors?: boolean;
  hasCronTool?: boolean;
  inputWaitIdleMs?: number;
  scopeKey?: string;
  sessionKey?: string;
  agentId?: string;
  sessionStore?: string;
  sandboxContainerName?: string;
};

const DEFAULT_LOG_TAIL_LINES = 200;
const DEFAULT_INPUT_WAIT_IDLE_MS = 15_000;
const MIN_INPUT_WAIT_IDLE_MS = 1_000;
const MAX_INPUT_WAIT_IDLE_MS = 10 * 60 * 1000;
type ProcessToolAction = (typeof PROCESS_TOOL_ACTIONS)[number];
const pollScopeByAssistantMessage = new WeakMap<object, object>();

function currentPollScope(): object | undefined {
  const assistantMessage = getAgentToolExecutionContext()?.assistantMessage;
  if (!assistantMessage) {
    return getProcessPollDelivery();
  }
  const existing = pollScopeByAssistantMessage.get(assistantMessage);
  if (existing) {
    return existing;
  }
  const scope = {};
  pollScopeByAssistantMessage.set(assistantMessage, scope);
  return scope;
}

function resolveLogSliceWindow(offset?: number, limit?: number) {
  const usingDefaultTail = offset === undefined && limit === undefined;
  const effectiveLimit =
    typeof limit === "number" && Number.isFinite(limit)
      ? Math.max(1, Math.floor(limit))
      : usingDefaultTail
        ? DEFAULT_LOG_TAIL_LINES
        : undefined;
  return { effectiveOffset: offset, effectiveLimit, usingDefaultTail };
}

function defaultTailNote(totalLines: number, usingDefaultTail: boolean) {
  if (!usingDefaultTail || totalLines <= DEFAULT_LOG_TAIL_LINES) {
    return "";
  }
  return `\n\n[showing last ${DEFAULT_LOG_TAIL_LINES} of ${totalLines} lines; pass offset/limit to page]`;
}

const MAX_POLL_WAIT_MS = 30_000;

function isWritableStdin(stdin: ManagedRunStdin | undefined): stdin is ManagedRunStdin {
  if (!stdin || stdin.destroyed) {
    return false;
  }
  if (stdin.writable === false || stdin.writableEnded === true || stdin.writableFinished === true) {
    return false;
  }
  return true;
}

async function writeProcessStdin(stdin: ManagedRunStdin, data: string | Buffer) {
  try {
    await new Promise<void>((resolve, reject) => {
      stdin.write(data, (err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    });
  } catch (error) {
    throw markProcessControlError(error);
  }
}

function resolvePollWaitMs(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.min(MAX_POLL_WAIT_MS, Math.floor(value)));
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) {
      return Math.max(0, Math.min(MAX_POLL_WAIT_MS, parsed));
    }
  }
  return 0;
}

function recordPollRetrySuggestion(
  sessionId: string,
  hasNewOutput: boolean,
): ReturnType<typeof recordCommandPoll> | undefined {
  try {
    const sessionState = getDiagnosticSessionState({ sessionId });
    return recordCommandPoll(sessionState, sessionId, hasNewOutput);
  } catch {
    return undefined;
  }
}

function resetPollRetrySuggestion(sessionId: string): void {
  try {
    const sessionState = getDiagnosticSessionState({ sessionId });
    resetCommandPollCount(sessionState, sessionId);
  } catch {}
}

function processStatus(session: ProcessSession) {
  return isConfirmedRequestedStop(session) ? "completed" : (session.terminalStatus ?? "running");
}

function finishedSessionDetails(sessionId: string, finished: ProcessSession) {
  return {
    status:
      finished.terminalStatus === "completed" || isConfirmedRequestedStop(finished)
        ? "completed"
        : "failed",
    sessionId,
    exitCode: finished.exitCode ?? undefined,
    ...(finished.exitSignal != null ? { exitSignal: finished.exitSignal } : {}),
    ...(finished.exitReason
      ? {
          exitReason: finished.exitReason,
          timedOut:
            finished.exitReason === "overall-timeout" ||
            finished.exitReason === "no-output-timeout",
        }
      : {}),
    ...(finished.noOutputTimedOut !== undefined
      ? { noOutputTimedOut: finished.noOutputTimedOut }
      : {}),
    ...(finished.finalizationFailed ? { finalizationFailed: true } : {}),
    name: deriveSessionName(finished.command),
  };
}

function finishedSessionText(finished: ProcessSession): string {
  if (finished.exitReason === "memory-limit") {
    return "Process killed for exceeding its host memory bound. Reduce concurrency or input size, or split the work.";
  }
  if (isConfirmedRequestedStop(finished)) {
    return `Process stopped by request (${renderExecExitLabel(finished)}).`;
  }
  return (
    `Process exited with ${renderExecExitLabel(finished)}.` +
    (finished.finalizationFailed ? " Cleanup failed; use process log for details." : "")
  );
}

export function collectFinishedProcess(
  finished: ProcessSession,
  reader: Pick<ProcessToolDefaults, "agentId" | "sessionKey"> | undefined,
  pollScope = currentPollScope(),
) {
  const { text, details, acknowledge } = prepareFinishedProcess(finished, reader, pollScope);
  return { text, details, acknowledge };
}

function prepareFinishedProcess(
  finished: ProcessSession,
  reader: Pick<ProcessToolDefaults, "agentId" | "sessionKey"> | undefined,
  pollScope = currentPollScope(),
) {
  resetPollRetrySuggestion(finished.id);
  const delivery = prepareSessionPoll(finished, pollScope);
  const { output: unreadOutput, outputDropped } = delivery;
  const output = unreadOutput.trim();
  const retainedOutputNote = outputDropped
    ? getFinishedSession(finished.id) === finished
      ? "[earlier output is omitted from this poll; use action=log with offset and limit to inspect retained output]\n\n"
      : "[earlier output is omitted from this poll; omitted output is no longer available through action=log]\n\n"
    : "";
  const prefix = renderExecDroppedOutputNote(finished) + retainedOutputNote;
  const text = appendExecTimeoutRetryGuidance(
    prefix + (output || "(no new output)") + `\n\n${finishedSessionText(finished)}`,
    finished.exitReason,
  );
  return {
    text,
    segment: { prefix, output },
    details: finishedSessionDetails(finished.id, finished),
    acknowledge: () => {
      delivery.acknowledge();
      acknowledgeNotifyOnExitFrom(finished, reader);
    },
  };
}

export async function awaitRunJob(
  scopeKey: string,
  params: {
    signal?: AbortSignal;
    watchdogAttempt?: SessionControllerWatchdogAttempt;
    reader?: Pick<ProcessToolDefaults, "agentId" | "sessionKey">;
  } = {},
) {
  const { signal } = params;
  const exited = () =>
    listRunJobs(scopeKey).filter((session) => session.exited && !session.finalizing);
  if (!signal?.aborted) {
    const wait = params.watchdogAttempt?.beginWait({
      kind: "runtime_owned",
      isCurrent: () => signal?.aborted !== true,
    });
    const aborted = createDeferredCore();
    const onAbort = () => aborted.resolve();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([aborted.promise, waitForInFlightExecWorkIdle()]);
      const running = listRunJobs(scopeKey).filter(
        (session) => !session.exited || session.finalizing,
      );
      if (exited().length === 0 && running.length > 0 && !signal?.aborted) {
        for (const session of running) {
          if (!session.exited && isWritableStdin(session.stdin)) {
            session.stdin.end();
          }
        }
        await Promise.race([aborted.promise, ...running.map(waitForExecSession)]);
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      wait?.close();
    }
  }
  const [session] = signal?.aborted ? [] : exited();
  if (!session) {
    return undefined;
  }
  const result = finishedProcessResult(session, params.reader, {});
  return {
    id: session.id,
    status: finishedSessionText(session),
    result,
    acknowledge: () => {
      acknowledgeInternalToolResult(result);
      releaseRunJob(session);
    },
  };
}

function processFailure(text: string) {
  return markProcessControl(failText(text));
}

function processControlText(text: string, details: object) {
  return markProcessControl(textResult(text, details));
}

function processOutputResult(
  session: Pick<ProcessSession, "mcpTask"> | undefined,
  text: string,
  details: Record<string, unknown>,
  segment?: { prefix: string; output: string },
): AgentToolResult<unknown> {
  if (segment) {
    markProcessOutput(details, text, segment.prefix, segment.output, "");
  }
  const result = textResult(text, details);
  return session?.mcpTask ? attachInternalToolResultContentSource(result, "network") : result;
}

function finishedProcessResult(
  finished: ProcessSession,
  reader: Pick<ProcessToolDefaults, "agentId" | "sessionKey"> | undefined,
  pollScope: object | undefined,
): AgentToolResult<unknown> {
  const { text, details, acknowledge, segment } = prepareFinishedProcess(
    finished,
    reader,
    pollScope,
  );
  return attachInternalToolResultAcknowledgement(
    processOutputResult(
      finished,
      text,
      {
        ...details,
        output: text,
        aggregated: finished.aggregated,
      },
      segment,
    ),
    acknowledge,
  );
}

function finishedPollResult(
  finished: ProcessSession,
  pollScope: object | undefined,
  pollCallId: string,
  reader: ProcessToolDefaults | undefined,
): AgentToolResult<unknown> {
  return markShellPollResult(
    finishedProcessResult(finished, reader, pollScope),
    finished,
    pollCallId,
  );
}

function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  return createNamedAbortError(typeof reason === "string" ? reason : "Aborted");
}

function assertSupportedProcessParams(args: unknown): void {
  if (isRecord(args) && Object.hasOwn(args, "timeoutMs")) {
    throw new ToolInputError('process parameter "timeoutMs" is unsupported; use "timeout" instead');
  }
}

async function findProcessesByShortId(
  shortId: string,
  scope: ReturnType<typeof createProcessToolScope>,
  agentId: string | undefined,
  assertCallerCurrent: () => void,
): Promise<ProcessSession[]> {
  const named = () =>
    [...listRunningSessions(), ...listFinishedSessions()]
      .filter((record) => record.id.startsWith(`${shortId}:`))
      .toSorted(compareProcessSessionStartOrder);
  const candidates = named();
  const own = candidates.filter((record) => scope.isInScope(record));
  if (
    !candidates.some(
      (record) => record.scopeKey && record.agentId === agentId && !own.includes(record),
    )
  ) {
    return own;
  }
  try {
    await scope.resolveAncestorScopes();
    return named().filter((record) => scope.isInScope(record));
  } catch {
    assertCallerCurrent();
    return own;
  }
}

function shortProcessIdMessage(shortId: string, matches: readonly ProcessSession[]): string {
  const commands = matches.map(
    (record) =>
      `${record.id} (${deriveSessionName(record.command) ?? "unnamed command"}), ${processStatus(record)}`,
  );
  return `${shortId} is not a full session ID. Matching command${matches.length > 1 ? "s" : ""}: ${commands.join("; ")}. Check that it is the one you mean, then retry with the full ID.`;
}

export function createProcessTool(
  defaults?: ProcessToolDefaults,
): AgentToolWithMeta<typeof processSchema, unknown> {
  const inputWaitIdleMs = clampWithDefault(
    defaults?.inputWaitIdleMs ?? readEnvInt("OPENCLAW_PROCESS_INPUT_WAIT_IDLE_MS"),
    DEFAULT_INPUT_WAIT_IDLE_MS,
    MIN_INPUT_WAIT_IDLE_MS,
    MAX_INPUT_WAIT_IDLE_MS,
  );

  const describeRunningSession = (session: ProcessSession) => {
    const lastOutputAt = session.processActivity?.lastOutputAtMs ?? session.startedAt;
    const stdinWritable = isWritableStdin(session.stdin);
    return {
      ...(hasExitWake(session) ? {} : { followUp: EXEC_MANUAL_COLLECTION_FOLLOW_UP }),
      stdinWritable,
      waitingForInput: stdinWritable && Date.now() - lastOutputAt >= inputWaitIdleMs,
    };
  };

  const buildInputWaitHint = (waitingForInput: boolean) => {
    if (!waitingForInput) {
      return "";
    }
    return "\n\nNo new output; this session may be waiting for input. Use process write, send-keys, submit, or paste to provide input.";
  };

  const tool: AgentToolWithMeta<typeof processSchema, unknown> = {
    name: "process",
    label: "process",
    displaySummary: PROCESS_TOOL_DISPLAY_SUMMARY,
    description: describeProcessTool({ hasCronTool: defaults?.hasCronTool === true }),
    parameters: processSchema,
    interruptible: isProcessObservationAction,
    repeatable: PROCESS_OBSERVATION_REPEATABLE,
    outputSchema: ProcessToolOutputSchema,
    execute: async (toolCallId, args, signal, _onUpdate): Promise<AgentToolResult<unknown>> => {
      const assertCallerCurrent = () => {
        signal?.throwIfAborted();
      };
      assertCallerCurrent();
      assertSupportedProcessParams(args);
      const action = (args as { action?: unknown }).action;
      if (!PROCESS_TOOL_ACTIONS.includes(action as ProcessToolAction)) {
        return processFailure(
          `Invalid process action. Expected one of: ${PROCESS_TOOL_ACTIONS.join(", ")}. ${PROCESS_ACTION_GUIDANCE}`,
        );
      }
      if (defaults?.readOnly && !isProcessObservationAction(args)) {
        return processFailure(
          "This turn can only list, poll, or log processes. Start a separately approved exec command instead of controlling an existing process.",
        );
      }
      const params = args as Omit<Static<typeof processSchema>, "timeout"> & {
        timeout?: unknown;
      };

      await using scope = createProcessToolScope(defaults ?? {}, assertCallerCurrent);
      const { isInScope, assertCurrent } = scope;

      if (params.action === "list") {
        await scope.resolveAncestorScopes();
        for (const session of listRunningSessions().filter((record) => isInScope(record))) {
          await session.durable?.observe();
        }
        const sessions = [...listRunningSessions(), ...listFinishedSessions()]
          .filter((s) => isInScope(s))
          .toSorted(compareProcessSessionStartOrder)
          .map((s) =>
            Object.assign(
              {
                sessionId: s.id,
                status: processStatus(s),
                startedAt: s.startedAt,
                runtimeMs: (s.endedAt ?? Date.now()) - s.startedAt,
                cwd: s.cwd,
                command: s.command,
                name: deriveSessionName(s.command),
                tail: s.tail,
                truncated: s.truncated,
              },
              s.endedAt !== undefined
                ? {
                    ...finishedSessionDetails(s.id, s),
                    status: processStatus(s),
                    endedAt: s.endedAt,
                  }
                : Object.assign({ pid: s.pid ?? undefined }, describeRunningSession(s)),
            ),
          );
        const lines = sessions.map((s) => {
          const label = formatProcessListLabel(s.command);
          const timeoutReason =
            "exitReason" in s &&
            (s.exitReason === "overall-timeout" || s.exitReason === "no-output-timeout")
              ? s.exitReason
              : undefined;
          const timeoutMarker = timeoutReason ? ` [${timeoutReason}]` : "";
          const stopMarker =
            s.status === "completed" && "exitReason" in s && s.exitReason === "manual-cancel"
              ? " [stopped by request]"
              : "";
          const marker = "waitingForInput" in s && s.waitingForInput ? " [input-wait]" : "";
          const wakeMarker = "followUp" in s ? " [no exit wake]" : "";
          return `${s.sessionId} ${s.status.padEnd(9)} ${
            formatDurationCompact(s.runtimeMs) ?? "n/a"
          }${timeoutMarker}${stopMarker}${marker}${wakeMarker} :: ${label}`;
        });
        const followUp = sessions.some((s) => "followUp" in s)
          ? `\n\n${EXEC_MANUAL_COLLECTION_FOLLOW_UP}`
          : "";
        return markProcessControl(
          processOutputResult(
            [...listRunningSessions(), ...listFinishedSessions()].find(
              (record) => record.mcpTask && isInScope(record),
            ),
            (lines.join("\n") || "No running or recent sessions.") + followUp,
            { status: "completed", sessions },
          ),
        );
      }

      if (!params.sessionId) {
        return processFailure("sessionId is required for this action.");
      }

      const sessionId = params.sessionId;
      let session = getSession(sessionId);
      let finished = getFinishedSession(sessionId);
      const assertSelectedCurrent = (record: ProcessSession) => {
        if (
          (getSession(record.id) ?? getFinishedSession(record.id)) !== record ||
          !isInScope(record)
        ) {
          throw new Error(
            "The selected process changed. Check its current status before trying again.",
          );
        }
      };
      const selected = session ?? finished;
      if (!selected) {
        resetPollRetrySuggestion(sessionId);
        const matches = await findProcessesByShortId(
          sessionId,
          scope,
          defaults?.agentId,
          assertCallerCurrent,
        );
        return processFailure(
          matches.length > 0
            ? shortProcessIdMessage(sessionId, matches)
            : missingProcessMessage(sessionId),
        );
      }
      if (selected.scopeKey && selected.agentId === defaults?.agentId && !isInScope(selected)) {
        await scope.resolveAncestorScopes();
        if (isInScope(selected)) {
          assertSelectedCurrent(selected);
        }
      }
      if (session && isInScope(session) && session.durable) {
        await session.durable.observe();
        assertSelectedCurrent(session);
        session = getSession(sessionId);
        finished = getFinishedSession(sessionId);
      }
      const scopedSession = isInScope(session) ? session : undefined;
      const scopedFinished = isInScope(finished) ? finished : undefined;

      const sessionControlError = (candidate: ProcessSession) =>
        !candidate.backgrounded
          ? `Session ${sessionId} is not backgrounded.`
          : candidate.finalizing
            ? `Session ${sessionId} is finalizing.`
            : undefined;
      const runningSessionResult = (
        sessionLocal: ProcessSession,
        text: string,
      ): AgentToolResult<unknown> =>
        processControlText(text, {
          status: "running",
          sessionId,
          name: deriveSessionName(sessionLocal.command),
        });

      switch (params.action) {
        case "poll": {
          const pollScope = currentPollScope();
          if (!scopedSession) {
            if (scopedFinished) {
              assertCurrent();
              return finishedPollResult(scopedFinished, pollScope, toolCallId, defaults);
            }
            resetPollRetrySuggestion(sessionId);
            return processFailure(missingProcessMessage(sessionId));
          }
          if (!scopedSession.backgrounded) {
            return processFailure(`Session ${sessionId} is not backgrounded.`);
          }
          const pollWaitMs = resolvePollWaitMs(params.timeout);
          if (pollWaitMs > 0 && !scopedSession.exited) {
            await waitForSessionPoll(scopedSession, pollWaitMs, signal);
            if (signal?.reason instanceof ToolInterruptedByUser) {
              return runningSessionResult(
                scopedSession,
                `Poll ended early for a new message. Background process ${sessionId} keeps running; poll this session again to check it, or kill it to stop it.`,
              );
            }
            if (signal?.aborted) {
              throw createAbortError(signal.reason);
            }
          }
          if (scopedSession.exited) {
            if (scopedSession.endedAt !== undefined && isInScope(scopedSession)) {
              return finishedPollResult(scopedSession, pollScope, toolCallId, defaults);
            }
            resetPollRetrySuggestion(sessionId);
            return processFailure(missingProcessMessage(sessionId));
          }
          const delivery = prepareSessionPoll(scopedSession, pollScope);
          const { output: unreadOutput, outputDropped } = delivery;
          const output = unreadOutput.trim();
          const aggregateOutputNote = renderExecDroppedOutputNote(scopedSession);
          const retainedOutputNote = outputDropped
            ? "[earlier output is omitted from this poll; use action=log with offset and limit to inspect retained output]\n\n"
            : "";
          const hasNewOutput = output.length > 0;
          const poll = recordPollRetrySuggestion(sessionId, hasNewOutput);
          const runtime = describeRunningSession(scopedSession);
          const wakesThisSession =
            !defaults?.scopeKey || scopedSession.scopeKey === defaults.scopeKey;
          const exitWake =
            hasNewOutput || !wakesThisSession ? undefined : describeExitWake(scopedSession);
          const exitWakeHint = !exitWake
            ? ""
            : poll && poll.emptyPolls >= 2
              ? ` Nothing new in ${poll.emptyPolls} polls in a row. ${exitWake} now instead of polling; further polls of this command return nothing new until it prints or exits.`
              : ` ${exitWake} instead of polling.`;
          const text =
            aggregateOutputNote +
            retainedOutputNote +
            (output || "(no new output)") +
            (buildInputWaitHint(runtime.waitingForInput) ||
              `\n\nProcess still running.${exitWakeHint}`) +
            (runtime.followUp ? `\n\n${runtime.followUp}` : "");
          return attachInternalToolResultAcknowledgement(
            processOutputResult(
              scopedSession,
              text,
              {
                status: "running",
                sessionId,
                output: text,
                aggregated: scopedSession.aggregated,
                name: deriveSessionName(scopedSession.command),
                stdinWritable: runtime.stdinWritable,
                waitingForInput: runtime.waitingForInput,
                ...(poll ? { retryInMs: poll.retryInMs } : {}),
              },
              { prefix: aggregateOutputNote + retainedOutputNote, output },
            ),
            () => delivery.acknowledge(),
          );
        }

        case "log": {
          assertCurrent();
          const record = scopedSession ?? scopedFinished;
          if (!record) {
            return processFailure(missingProcessMessage(sessionId));
          }
          if (scopedSession && !scopedSession.backgrounded) {
            return processFailure(`Session ${sessionId} is not backgrounded.`);
          }
          const window = resolveLogSliceWindow(params.offset, params.limit);
          const { slice, totalLines, totalChars } = sliceLogLines(
            record.aggregated,
            window.effectiveOffset,
            window.effectiveLimit,
          );
          const runtime = scopedSession ? describeRunningSession(scopedSession) : undefined;
          const ended = record.exited && record.endedAt !== undefined;
          const emptyLog = scopedSession ? "(no output yet)" : "(no output recorded)";
          const prefix = renderExecDroppedOutputNote(record);
          const text =
            prefix +
            (totalLines > 0 ? slice : emptyLog) +
            defaultTailNote(totalLines, window.usingDefaultTail) +
            (ended ? `\n\n${finishedSessionText(record)}` : "");
          const output = runtime
            ? text +
              buildInputWaitHint(runtime.waitingForInput) +
              (runtime.followUp ? `\n\n${runtime.followUp}` : "")
            : appendExecTimeoutRetryGuidance(text, record.exitReason);
          const result = processOutputResult(
            record,
            output,
            {
              ...(runtime
                ? {
                    status: record.exited ? "completed" : "running",
                    sessionId,
                    name: deriveSessionName(record.command),
                    stdinWritable: runtime.stdinWritable,
                    waitingForInput: runtime.waitingForInput,
                  }
                : finishedSessionDetails(sessionId, record)),
              output,
              total: totalLines,
              totalLines,
              totalChars,
              truncated: record.truncated,
            },
            { prefix, output: slice },
          );
          if (!ended) {
            return result;
          }
          const acknowledged = attachInternalToolResultAcknowledgement(result, () =>
            acknowledgeNotifyOnExitFrom(record, defaults),
          );
          return record.finalizing
            ? acknowledged
            : markShellPollResult(acknowledged, record, toolCallId);
        }

        case "write":
        case "send-keys":
        case "submit":
        case "paste": {
          assertCurrent();
          const inputAction = params.action;
          if (!scopedSession) {
            return processFailure(
              scopedFinished
                ? `Session ${sessionId} is already finished.`
                : missingProcessMessage(sessionId),
            );
          }
          const controlError = sessionControlError(scopedSession);
          if (controlError) {
            return processFailure(controlError);
          }
          const stdin = scopedSession.stdin;
          if (scopedSession.durable) {
            return processFailure(
              "This background command runs under the host service manager and has no interactive input. To send write/send-keys/submit/paste, start it with pty: true.",
            );
          }
          if (!isWritableStdin(stdin)) {
            return processFailure(`Session ${sessionId} stdin is not writable.`);
          }
          if (inputAction === "send-keys") {
            const request = {
              keys: params.keys,
              hex: params.hex,
              literal: params.literal,
            };
            if (
              scopedSession.cursorKeyMode === "unknown" &&
              scopedSession.totalOutputChars === 0 &&
              hasCursorModeSensitiveKeys(request)
            ) {
              return processFailure(
                `Session ${sessionId} cursor key mode is not known yet. Poll or log until startup output appears, then retry send-keys.`,
              );
            }
            const cursorKeyMode =
              scopedSession.cursorKeyMode === "unknown" ? undefined : scopedSession.cursorKeyMode;
            const { data, warnings } = encodeKeySequence(
              request,
              cursorKeyMode,
              stdin.terminalName,
            );
            if (data.length === 0) {
              return processFailure("No key data provided.");
            }
            await writeProcessStdin(stdin, data);
            resetPollRetrySuggestion(sessionId);
            const text =
              `Sent ${data.length} bytes to session ${sessionId}.` +
              (warnings.length ? `\nWarnings:\n- ${warnings.join("\n- ")}` : "");
            return runningSessionResult(scopedSession, text);
          }
          let payload = params.data ?? "";
          if (inputAction === "submit") {
            payload = stdin.terminalName === undefined ? "\n" : "\r";
          } else if (inputAction === "paste") {
            const text = params.text ?? "";
            const bracketed =
              params.bracketed ??
              (scopedSession.bracketedPasteEnabled !== undefined &&
                (scopedSession.bracketedPasteEnabled || /\p{Cc}/u.test(text)));
            payload = encodePaste(text, bracketed);
            if (!payload) {
              return processFailure("No paste text provided.");
            }
          }
          await writeProcessStdin(stdin, payload);
          resetPollRetrySuggestion(sessionId);
          if (inputAction === "write" && params.eof) {
            signal?.throwIfAborted();
            stdin.end();
          }
          const text =
            inputAction === "paste"
              ? `Pasted ${params.text?.length ?? 0} chars to session ${sessionId}.`
              : inputAction === "submit"
                ? `Submitted session ${sessionId} (sent ${payload === "\r" ? "CR" : "LF"}).`
                : `Wrote ${Buffer.byteLength(params.data ?? "", "utf8")} bytes to session ${sessionId}${
                    params.eof ? " (stdin closed)" : ""
                  }.`;
          return runningSessionResult(scopedSession, text);
        }

        case "kill":
        case "clear": {
          assertCurrent();
          if (scopedSession) {
            const controlError = sessionControlError(scopedSession);
            if (controlError) {
              return processFailure(controlError);
            }
            if (params.action === "clear") {
              return processFailure(
                `Session ${sessionId} is still running and cannot be cleared. Wait for it to finish, or use kill to stop it.`,
              );
            }
            if (!cancelBackgroundExecSession(scopedSession.id)) {
              return processFailure(
                `Unable to terminate session ${sessionId}: no active supervisor cancellation handle. Poll this session to check whether it is already exiting.`,
              );
            }
            assertSelectedCurrent(scopedSession);
            resetPollRetrySuggestion(sessionId);
            return processControlText(
              `Termination requested for session ${sessionId}. Poll this session to confirm exit and cleanup before reporting it stopped.`,
              {
                status: "completed",
                sessionId,
                name: deriveSessionName(scopedSession.command),
                cancellationRequested: true,
                terminationConfirmed: false,
                followUp: { action: "poll", sessionId },
              },
            );
          }
          if (params.action === "kill") {
            if (scopedFinished) {
              return processControlText(
                appendExecTimeoutRetryGuidance(
                  `Session ${sessionId} is already finished. ${finishedSessionText(scopedFinished)}`,
                  scopedFinished.exitReason,
                ),
                finishedSessionDetails(sessionId, scopedFinished),
              );
            }
            return processFailure(missingProcessMessage(sessionId));
          }
          if (scopedFinished) {
            resetPollRetrySuggestion(sessionId);
            assertSelectedCurrent(scopedFinished);
            deleteSession(sessionId);
            return processControlText(`Cleared session ${sessionId}.`, { status: "completed" });
          }
          return processFailure(missingProcessMessage(sessionId));
        }
      }

      return processFailure(`Unknown action ${params.action as string}`);
    },
  };
  return tool;
}

export const processTool = createProcessTool();
