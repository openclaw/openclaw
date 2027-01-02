import crypto from "node:crypto";
import type { SessionEventTarget } from "../../auto-reply/reply/session-event-contract.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../../auto-reply/reply/session-event-handoff.js";
import { matchesCliSessionBinding } from "../../config/sessions/cli-session-binding.js";
import { shouldLogVerbose } from "../../globals.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { emitAgentEventForRunContext } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  resolveEventSessionKeyForPolicy,
  resolveEventSessionRoutingPolicy,
} from "../../infra/event-session-routing.js";
import { scheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import { createModelCallStreamProgressReporter } from "../../logging/diagnostic-model-stream-progress.js";
import { beginDiagnosticBackendActivity } from "../../logging/diagnostic-run-activity.js";
import type {
  CliBackendConfig,
  CliBackendInputImage,
  CliBackendInputSession,
} from "../../plugins/cli-backend.types.js";
import { getPluginValueInstance } from "../../plugins/plugin-instance-scope.js";
import { appendCapturedOutput, createCapturedOutputBuffers } from "../../process/exec-output.js";
import { withChildProcessOperation } from "../../process/spawn-diagnostics.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import type { RunExit } from "../../process/supervisor/types.js";
import { truncateUtf8Suffix } from "../../utils/utf8-truncate.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import type {
  CliNativeReplyCallbacks,
  CliNativeToolResultCheckpoint,
  CliOutput,
  CliTerminalInterruption,
} from "../cli-output-contracts.js";
import {
  isClaudeForegroundAgentToolName,
  isClaudeStreamJsonDialect,
  normalizeClaudeObservedModel,
} from "../cli-output-records.js";
import { transformCliResultText } from "../cli-output-results.js";
import { CLI_STREAM_JSON_OUTPUT_LIMITS } from "../cli-output-stream-limits.js";
import { CLI_STREAM_JSON_MISSING_RESULT_ERROR } from "../cli-output-stream-output.js";
import { createCliJsonlStreamingParser } from "../cli-output-stream.js";
import { formatCliOutputError, parseCliOutput } from "../cli-output.js";
import { EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS } from "../embedded-agent-runner/run/lane-runtime.js";
import type { FailoverError } from "../failover-error.js";
import { classifyFailoverReason } from "../failover/classify.js";
import { CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE } from "../failover/error.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { isErrorFromAgentRunStop } from "../run-termination.js";
import { cliInterimAssistantItemId, cliNativeReplyKey } from "./assistant-identity.js";
import { createCliContextPublisher } from "./context-usage.js";
import type { CliEventHandlers } from "./execute-events.js";
import { createCliAbortError, executeNodeClaudeRun } from "./execute-node-claude.js";
import { executePluginOwnedProcess } from "./execute-plugin.js";
import type { CliToolTracking } from "./execute-tool-tracking.js";
import { attachCliReplyBackend } from "./execution-target.js";
import {
  attachStoppedCliToolSession,
  createCliExitFailoverError,
  createCliFailoverError,
  createCliStreamRefusalError,
  markCliReusedProcessAuthFailure,
  resolveCliResumeAtError,
} from "./exit-error.js";
import { withCliExitUsage } from "./exit-usage.js";
import { cliBackendLog, formatCliBackendOutputDigest } from "./log.js";
import type { createClaudeCliModelCallDiagnostics } from "./model-call-diagnostics.js";
import { rememberNativeReplyPrompt } from "./native-session-system-prompt.js";
import {
  createCliTimeoutError,
  resolveCliNoOutputTimeoutDecision,
} from "./no-output-timeout-policy.js";
import { buildCliSupervisorScopeKey } from "./reliability.js";
import type { NodeClaudePlacement, PreparedCliRunContext } from "./types.js";

const CLI_RUNNER_OUTPUT_PARSE_BYTES = 1024 * 1024;
const CLI_RUNNER_OUTPUT_TAIL_BYTES = 64 * 1024;
const INPUT_SESSION_EXIT_GRACE_MS = 5_000;

type ExecuteCliProcessOptions = CliNativeReplyCallbacks & {
  onPhase?: (phase: "send" | "resolve" | "cleanup") => void;
};

export async function executeCliProcess(params: {
  context: PreparedCliRunContext;
  backend: CliBackendConfig;
  events: CliEventHandlers;
  toolTracking: CliToolTracking;
  diagnostics: ReturnType<typeof createClaudeCliModelCallDiagnostics>;
  nodePlacement: NodeClaudePlacement | null;
  nodeSystemPrompt?: string;
  nodeEnv?: Record<string, string>;
  nodeClearEnv?: string[];
  liveSessionStart?: "activation" | "handoff";
  initialGatewayCaptureKey?: string;
  useResume: boolean;
  cliSessionIdToUse?: string;
  resolvedSessionId?: string;
  executionCommand: string;
  executionArgv0?: string;
  executionLeadingArgv: readonly string[];
  resolveExecutionArgs: (inputArgs?: readonly string[]) => string[];
  encodeLiveInput?: () =>
    | { args: readonly string[]; output?: CliBackendConfig["output"] }
    | undefined;
  env: Record<string, string>;
  prompt: string;
  images: readonly CliBackendInputImage[];
  promptContext?: PreparedCliRunContext["promptContext"];
  argsPrompt?: string;
  stdin?: string;
  inputSession?: CliBackendInputSession;
  /** Called when the prompt is handed to the backend transport. */
  onPromptSubmitted?: () => void;
  noOutputTimeoutMs: number;
  outputMode: CliBackendConfig["output"];
  logOutputText: boolean;
  cliTurnStartedAt: number;
  observeForkSuccessor: (sessionId: string) => void;
  onNativeReplySession?: (sessionId: string) => void;
  options?: ExecuteCliProcessOptions;
}): Promise<CliOutput> {
  const context = params.context;
  const runParams = context.params;
  const failoverContext = {
    provider: runParams.provider,
    model: context.modelId,
    sessionId: runParams.sessionId,
    lane: runParams.lane,
  };
  const outputErrorContext = {
    ...failoverContext,
    runId: runParams.runId,
    classifyErrorCode: context.backendResolved.classifyErrorCode,
  };
  const refuseStream = (
    errorText: string,
    output: CliOutput | null | undefined,
    options?: Parameters<typeof createCliStreamRefusalError>[3],
  ) =>
    createCliStreamRefusalError(
      errorText,
      failoverContext,
      output && { ...output, finalPromptText: params.prompt },
      options,
    );
  const resumeAtArg =
    params.useResume && runParams.cliSessionResumeAt ? params.backend.resumeAtArg : undefined;
  const resumeCheckpointId = params.useResume ? runParams.cliSessionResumeAt : undefined;
  const createOutputFailoverError = (output: CliOutput): FailoverError | undefined => {
    if (!output.errorText) {
      return undefined;
    }
    const resumeAtError = resolveCliResumeAtError(
      output.errorText,
      { resumeCheckpointId },
      failoverContext,
    );
    if (resumeAtError) {
      return resumeAtError;
    }
    const message = formatCliOutputError(output, {
      runId: outputErrorContext.runId,
      sessionId: outputErrorContext.sessionId,
    });
    const terminalFailure = output.terminalFailure?.reason;
    const reason = terminalFailure
      ? terminalFailure === "synthetic_no_response"
        ? "format"
        : "unknown"
      : (classifyFailoverReason(message, { provider: outputErrorContext.provider }) ?? "unknown");
    const code = terminalFailure
      ? `cli_${terminalFailure}`
      : reason === "context_overflow"
        ? "cli_context_overflow"
        : outputErrorContext.classifyErrorCode?.(output.errorText);
    return createCliFailoverError(message, reason, failoverContext, {
      code,
      rawError: output.errorText,
    });
  };
  let outputMode = params.outputMode;
  const hasJsonlOutput = outputMode === "jsonl" || Boolean(params.encodeLiveInput);
  const webSearch = runParams.onWebSearchResults;
  let searchCalls = 0;
  let searchReceipts = 0;
  let searchFailed = false;
  let searchResultChars = 0;
  const searchResults: Parameters<NonNullable<typeof webSearch>>[0] = [];
  if (
    webSearch &&
    (!runParams.isolatedCompletion ||
      context.backendResolved.id !== "claude-cli" ||
      !hasJsonlOutput)
  ) {
    throw new Error("Structured web search requires an isolated Claude CLI stream.");
  }
  const requiredLiveGeneration = params.cliSessionIdToUse
    ? context.requiredClaudeLiveSessionGeneration
    : undefined;
  let reusedLiveProcess = false;
  let sawNativeReply = false;
  const freshToolSessionId =
    runParams.persistStoppedFirstCliSession && !params.cliSessionIdToUse
      ? params.resolvedSessionId
      : undefined;
  let toolResultCheckpoint: CliNativeToolResultCheckpoint | undefined;
  const eventDelivery =
    runParams.sourceReplyDeliveryMode === "message_tool_only" ||
    getAgentRunContext(runParams.runId)?.sessionEventDelivery === false
      ? false
      : undefined;
  const eventSessionKey = runParams.sessionKey
    ? resolveEventSessionKeyForPolicy(
        runParams.sessionKey,
        resolveEventSessionRoutingPolicy({
          cfg: runParams.config,
          sessionKey: runParams.sessionKey,
          channel: runParams.messageProvider,
          accountId: runParams.agentAccountId,
        }),
      )
    : undefined;
  const eventAgentId = eventSessionKey
    ? resolveSessionAgentId({
        config: runParams.config ?? {},
        sessionKey: eventSessionKey,
        agentId: runParams.agentId,
      })
    : undefined;
  let eventTarget: SessionEventTarget | undefined;
  if (eventSessionKey && eventAgentId && params.events.emitLiveEvents) {
    try {
      eventTarget = await captureSessionEventTargetForHost(eventAgentId, eventSessionKey, {
        producerPolicy: context.sessionEventSourcePolicy,
      });
    } catch (error) {
      cliBackendLog.warn(`CLI watchdog follow-up unavailable: ${formatErrorMessage(error)}`);
    }
  }
  const runContext = getAgentRunContext(runParams.runId);
  let publishedModel: string | undefined;
  const observeBackendModel = runContext
    ? (model: unknown) => {
        const observed = normalizeClaudeObservedModel(model);
        if (!observed || observed === publishedModel) {
          return;
        }
        publishedModel = observed;
        emitAgentEventForRunContext(
          {
            runId: runParams.runId,
            ...(runParams.sessionKey ? { sessionKey: runParams.sessionKey } : {}),
            ...(runParams.sessionId ? { sessionId: runParams.sessionId } : {}),
            ...(runParams.agentId ? { agentId: runParams.agentId } : {}),
            stream: "lifecycle",
            data: { phase: "model", provider: context.backendResolved.id, model: observed },
          },
          runContext,
        );
      }
    : undefined;

  await using contextPublisher =
    hasJsonlOutput &&
    runParams.publishContext &&
    !runParams.sessionManager &&
    !runParams.isolatedCompletion &&
    runParams.executionMode !== "side-question"
      ? createCliContextPublisher(runParams.publishContext)
      : undefined;
  const manualCompaction =
    runParams.controlOperation === "compact" ? context.backendResolved.manualCompaction : undefined;
  const compactionValidator = hasJsonlOutput
    ? manualCompaction?.createJsonlValidator?.()
    : undefined;
  let streamingParser = hasJsonlOutput
    ? createCliJsonlStreamingParser({
        backend: params.backend,
        providerId: context.backendResolved.id,
        captureWebSearch: Boolean(webSearch),
        omitPreToolText: runParams.omitPreToolText,
        turnTaint: context.turnTaint,
        parseJsonlEvent: context.backendResolved.parseJsonlEvent,
        onJsonlLine: compactionValidator?.observeLine.bind(compactionValidator),
        parseJsonlLifecycleEvent: context.backendResolved.parseJsonlLifecycleEvent,
        onAssistantDelta: params.events.emitCliAssistantDelta,
        onCompletedReply: params.events.emitCliCompletedReply,
        onThinkingDelta: params.events.emitCliThinkingDelta,
        onThinkingProgress: params.events.emitCliThinkingProgress,
        onCompaction: params.events.emitCliCompaction,
        onToolUseStart: (tool) => {
          if (webSearch) {
            searchCalls += 1;
            searchFailed ||= tool.name !== "WebSearch";
          }
          params.events.emitParsedToolUseStart(tool);
        },
        onToolInputDelta: params.events.emitCliToolInputDelta,
        onNativeToolResultCheckpoint: freshToolSessionId
          ? (checkpoint) => {
              toolResultCheckpoint = { sessionId: freshToolSessionId, ...checkpoint };
            }
          : undefined,
        onToolResult: (tool) => {
          if (webSearch) {
            searchReceipts += 1;
            searchFailed ||= tool.isError || tool.name !== "WebSearch" || !tool.webSearchResults;
            if (tool.webSearchResults) {
              for (const hit of tool.webSearchResults) {
                searchResultChars += JSON.stringify(hit).length;
                searchFailed ||= searchResultChars > CLI_STREAM_JSON_OUTPUT_LIMITS.maxTurnRawChars;
                if (!searchFailed) {
                  searchResults.push(hit);
                }
              }
            }
          }
          params.events.emitParsedToolResult(tool);
        },
        onDisplayToolUseStart: params.events.emitCliDisplayToolUseStart,
        onDisplayToolResult: params.events.emitCliDisplayToolResult,
        onCommentaryText:
          params.events.emitLiveEvents && runParams.emitCommentaryText
            ? params.events.emitCliCommentaryText
            : undefined,
        onSessionId: params.observeForkSuccessor,
        onNativeTools: params.toolTracking.onNativeTools,
        onAssistantMessage: (message) => {
          params.toolTracking.onAssistantRecord();
          params.diagnostics?.observeAssistantMessage(message);
        },
        onNativeReplyStreamed: (externalId, cliSessionId, end, start) => {
          if (
            params.events.emitLiveEvents &&
            !params.toolTracking.shouldSuppressAssistantOutput()
          ) {
            (params.events.assistantSource.nativeReplies ??= new Map()).set(externalId, {
              key: cliNativeReplyKey({ cliSessionId, externalId }),
              savedItemId: cliInterimAssistantItemId(runParams.runId, { cliSessionId, externalId }),
              start,
              end,
            });
          }
        },
        onNativeReplyRejected: (externalId) => {
          params.events.assistantSource.nativeReplies?.delete(externalId);
          params.options?.onNativeReplyRejected?.(externalId);
        },
        onNativeReplyPhase: params.options?.onNativeReplyPhase,
        onNativeRepliesSettled: params.options?.onNativeRepliesSettled,
        onNativeReply: (reply) => {
          sawNativeReply = true;
          if (!params.nodePlacement && !runParams.controlOperation) {
            // The native model already replied even if delivery is buffered or suppressed.
            params.onNativeReplySession?.(reply.cliSessionId);
            rememberNativeReplyPrompt(context, reply.cliSessionId, reply.externalId);
          }
          if (!params.toolTracking.shouldSuppressAssistantOutput()) {
            params.options?.onNativeReply?.({
              ...reply,
              tainted: context.turnTaint?.observed,
              text: applyPluginTextReplacements(
                reply.text,
                context.backendResolved.textTransforms?.output,
              ),
            });
          }
        },
        onObservedModel: observeBackendModel,
        onUsage: params.diagnostics?.observeUsage,
        onContextTokens: contextPublisher?.observe,
        onAttributedSubagentProgress: (parentToolUseId) => {
          if (!params.events.isActiveForegroundAgentTool(parentToolUseId)) {
            return;
          }
          backendActivity?.observeAttributedAgentProgress(parentToolUseId);
        },
      })
    : null;
  if (streamingParser) {
    params.diagnostics?.bindUsageReader(streamingParser.getDiagnosticUsage);
  }
  let stdoutTail = "";
  const stdoutCapture = createCapturedOutputBuffers();
  let stdoutBytes = 0;
  const stdoutHash = crypto.createHash("sha256");
  let stderrTail = "";
  const stderrCapture = createCapturedOutputBuffers();
  let stderrBytes = 0;
  const stderrHash = crypto.createHash("sha256");
  const reportStreamProgress = createModelCallStreamProgressReporter({
    recordProgress: () => backendActivity?.observeOutput(false) ?? false,
    target: {
      runId: runParams.runId,
      ...(runParams.sessionKey ? { sessionKey: runParams.sessionKey } : {}),
      ...(runParams.sessionId ? { sessionId: runParams.sessionId } : {}),
    },
  });
  let stopForParserRefusal: (() => void) | undefined;
  const framedByClaudeCli =
    context.executionTarget.kind === "plugin" &&
    context.backendResolved.pluginId === "anthropic" &&
    context.backendResolved.id === "claude-cli" &&
    getPluginValueInstance(context.executionTarget.execute)?.owner?.record.origin === "bundled";
  const consumeStdout = (chunk: string) => {
    const chunkBytes = Buffer.byteLength(chunk);
    params.diagnostics?.observeCliOutput(chunk, "stdout", chunkBytes);
    if (chunkBytes > 0) {
      if (params.events.activeParsedToolCount() === 0) {
        reportStreamProgress();
      } else {
        backendActivity?.observeOutput(false);
      }
    }
    stdoutBytes += chunkBytes;
    stdoutHash.update(chunk);
    let captured = chunk;
    if (framedByClaudeCli && streamingParser?.pushRecord) {
      const line = streamingParser.pushRecord(chunk.slice(0, -1));
      captured = line === undefined ? "" : `${line}\n`;
    } else {
      streamingParser?.push(chunk);
    }
    stdoutTail = truncateUtf8Suffix(`${stdoutTail}${captured}`, CLI_RUNNER_OUTPUT_TAIL_BYTES);
    if (captured && stdoutCapture.truncatedBytes === 0) {
      appendCapturedOutput(stdoutCapture, captured, CLI_RUNNER_OUTPUT_PARSE_BYTES, "head");
    }
    if (streamingParser?.getUnrecoverableErrorText()) {
      stopForParserRefusal?.();
    }
  };
  const consumeStderr = (chunk: string) => {
    params.diagnostics?.observeCliOutput(chunk, "stderr");
    stderrBytes += Buffer.byteLength(chunk);
    stderrHash.update(chunk);
    stderrTail = truncateUtf8Suffix(`${stderrTail}${chunk}`, CLI_RUNNER_OUTPUT_TAIL_BYTES);
    if (chunk && stderrCapture.truncatedBytes === 0) {
      appendCapturedOutput(stderrCapture, chunk, CLI_RUNNER_OUTPUT_PARSE_BYTES, "head");
    }
  };

  if (!params.liveSessionStart && runParams.onCommandStart) {
    await runParams.onCommandStart();
  }
  const signalSpawn = () =>
    runParams.onExecutionPhase?.({
      phase: "process_spawned",
      provider: runParams.provider,
      model: context.modelId,
      backend: context.backendResolved.id,
    });
  const onLaunch = runParams.beforePrompt ? signalSpawn : undefined;
  const assertLaunchCurrent = onLaunch ? runParams.assertCurrent : undefined;
  if (!onLaunch && !params.liveSessionStart) {
    signalSpawn();
  }
  const interruptedOutput = () => {
    streamingParser?.finish();
    const output = streamingParser?.getOutput();
    if (output?.partialOutputRejected && output.errorText) {
      throw refuseStream(output.errorText, output, {
        code: CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE,
      });
    }
    return output;
  };
  let managedRunPid: number | undefined;
  let nodeRunAbortSignal: AbortSignal | undefined;
  let nodeRunTruncated = false;
  const pluginTimeout: { error?: FailoverError } = {};
  let pluginResponded = false;
  let terminalInterruption: CliTerminalInterruption | undefined;
  let result: RunExit;
  params.diagnostics?.observeRequestPayload(params.stdin ?? params.argsPrompt ?? "");
  runParams.diagnosticOwner?.watchdogAttempt?.setExecutionDeadline(
    Date.now() + runParams.timeoutMs + EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS,
  );
  const backendActivity = runParams.diagnosticOwner
    ? beginDiagnosticBackendActivity({
        owner: runParams.diagnosticOwner,
        noOutputTimeoutMs: params.noOutputTimeoutMs,
        assertCurrent: () => runParams.abortSignal?.throwIfAborted(),
      })
    : undefined;
  try {
    if (params.nodePlacement) {
      await context.preparedBackend.prepareCredentialUse?.();
      const nodeRun = await executeNodeClaudeRun({
        context,
        onDispatch: onLaunch,
        onDispatched: params.onPromptSubmitted,
        nodePlacement: params.nodePlacement,
        executionArgs: params.resolveExecutionArgs(),
        stdinPayload: params.stdin ?? "",
        ...(params.nodeSystemPrompt !== undefined
          ? { nodeSystemPrompt: params.nodeSystemPrompt }
          : {}),
        ...(params.nodeEnv ? { nodeEnv: params.nodeEnv } : {}),
        ...(params.nodeClearEnv ? { nodeClearEnv: params.nodeClearEnv } : {}),
        noOutputTimeoutMs: params.noOutputTimeoutMs,
        consumeStdout,
        consumeStderr,
      });
      result = nodeRun.result;
      nodeRunAbortSignal = nodeRun.nodeRunAbortSignal;
      nodeRunTruncated = nodeRun.nodeRunTruncated;
    } else if (context.executionTarget.kind === "plugin") {
      const { execute } = context.executionTarget;
      const getClaudeTerminalCount = isClaudeStreamJsonDialect({
        backend: params.backend,
        providerId: context.backendResolved.id,
      })
        ? () => streamingParser?.getTerminalResultCount()
        : undefined;
      result = await executePluginOwnedProcess({
        context,
        execute: (request) => {
          request.abortSignal?.throwIfAborted();
          assertLaunchCurrent?.();
          if (params.liveSessionStart === "handoff") {
            signalSpawn();
          } else if (!request.liveSession) {
            onLaunch?.();
          }
          return execute(request);
        },
        executionCommand: params.executionCommand,
        executionArgv0: params.executionArgv0,
        executionArgs: [...params.executionLeadingArgv, ...params.resolveExecutionArgs()],
        env: params.env,
        prompt: params.prompt,
        images: params.images,
        ...(params.promptContext ? { promptContext: params.promptContext } : {}),
        useResume: params.useResume,
        forceNewSession:
          params.cliSessionIdToUse === undefined && context.openClawHistoryPrompt !== undefined,
        sessionId: params.resolvedSessionId,
        noOutputTimeoutMs: params.noOutputTimeoutMs,
        parsedTerminalCount: getClaudeTerminalCount,
        consumeStdout: (chunk) => {
          // The backend's first record shows the prompt reached it.
          if (!pluginResponded) {
            pluginResponded = true;
            params.onPromptSubmitted?.();
          }
          consumeStdout(chunk);
          const errorText = streamingParser?.getUnrecoverableErrorText();
          if (errorText) {
            throw refuseStream(errorText, streamingParser?.getOutput());
          }
        },
        onOutstandingWorkChange: backendActivity?.setOutstandingWork,
        activeToolCount: params.events.activeParsedToolCount,
        compactionActive: params.events.hasActiveCompaction,
        setOnCompactionActiveChange: params.events.setOnCompactionActiveChange,
        getActiveLoopbackAskUserDeadline: params.toolTracking.getActiveLoopbackAskUserDeadline,
        setOnActiveLoopbackAskUserDeadlineChange:
          params.toolTracking.setOnActiveLoopbackAskUserDeadlineChange,
        onNoOutputTimeout: (error) => {
          pluginTimeout.error = error;
        },
        onInterrupted: (reason) => {
          const partialOutput = interruptedOutput();
          if (
            toolResultCheckpoint &&
            partialOutput &&
            matchesCliSessionBinding(toolResultCheckpoint, partialOutput.sessionId) &&
            params.events.activeParsedToolCount() === 0 &&
            !partialOutput.text.trim() &&
            !streamingParser?.getErrorText() &&
            partialOutput.errorText === CLI_STREAM_JSON_MISSING_RESULT_ERROR &&
            !partialOutput.terminalFailure &&
            isErrorFromAgentRunStop(runParams.abortSignal?.reason, runParams.abortSignal)
          ) {
            throw attachStoppedCliToolSession(
              createCliAbortError(runParams.abortSignal),
              toolResultCheckpoint,
              params.prompt,
            );
          }
          if (
            !partialOutput?.text.trim() ||
            partialOutput.errorText ||
            partialOutput.terminalFailure
          ) {
            return false;
          }
          terminalInterruption = { reason };
          return true;
        },
        saveUserMessage: params.options?.saveUserMessage,
        mcpCapture: {
          captureKey: params.initialGatewayCaptureKey,
          beginCapture: params.toolTracking.beginGatewayCapture,
          registerTurnInterrupt: params.toolTracking.registerTurnInterrupt,
          waitForTurnInterrupt: params.toolTracking.waitForTurnInterrupt,
          onInputSubmitted: params.toolTracking.onInputSubmitted,
        },
        ...(params.liveSessionStart
          ? {
              liveSession: {
                encodeArgs: params.encodeLiveInput
                  ? () => {
                      const encoded = params.encodeLiveInput?.();
                      outputMode = encoded?.output ?? outputMode;
                      if (outputMode !== "jsonl") {
                        streamingParser = null;
                      }
                      return encoded?.args.length
                        ? [
                            ...params.executionLeadingArgv,
                            ...params.resolveExecutionArgs(encoded.args),
                          ]
                        : undefined;
                    }
                  : undefined,
                requiredGeneration: requiredLiveGeneration,
                onProcessActivated: (reused) => {
                  reusedLiveProcess = reused;
                  if (params.liveSessionStart === "activation") {
                    signalSpawn();
                  }
                },
              },
            }
          : {}),
      }).catch((error: unknown) => {
        const budgetError = streamingParser?.getErrorText();
        if (
          budgetError &&
          !streamingParser?.getUnrecoverableErrorText() &&
          !runParams.abortSignal?.aborted &&
          !isAbortError(error) &&
          !terminalInterruption
        ) {
          const refusal = refuseStream(budgetError, streamingParser?.getOutput());
          refusal.cause = error;
          throw refusal;
        }
        if (runParams.abortSignal?.aborted || params.events.hasObservedCliActivity()) {
          throw error;
        }
        throw resolveCliResumeAtError(error, { resumeAtArg }, failoverContext) ?? error;
      });
    } else {
      const supervisor = getProcessSupervisor();
      const { inputSession } = params;
      const scopeKey = buildCliSupervisorScopeKey({
        backend: params.backend,
        backendId: context.backendResolved.id,
        cliSessionId: params.useResume ? params.resolvedSessionId : undefined,
      });
      if (runParams.abortSignal?.aborted) {
        throw createCliAbortError(runParams.abortSignal);
      }
      let processCancelled = false;
      let stopRequested = false;
      const assertProcessCurrent = () => {
        if (processCancelled) {
          throw new Error("The CLI process was stopped. Start a new turn to retry.");
        }
      };
      const abortManagedRun = () => {
        processCancelled = true;
        stopRequested = true;
        supervisor.cancel(runParams.runId, "manual-cancel");
      };
      runParams.abortSignal?.addEventListener("abort", abortManagedRun, { once: true });
      try {
        params.toolTracking.beginGatewayCapture(
          params.initialGatewayCaptureKey,
          assertProcessCurrent,
        );
        const { prepareCredentialUse } = context.preparedBackend;
        const beforePrompt = scheduledNoticePrompt(runParams.runId);
        const prepareInput = beforePrompt
          ? async () => {
              if (params.stdin) {
                await prepareCredentialUse?.();
              }
              await beforePrompt("transport");
            }
          : params.stdin
            ? prepareCredentialUse
            : undefined;
        let promptSubmitted = false;
        const submitPrompt = () => {
          if (promptSubmitted) {
            return;
          }
          promptSubmitted = true;
          onLaunch?.();
          params.events.signalModelCallStarted();
          params.onPromptSubmitted?.();
        };
        const managedRun = await withChildProcessOperation("agent.cli", () =>
          supervisor.spawn({
            prepareTargetSpawn: prepareCredentialUse,
            prepareInput,
            ...(inputSession ? {} : { onInputSubmitted: submitPrompt }),
            assertCurrent: assertLaunchCurrent,
            runId: runParams.runId,
            scopeKey,
            replaceExistingScope: Boolean(params.useResume && scopeKey),
            mode: "child",
            argv: [params.executionCommand, ...params.executionLeadingArgv],
            resolveArgs: params.resolveExecutionArgs,
            argv0: params.executionArgv0,
            timeoutMs: runParams.timeoutMs,
            noOutputTimeoutMs: params.noOutputTimeoutMs,
            onCancel: () => {
              processCancelled = true;
            },
            cwd: context.cwd ?? context.workspaceDir,
            env: params.env,
            ...(inputSession ? { stdinMode: "pipe-open" as const } : { input: params.stdin ?? "" }),
            secretInput: context.preparedBackend.secretInput,
            captureOutput: false,
            onStdout: inputSession
              ? (chunk) => {
                  const output = inputSession.readStdout(chunk);
                  if (output) {
                    consumeStdout(output);
                  }
                }
              : consumeStdout,
            onStderr: consumeStderr,
          }),
        );
        managedRunPid = managedRun.pid;
        let sessionExitTimer: ReturnType<typeof setTimeout> | undefined;
        let stoppedFinishedSession = false;
        if (inputSession) {
          try {
            if (!managedRun.stdin) {
              throw new Error("The CLI process has no stdin for its input session.");
            }
            await prepareInput?.();
            inputSession.start({
              stdin: managedRun.stdin,
              cwd: context.cwd ?? context.workspaceDir,
              promptSubmitted: submitPrompt,
              finished: () => {
                sessionExitTimer ??= setTimeout(() => {
                  stoppedFinishedSession = true;
                  managedRun.cancel("manual-cancel");
                }, INPUT_SESSION_EXIT_GRACE_MS);
              },
            });
          } catch (error) {
            processCancelled = true;
            managedRun.cancel("manual-cancel");
            await managedRun.wait().catch(() => undefined);
            throw error;
          }
        }
        stopForParserRefusal = () => {
          processCancelled = true;
          stopRequested = true;
          managedRun.cancel("manual-cancel");
        };
        if (streamingParser?.getUnrecoverableErrorText()) {
          stopForParserRefusal();
        }
        const detachReplyBackend = attachCliReplyBackend(runParams, stopForParserRefusal);
        try {
          result = await managedRun.wait();
          if (stoppedFinishedSession && !stopRequested && result.reason === "manual-cancel") {
            result = { ...result, reason: "exit", exitCode: 0, exitSignal: null };
            processCancelled = false;
          }
          processCancelled ||= result.reason !== "exit";
        } finally {
          clearTimeout(sessionExitTimer);
          detachReplyBackend?.();
        }
      } finally {
        runParams.abortSignal?.removeEventListener("abort", abortManagedRun);
      }
    }
  } finally {
    backendActivity?.close();
  }
  if (
    (runParams.abortSignal?.aborted || nodeRunAbortSignal?.aborted) &&
    result.reason === "manual-cancel" &&
    !terminalInterruption
  ) {
    interruptedOutput();
    throw createCliAbortError(runParams.abortSignal);
  }
  params.options?.onPhase?.("resolve");
  streamingParser?.finish();
  const streamingParserErrorText = streamingParser?.getErrorText();
  if (streamingParserErrorText) {
    throw refuseStream(streamingParserErrorText, streamingParser?.getOutput());
  }
  const streamingParserTruncationText =
    params.outputMode === "jsonl" ? (streamingParser?.getOutputTruncationText() ?? null) : null;
  if (streamingParserTruncationText) {
    cliBackendLog.warn(
      `cli stream truncated: provider=${context.backendResolved.id} ${streamingParserTruncationText}`,
    );
  }
  if (
    nodeRunTruncated &&
    result.exitCode === 0 &&
    !result.timedOut &&
    !streamingParser?.hasTerminalResult()
  ) {
    throw createCliFailoverError(
      "paired node truncated the Claude CLI stream before the terminal result; refusing to accept partial output.",
      "format",
      failoverContext,
    );
  }

  let stdout: string | undefined;
  const readStdout = () =>
    (stdout ??= Buffer.concat(stdoutCapture.chunks, stdoutCapture.bytes).toString("utf8").trim());
  const stdoutDiagnostic = stdoutTail.trim();
  const stderrDiagnostic = stderrTail.trim();
  const processDiagnostics = {
    backendId: context.backendResolved.id,
    processReason: result.reason,
    exitCode: result.exitCode,
    exitSignal: result.exitSignal,
    durationMs: result.durationMs,
    stdoutBytes,
    stdoutHash: stdoutHash.digest("hex").slice(0, 12),
    stderrBytes,
    stderrHash: stderrHash.digest("hex").slice(0, 12),
    useResume: params.useResume,
  };
  for (const level of ["info", "debug"] as const) {
    if (level === "info" ? params.logOutputText : shouldLogVerbose()) {
      for (const [stream, diagnostic] of [
        ["stdout", stdoutDiagnostic],
        ["stderr", stderrDiagnostic],
      ]) {
        if (diagnostic) {
          cliBackendLog[level](`cli ${stream}:\n${diagnostic}`);
        }
      }
    }
  }

  const streamedJsonlOutput = streamingParser?.getOutput();
  const parseOutput = () =>
    parseCliOutput({
      raw: readStdout(),
      backend: params.backend,
      providerId: context.backendResolved.id,
      outputMode,
      fallbackSessionId: params.resolvedSessionId,
    });
  const parsedStructuredOutput =
    streamedJsonlOutput ??
    (outputMode === "json" && stdoutCapture.truncatedBytes === 0 ? parseOutput() : null);
  const withRejectedUsage = (error: FailoverError) =>
    result.reason === "exit" &&
    result.exitCode !== 0 &&
    parsedStructuredOutput?.diagnosticUsage &&
    !parsedStructuredOutput.childRuns?.runs.length &&
    !(
      isClaudeStreamJsonDialect({
        backend: params.backend,
        providerId: context.backendResolved.id,
      }) && params.events.getToolSummary().tools.some(isClaudeForegroundAgentToolName)
    )
      ? withCliExitUsage(error, parsedStructuredOutput.diagnosticUsage)
      : error;
  const completeSearch =
    webSearch &&
    !searchFailed &&
    searchCalls > 0 &&
    searchReceipts === searchCalls &&
    streamingParser?.getTerminalResultCount() === 1 &&
    !terminalInterruption &&
    !nodeRunTruncated &&
    !result.timedOut &&
    !result.noOutputTimedOut &&
    !result.exitSignal;
  const acceptedSearchStop =
    completeSearch &&
    parsedStructuredOutput?.terminalFailure?.reason === "max_turns" &&
    result.reason === "exit" &&
    (result.exitCode === 0 || result.exitCode === 1);
  if (acceptedSearchStop && parsedStructuredOutput) {
    delete parsedStructuredOutput.terminalFailure;
    delete parsedStructuredOutput.errorText;
  }
  if (parsedStructuredOutput?.terminalFailure) {
    const terminalError = createOutputFailoverError(parsedStructuredOutput);
    if (terminalError) {
      throw withRejectedUsage(terminalError);
    }
  }

  if (
    !terminalInterruption &&
    !acceptedSearchStop &&
    (result.exitCode !== 0 || result.reason !== "exit")
  ) {
    params.options?.onPhase?.("send");
    if (result.reason === "no-output-timeout" || result.noOutputTimedOut) {
      const timeoutSeconds = Math.round(params.noOutputTimeoutMs / 1000);
      cliBackendLog.warn(
        `cli watchdog timeout: provider=${runParams.provider} model=${context.modelId} session=${params.resolvedSessionId ?? runParams.sessionId} noOutputTimeoutMs=${params.noOutputTimeoutMs} pid=${managedRunPid ?? "node"}`,
      );
      const observedActivity = params.events.hasObservedCliActivity();
      const timeoutDecision = pluginTimeout.error
        ? { error: pluginTimeout.error }
        : resolveCliNoOutputTimeoutDecision({
            context: failoverContext,
            timeoutMs: params.noOutputTimeoutMs,
            quietDurationMs: params.noOutputTimeoutMs,
            cliTimeout: {
              mode: "no-output",
              timeoutSeconds,
              observedActivity,
              activeToolCount: params.events.activeParsedToolCount(),
              backgroundTaskCount: 0,
              compactionActive: params.events.hasActiveCompaction(),
            },
            hasOutputText: Boolean(stdoutDiagnostic || stderrDiagnostic),
            useResume: params.useResume,
            hasReplayUnsafeActivity: observedActivity,
          });
      const retryable = timeoutDecision.error.code === "cli_no_output_timeout";
      const deferNotice =
        retryable &&
        Boolean(params.cliSessionIdToUse) &&
        Boolean(params.resolvedSessionId) &&
        Boolean(context.openClawHistoryPrompt) &&
        (context.preparedBackend.backend.freshSessionRecovery !== "invalidated-only" ||
          Boolean(context.preparedBackend.backend.forkArg)) &&
        Boolean(runParams.sessionKey) &&
        runParams.timeoutMs - (performance.now() - context.startedMonotonicMs) > 0;
      if (runParams.sessionKey && params.events.emitLiveEvents && !deferNotice) {
        const stallNotice = [
          `CLI agent (${runParams.provider}) produced no output for ${timeoutSeconds}s and was terminated.`,
          "It may have been waiting for interactive input or an approval prompt.",
          "Check CLI permission settings and OpenClaw approval prompts.",
        ].join(" ");
        if (eventSessionKey && eventAgentId && eventTarget) {
          try {
            const receipt = enqueueSessionEventForHost(stallNotice, {
              agentId: eventAgentId,
              sessionKey: eventSessionKey,
              source: "exec",
              expectedTarget: eventTarget,
              deliver: eventDelivery,
            });
            void receipt.settled.then((outcome) => {
              if (outcome.status === "failed") {
                cliBackendLog.warn(`CLI watchdog follow-up failed: ${outcome.error}`);
              }
            });
          } catch (error) {
            cliBackendLog.warn(`CLI watchdog follow-up rejected: ${formatErrorMessage(error)}`);
          }
        }
      }
      throw timeoutDecision.error;
    }
    if (result.reason === "overall-timeout") {
      const timeoutSeconds = Math.round(runParams.timeoutMs / 1000);
      throw createCliTimeoutError(
        failoverContext,
        {
          mode: "overall",
          timeoutSeconds,
          observedActivity: params.events.hasObservedCliActivity(),
          activeToolCount: params.events.activeParsedToolCount(),
          backgroundTaskCount: 0,
        },
        "cli_overall_timeout",
      );
    }
    const retryEmptyFailure = result.reason === "exit" && !params.events.hasObservedCliActivity();
    const stderr = Buffer.concat(stderrCapture.chunks, stderrCapture.bytes).toString("utf8").trim();
    throw withRejectedUsage(
      createCliExitFailoverError({
        context: failoverContext,
        classifyErrorCode: context.backendResolved.classifyErrorCode,
        candidates: [stderr, readStdout(), stderrDiagnostic, stdoutDiagnostic],
        retryEmptyFailure,
        resumeAtArg: retryEmptyFailure ? resumeAtArg : undefined,
        resumeCheckpointId,
      }),
    );
  }

  if (stdoutCapture.truncatedBytes > 0 && !streamedJsonlOutput && !compactionValidator) {
    throw createCliFailoverError(
      `CLI stdout exceeded ${CLI_RUNNER_OUTPUT_PARSE_BYTES} bytes; refusing to parse truncated output.`,
      "format",
      failoverContext,
    );
  }
  if (runParams.controlOperation === "compact") {
    if (!manualCompaction) {
      throw new Error(
        `CLI backend ${context.backendResolved.id} does not support manual compaction`,
      );
    }
    const validation =
      compactionValidator?.finish() ?? manualCompaction.validateOutput(readStdout());
    if (!validation.ok) {
      throw createCliFailoverError(validation.reason, "unknown", failoverContext);
    }
    return {
      text: "",
      rawText: "",
      sessionId: parsedStructuredOutput?.sessionId,
      ...(validation.compacted === false
        ? { nativeCompaction: { compactionCount: 0, compactionSkipReason: validation.reason } }
        : { resumeCheckpointId: validation.resumeCheckpointId }),
      diagnostics: { process: processDiagnostics },
      finalPromptText: params.prompt,
    };
  }
  const parsed = parsedStructuredOutput ?? parseOutput();
  const parsedError = createOutputFailoverError(parsed);
  if (parsedError) {
    if (
      parsedError.reason === "auth" &&
      reusedLiveProcess &&
      !requiredLiveGeneration &&
      params.useResume &&
      !sawNativeReply &&
      params.events.getToolSummary().calls === 0 &&
      !params.events.hasObservedCliActivity()
    ) {
      markCliReusedProcessAuthFailure(parsedError);
    }
    throw parsedError;
  }
  if (webSearch) {
    if (!completeSearch) {
      throw createCliFailoverError(
        "Claude CLI returned no complete structured WebSearch result.",
        "format",
        failoverContext,
      );
    }
    webSearch(searchResults);
  }
  const rawText = parsed.text;
  cliBackendLog.info(
    `cli turn: provider=${runParams.provider} model=${context.modelId} durationMs=${Date.now() - params.cliTurnStartedAt} ${formatCliBackendOutputDigest(rawText)}`,
  );
  return {
    ...transformCliResultText(parsed, context.backendResolved.textTransforms?.output),
    ...(terminalInterruption ? { terminalInterruption } : {}),
    diagnostics: { ...parsed.diagnostics, process: processDiagnostics },
    finalPromptText: params.prompt,
  };
}
