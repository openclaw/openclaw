import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import { stripSystemPromptCacheBoundary } from "@openclaw/ai/internal/shared";
import { clampPositiveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { emitAgentEventForRunContext } from "../../infra/agent-events.js";
import { registerAgentRunCapacityWait } from "../../infra/agent-run-capacity-wait.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { scheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import type { CliBackendTurnStatus } from "../../plugins/cli-backend-turn-status.types.js";
import type {
  CliBackendExecuteV2,
  CliBackendInputImage,
  CliBackendMessageInjection,
  CliBackendToolPermissionRequest,
  CliBackendToolPermissionResult,
  CliBackendTurnInterrupt,
  CliBackendUserInputRequest,
  CliBackendUserInputResult,
} from "../../plugins/cli-backend.types.js";
import { hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import { PRIVATE_SESSION_MEMORY_WRITE_REFUSAL } from "../../plugins/memory-audience.js";
import type { RunExit, TerminationReason } from "../../process/supervisor/types.js";
import { isHostGeneratedInputProvenance } from "../../sessions/input-provenance.js";
import type { ReplyBackendTurnStatus } from "../../sessions/session-controller.turn-status.types.js";
import type { SessionWatchdogWait } from "../../sessions/session-controller.watchdog.js";
import { getUserTurnTranscriptAdmissionOwner } from "../../sessions/user-turn-transcript-admission.js";
import { assertionSucceeds } from "../../shared/assertion.js";
import { recordAdjustedParamsForToolCall } from "../agent-tools.before-tool-call.js";
import { runBeforeToolCallHookForRun } from "../agent-tools.before-tool-call.policy.js";
import type { CliNativeReplyCallbacks, CliTerminalInterruption } from "../cli-output-contracts.js";
import { FailoverError, isSignalTimeoutReason } from "../failover-error.js";
import { withAgentQuestionAnswerAuthority } from "../harness/host-private-capabilities.js";
import { buildHarnessHostRequester } from "../harness/host-requester.js";
import { runStructuredInput } from "../harness/structured-input-execution.js";
import { compileStructuredInputQuestions } from "../harness/structured-input.js";
import { isMemoryFilePath } from "../private-memory-write.js";
import {
  createCliLiveSessionCapability,
  createSessionLimitError,
  finishCliLiveSessionTurn,
  getCliLiveSessionBeforeEncoding,
  holdWarmCliSession,
  prepareCliLiveSessionStart,
} from "./cli-live-session-registry.js";
import { createCliAbortError } from "./execute-node-claude.js";
import { closePluginIterator, waitForIteratorValue } from "./execute-plugin-iterator.js";
import { bindCliTurnStatus } from "./execute-plugin-status.js";
import { createCliPluginWatchdog } from "./execute-plugin-watchdog.js";
import { createSteeredCliMessageInjection } from "./execute-plugin.steered-transcript.js";
import { resolveCliExecutionInvocation } from "./execution-command.js";
import { attachCliReplyBackend } from "./execution-target.js";
import { createCliFailoverError as failover } from "./exit-error.js";
import { isBundledClaudeCliBackend } from "./helpers.js";
import { recordCliSubmittedInput } from "./input-attribution.js";
import * as noOutputPolicy from "./no-output-timeout-policy.js";
import { isCliNativeToolCallable, normalizeCliToolName } from "./tool-policy.js";
import { startCliPromptHook } from "./turn-admission.js";
import type { PreparedCliRunContext } from "./types.js";
import { prepareCliWorktreeCapability } from "./worktree-capability.js";

function denyTool(message: string): CliBackendToolPermissionResult {
  return { behavior: "deny", message };
}

export function buildCliToolHookContext(context: PreparedCliRunContext) {
  const run = context.params;
  const requester = buildHarnessHostRequester(run);
  return {
    ...(run.agentId ? { agentId: run.agentId } : {}),
    ...(run.config ? { config: run.config } : {}),
    cwd: context.cwd ?? context.workspaceDir,
    workspaceDir: context.workspaceDir,
    ...(run.sessionKey ? { sessionKey: run.sessionKey } : {}),
    sessionId: run.sessionId,
    runId: run.runId,
    ...(run.trigger ? { trigger: run.trigger } : {}),
    ...(run.approvalReviewerDeviceId
      ? { approvalReviewerDeviceId: run.approvalReviewerDeviceId }
      : {}),
    ...(run.currentChannelId ? { channelId: run.currentChannelId } : {}),
    ...(Object.keys(requester).length > 0 ? { requester } : {}),
    turnSourceChannel: run.messageChannel ?? run.messageProvider,
    turnSourceTo: run.chatId ?? run.currentChannelId,
    turnSourceAccountId: run.agentAccountId,
    turnSourceThreadId: run.currentThreadTs,
  };
}

function createPluginToolPermissionHandler(params: {
  context: PreparedCliRunContext;
  abortSignal: AbortSignal;
}): (request: CliBackendToolPermissionRequest) => Promise<CliBackendToolPermissionResult> {
  const run = params.context.params;

  return async (request) => {
    const signal = request.abortSignal
      ? AbortSignal.any([params.abortSignal, request.abortSignal])
      : params.abortSignal;
    try {
      signal.throwIfAborted();
    } catch {
      return denyTool("OpenClaw denied native tool use: the admitted run is no longer active.");
    }

    const toolName = request.toolName.trim();
    if (!toolName) {
      return denyTool("OpenClaw denied an unnamed native tool.");
    }
    const discoveryOnly = run.cliToolAvailability?.discovery?.includes(toolName) === true;
    if (!discoveryOnly && !isCliNativeToolCallable(run, toolName, params.context.backendResolved)) {
      return denyTool(`OpenClaw denied native tool ${toolName}: it is unavailable to this run.`);
    }

    const canonicalToolName = normalizeCliToolName(toolName);
    if (params.context.hostOwnedTools?.includes(canonicalToolName)) {
      return denyTool(`Use OpenClaw ${canonicalToolName}; its native equivalent is unavailable.`);
    }
    const nativeFileTool =
      ["read", "write", "edit"].includes(canonicalToolName) &&
      Object.hasOwn(request.toolInput, "file_path");
    let policyInput = request.toolInput;
    if (nativeFileTool) {
      const nativePath = request.toolInput.file_path;
      if (typeof nativePath !== "string") {
        return denyTool("OpenClaw denied native file tool use: invalid file path.");
      }
      if (Object.hasOwn(request.toolInput, "path") && request.toolInput.path !== nativePath) {
        return denyTool("OpenClaw denied native file tool use: conflicting file paths.");
      }
      policyInput = { ...request.toolInput, path: nativePath };
      if (canonicalToolName === "edit") {
        const { old_string: oldText, new_string: newText, edits } = request.toolInput;
        if (typeof oldText !== "string" || typeof newText !== "string") {
          return denyTool("OpenClaw denied native edit tool use: invalid replacement.");
        }
        if (
          edits !== undefined &&
          (!Array.isArray(edits) ||
            edits.length !== 1 ||
            !isRecord(edits[0]) ||
            edits[0].oldText !== oldText ||
            edits[0].newText !== newText)
        ) {
          return denyTool("OpenClaw denied native edit tool use: conflicting replacements.");
        }
        policyInput.edits = [{ oldText, newText }];
      }
    }

    const hookResult = await runBeforeToolCallHookForRun(
      {
        toolName: canonicalToolName,
        params: policyInput,
        ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
        signal,
        ctx: buildCliToolHookContext(params.context),
      },
      run.admittedRunContext?.operationalRunInstance,
    );
    if (hookResult.blocked) {
      return denyTool(hookResult.reason);
    }
    if (!isRecord(hookResult.params)) {
      return denyTool("OpenClaw denied native tool use: before_tool_call returned invalid input.");
    }
    let toolInput = hookResult.params;
    if (nativeFileTool) {
      if (typeof toolInput.path !== "string") {
        return denyTool("OpenClaw denied native file tool use: invalid rewritten file path.");
      }
      if (toolInput === policyInput) {
        toolInput = request.toolInput;
      } else {
        toolInput = { ...toolInput, file_path: toolInput.path };
        if (!Object.hasOwn(request.toolInput, "path")) {
          delete toolInput.path;
        }
        if (canonicalToolName === "edit") {
          const edits = toolInput.edits;
          if (
            !Array.isArray(edits) ||
            edits.length !== 1 ||
            !isRecord(edits[0]) ||
            typeof edits[0].oldText !== "string" ||
            typeof edits[0].newText !== "string"
          ) {
            return denyTool("OpenClaw denied an unrepresentable native edit rewrite.");
          }
          toolInput.old_string = edits[0].oldText;
          toolInput.new_string = edits[0].newText;
          if (!Object.hasOwn(request.toolInput, "edits")) {
            delete toolInput.edits;
          }
        }
      }
    }

    const mutationTarget = toolInput.file_path ?? toolInput.notebook_path;
    if (
      params.context.privateSession &&
      canonicalToolName !== "read" &&
      typeof mutationTarget === "string"
    ) {
      const writesMemory = await isMemoryFilePath(
        { root: params.context.workspaceDir },
        path.resolve(params.context.cwd ?? params.context.workspaceDir, mutationTarget),
      ).catch(() => undefined);
      if (writesMemory !== false) {
        return denyTool(
          writesMemory
            ? PRIVATE_SESSION_MEMORY_WRITE_REFUSAL
            : "OpenClaw denied a native file change in this private session: its path could not be checked against memory files.",
        );
      }
    }

    if (!discoveryOnly) {
      recordAdjustedParamsForToolCall(request.toolCallId, toolInput, run.runId);
    }
    return { behavior: "allow", updatedInput: toolInput };
  };
}

function cancelUserInput(message: string): CliBackendUserInputResult {
  return { status: "cancelled", message };
}

function createPluginUserInputHandler(params: {
  context: PreparedCliRunContext;
  abortSignal: AbortSignal;
  onPendingInput: (delta: 1 | -1) => void;
}): (request: CliBackendUserInputRequest) => Promise<CliBackendUserInputResult> {
  const run = params.context.params;
  return async (request) => {
    const signal = request.abortSignal
      ? AbortSignal.any([params.abortSignal, request.abortSignal])
      : params.abortSignal;
    try {
      signal.throwIfAborted();
    } catch {
      return cancelUserInput(
        "OpenClaw cancelled operator input: the admitted run is no longer active.",
      );
    }

    const toolName = request.toolName.trim();
    if (
      !toolName ||
      run.toolExecutionAllow ||
      (run.cliToolAvailability && !run.cliToolAvailability.native.includes(toolName))
    ) {
      return cancelUserInput(
        toolName
          ? `OpenClaw cancelled operator input from ${toolName}: it is unavailable to this run.`
          : "OpenClaw cancelled an unnamed operator input request.",
      );
    }
    if (request.questions.length === 0 || request.questions.length > 12) {
      return cancelUserInput("OpenClaw cancelled an invalid operator input request.");
    }

    const questionAuthority = params.context.bindQuestionAnswerAuthority?.(
      signal.throwIfAborted.bind(signal),
    );
    const assertQuestionActive = () => {
      signal.throwIfAborted();
      questionAuthority?.assertActive();
    };
    params.onPendingInput(1);
    try {
      const result = await withAgentQuestionAnswerAuthority(questionAuthority, () =>
        runStructuredInput({
          input: compileStructuredInputQuestions({
            questions: request.questions.map((question) => ({
              ...question,
              isSecret: false,
            })),
            intro: request.intro?.trim() || "Agent needs input:",
          }),
          sessionKey: run.sessionKey ?? run.sessionId,
          agentId: run.agentId,
          runId: run.runId,
          timeoutMs: run.timeoutMs,
          delivery: {
            onBlockReply: run.onBlockReply,
            onPartialReply: run.onPartialReply,
            onToolResult: run.onToolResult,
          },
          signal,
          isActive: () => assertionSucceeds(assertQuestionActive),
          questionId: request.toolCallId ? (batch) => `${request.toolCallId}:${batch}` : undefined,
        }),
      );
      try {
        assertQuestionActive();
      } catch {
        return cancelUserInput(
          "OpenClaw cancelled operator input: the admitted run closed before the answer was committed.",
        );
      }
      return result.status === "answered"
        ? { status: "answered", answers: result.answers }
        : cancelUserInput(
            result.message ??
              "OpenClaw cancelled operator input; continue with your best judgment.",
          );
    } catch {
      return cancelUserInput(
        "OpenClaw could not collect operator input; continue with your best judgment.",
      );
    } finally {
      params.onPendingInput(-1);
    }
  };
}

export function resolveLivePluginStart({ backendResolved }: PreparedCliRunContext) {
  return isBundledClaudeCliBackend(backendResolved) ? "activation" : "handoff";
}

export async function executePluginOwnedProcess(params: {
  context: PreparedCliRunContext;
  execute: CliBackendExecuteV2;
  executionCommand: string;
  executionArgv0?: string;
  executionArgs: readonly string[];
  env: Record<string, string>;
  prompt: string;
  images?: readonly CliBackendInputImage[];
  promptContext?: PreparedCliRunContext["promptContext"];
  useResume: boolean;
  forceNewSession?: boolean;
  sessionId?: string;
  noOutputTimeoutMs: number;
  consumeStdout: (chunk: string) => void;
  parsedTerminalCount?: () => number | undefined;
  onOutstandingWorkChange?: (active: boolean) => void;
  activeToolCount?: () => number;
  compactionActive?: () => boolean;
  setOnCompactionActiveChange?: (listener: (() => void) | undefined) => void;
  getActiveLoopbackAskUserDeadline?: () => number | undefined;
  setOnActiveLoopbackAskUserDeadlineChange?: (listener: (() => void) | undefined) => void;
  onNoOutputTimeout?: (error: FailoverError) => void;
  onInterrupted?: (reason: CliTerminalInterruption["reason"]) => boolean;
  saveUserMessage?: CliNativeReplyCallbacks["saveUserMessage"];
  mcpCapture?: {
    captureKey?: string;
    beginCapture: (captureKey: string | undefined, assertCurrent: () => void) => void;
    registerTurnInterrupt?: (interrupt: CliBackendTurnInterrupt | undefined) => void;
    waitForTurnInterrupt?: () => Promise<void>;
    onInputSubmitted?: (
      recorder?: PreparedCliRunContext["params"]["userTurnTranscriptRecorder"],
    ) => void;
  };
  liveSession?: {
    requiredGeneration?: string;
    onProcessActivated?: (reused: boolean) => void;
    encodeArgs?: () => readonly string[] | undefined;
  };
}): Promise<RunExit> {
  const run = params.context.params;
  const cwd = params.context.cwd ?? params.context.workspaceDir;
  const { command, leadingArgv } = resolveCliExecutionInvocation({
    command: params.executionCommand,
    cwd,
    env: params.env,
  });
  let executionArgs = [...leadingArgv, ...params.executionArgs];
  const encodeLiveArgs = params.liveSession?.encodeArgs;

  const startedAt = Date.now();
  const controller = new AbortController();
  const signal = run.abortSignal
    ? AbortSignal.any([controller.signal, run.abortSignal])
    : controller.signal;
  const termination: { reason: TerminationReason } = { reason: "exit" };
  const assertCaptureCurrent = () => {
    run.abortSignal?.throwIfAborted();
    if (termination.reason !== "exit") {
      signal.throwIfAborted();
    }
  };
  const outstanding = {
    approvals: 0,
    background: 0,
    observed: false,
    replayUnsafe: false,
  };
  const reportOutstandingWork = () => {
    const toolWork = outstanding.approvals > 0 || outstanding.background > 0;
    params.onOutstandingWorkChange?.(toolWork || (params.compactionActive?.() ?? false));
  };
  const updatePendingApproval = (delta: number) => {
    outstanding.approvals = Math.max(0, outstanding.approvals + delta);
    reportOutstandingWork();
  };
  let watchdog: ReturnType<typeof createCliPluginWatchdog> | undefined;

  let releaseCapacityWait: ReturnType<typeof registerAgentRunCapacityWait>;
  let slotWait: SessionWatchdogWait | undefined;
  let waitingForSlot = false;
  const onSlotWait = (waiting: boolean) => {
    waitingForSlot = waiting;
    if (waiting) {
      if (run.lifecycleGeneration) {
        releaseCapacityWait = registerAgentRunCapacityWait(run.runId, run.lifecycleGeneration);
      }
      slotWait = run.diagnosticOwner?.watchdogAttempt?.beginWait({
        kind: "runtime_owned",
        releaseStartsSemanticWindow: true,
        isCurrent: () => waitingForSlot && !signal.aborted,
      });
      watchdog?.reset();
    } else {
      releaseCapacityWait?.(run.abortSignal?.aborted ? "abandoned" : "admitted");
      releaseCapacityWait = undefined;
      slotWait?.close();
      slotWait = undefined;
      watchdog?.noteOutput();
    }
    const runContext = getAgentRunContext(run.runId);
    if (!runContext || run.executionMode === "side-question") {
      return;
    }
    emitAgentEventForRunContext(
      {
        runId: run.runId,
        sessionKey: run.sessionKey,
        stream: "run_status",
        data: waiting
          ? { phase: "waiting_for_model", reason: "slot" }
          : { phase: "starting_model" },
      },
      runContext,
    );
  };

  let messageInjection: CliBackendMessageInjection | undefined;
  let turnStatus: ReplyBackendTurnStatus | undefined;
  const detachReplyBackend = attachCliReplyBackend(
    run,
    () => {
      termination.reason = "manual-cancel";
      controller.abort(createCliAbortError(run.abortSignal));
    },
    {
      get turnStatus() {
        return turnStatus;
      },
      get supportsQueueMessageImages() {
        return messageInjection?.acceptsImages === true && !hasGlobalHooks("before_agent_run");
      },
      supportsTranscriptCommitWait: true,
      messageInjectionV2: createSteeredCliMessageInjection({
        getInjection: () => messageInjection,
        signal,
        context: params.context,
        saveUserMessage: params.saveUserMessage,
        onInputSubmitted: (recorder) => {
          if (run.senderIsOwner) {
            recordCliSubmittedInput(
              run.admittedRunContext.operationalRunInstance,
              run.replyOperation?.requesterPrincipalKey,
              recorder && getUserTurnTranscriptAdmissionOwner(recorder),
            );
          }
          params.mcpCapture?.onInputSubmitted?.(recorder);
        },
      }),
    },
  );

  let iterator: AsyncIterator<Record<string, unknown>> | undefined;
  let worktreeOwner: ReturnType<typeof prepareCliWorktreeCapability> | undefined;
  let liveSession: ReturnType<typeof createCliLiveSessionCapability> | undefined;
  let releaseWarmSession: (() => void) | undefined;
  let terminalResult: "none" | "success" | "error" = "none";
  try {
    const requestToolPermission = createPluginToolPermissionHandler({
      context: params.context,
      abortSignal: signal,
    });
    watchdog = createCliPluginWatchdog({
      provider: run.provider,
      model: params.context.modelId,
      sessionId: run.sessionId,
      lane: run.lane,
      overallTimeoutMs: clampPositiveTimerTimeoutMs(run.timeoutMs),
      noOutputTimeoutMs: clampPositiveTimerTimeoutMs(params.noOutputTimeoutMs),
      useResume: params.useResume,
      getActiveAskUserDeadline: params.getActiveLoopbackAskUserDeadline,
      activeToolCount: () => Math.max(params.activeToolCount?.() ?? 0, outstanding.approvals),
      backgroundTaskCount: () => outstanding.background,
      compactionActive: () => params.compactionActive?.() ?? false,
      waitingForSlot: () => waitingForSlot,
      hasObservedActivity: () => outstanding.observed,
      hasReplayUnsafeActivity: () => outstanding.replayUnsafe,
      onNoOutputTimeout: (error) => {
        termination.reason = "no-output-timeout";
        params.onNoOutputTimeout?.(error);
        controller.abort(error);
      },
      onOverallTimeout: () => {
        termination.reason = "overall-timeout";
        controller.abort(
          waitingForSlot
            ? createSessionLimitError(params.context, signal)
            : new Error("CLI plugin runtime exceeded its execution timeout."),
        );
      },
    });
    params.setOnActiveLoopbackAskUserDeadlineChange?.(() => watchdog?.reset());
    params.setOnCompactionActiveChange?.(() => reportOutstandingWork());

    watchdog.reset();
    if (params.liveSession) {
      const forceNewSession =
        params.forceNewSession ||
        (Boolean(params.context.preparedBackend.backend.resumeArgs?.length) && !params.useResume);
      if (!forceNewSession) {
        releaseWarmSession = holdWarmCliSession(params.context);
      }
      if (params.liveSession.requiredGeneration) {
        if (forceNewSession) {
          throw new Error("The required CLI live session cannot be replaced by a fresh process.");
        }
      } else {
        await prepareCliLiveSessionStart(params.context, signal, onSlotWait, forceNewSession);
      }
      signal.throwIfAborted();
      const createCapability = (beforeEncoding?: string) =>
        createCliLiveSessionCapability({
          beforeEncoding,
          context: params.context,
          argv: [command, ...executionArgs],
          argv0: params.executionArgv0,
          env: params.env,
          ...params.liveSession,
          onSlotWait,
          captureKey: params.mcpCapture?.captureKey,
          beginCapture: (captureKey) =>
            params.mcpCapture?.beginCapture(captureKey, assertCaptureCurrent),
          abortSignal: signal,
          claimResources: params.context.preparedBackend.claimLiveSessionResources,
        });
      liveSession = createCapability();
      if (encodeLiveArgs) {
        const beforeEncoding = liveSession.fingerprint;
        const previous = getCliLiveSessionBeforeEncoding(params.context);
        if (previous && previous !== beforeEncoding) {
          await liveSession.restart();
          signal.throwIfAborted();
        }
        await startCliPromptHook(run);
        signal.throwIfAborted();
        const encodedArgs = encodeLiveArgs();
        if (encodedArgs) {
          executionArgs = [...leadingArgv, ...encodedArgs];
          liveSession = createCapability(beforeEncoding);
        }
      }
    } else {
      params.mcpCapture?.beginCapture(params.mcpCapture.captureKey, assertCaptureCurrent);
    }
    const { prepareCredentialUse } = params.context.preparedBackend;
    worktreeOwner = prepareCliWorktreeCapability({
      context: params.context,
      signal,
    });
    const prepare = scheduledNoticePrompt(run.runId);
    if (
      liveSession &&
      (prepare ||
        run.onCommandStart ||
        encodeLiveArgs ||
        resolveLivePluginStart(params.context) === "handoff")
    ) {
      const current = liveSession.current();
      if (current && current.fingerprint !== liveSession.fingerprint) {
        await liveSession.restart();
        signal.throwIfAborted();
      }
    }
    if (prepare) {
      await prepare("transport");
    }
    if (liveSession && run.onCommandStart && !encodeLiveArgs) {
      await run.onCommandStart();
      signal.throwIfAborted();
    }
    const execution = params.execute({
      command,
      argv0: params.executionArgv0,
      args: executionArgs,
      cwd,
      env: params.env,
      prompt: params.prompt,
      images: params.images,
      ...(params.promptContext ? { promptContext: params.promptContext } : {}),
      ...(run.promptOrigin === "host" ||
      isHostGeneratedInputProvenance(run.inputProvenance) ||
      (params.promptContext?.forkInputImages?.length &&
        run.userTurnTranscriptRecorder?.getAdmissionReceipt())
        ? { promptOrigin: "host" as const }
        : {}),
      modelId: params.context.normalizedModel,
      systemPrompt: stripSystemPromptCacheBoundary(params.context.systemPrompt).trim(),
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      useResume: params.useResume,
      abortSignal: signal,
      ...(prepareCredentialUse
        ? { prepareCredentialUse: AsyncLocalStorage.bind(prepareCredentialUse) }
        : {}),
      timeoutMs: run.timeoutMs,
      ...(run.executionMode ? { executionMode: run.executionMode } : {}),
      ...(run.cliToolAvailability ? { toolAvailability: run.cliToolAvailability } : {}),
      ...(liveSession ? { liveSession } : {}),
      registerTurnStatus: AsyncLocalStorage.bind((status: CliBackendTurnStatus) => {
        const registration: ReplyBackendTurnStatus = bindCliTurnStatus(
          status,
          () => turnStatus === registration && !signal.aborted,
        );
        turnStatus = registration;
      }),
      registerTurnInterrupt: AsyncLocalStorage.bind((interrupt: CliBackendTurnInterrupt) => {
        params.mcpCapture?.registerTurnInterrupt?.({
          interrupt: async (reason) => {
            try {
              await interrupt.interrupt(reason);
            } catch (error) {
              controller.abort(error);
              throw error;
            }
          },
        });
      }),
      ...(detachReplyBackend
        ? {
            registerMessageInjection: AsyncLocalStorage.bind(
              (injection: CliBackendMessageInjection) => {
                messageInjection = injection;
              },
            ),
          }
        : {}),
      worktrees: worktreeOwner.capability,
      requestToolPermission: AsyncLocalStorage.bind(requestToolPermission),
      requestUserInput: AsyncLocalStorage.bind(
        createPluginUserInputHandler({
          context: params.context,
          abortSignal: signal,
          onPendingInput: updatePendingApproval,
        }),
      ),
    });
    const executionIterator = execution[Symbol.asyncIterator]();
    iterator = executionIterator;
    let next = await waitForIteratorValue(executionIterator, signal);

    for (;;) {
      if (next.done) {
        break;
      }
      if (!isRecord(next.value)) {
        outstanding.replayUnsafe = true;
        throw new Error("CLI plugin runtime emitted an invalid structured stream event.");
      }
      if (
        next.value.type === "system" &&
        next.value.subtype === "background_tasks_changed" &&
        Array.isArray(next.value.tasks)
      ) {
        outstanding.background = next.value.tasks.filter(isRecord).length;
        reportOutstandingWork();
      }
      const before = params.parsedTerminalCount?.();
      params.consumeStdout(`${JSON.stringify(next.value)}\n`);
      const accepted = before === undefined || params.parsedTerminalCount?.() !== before;
      if (next.value.type === "result" && next.value.openclaw_interim_result !== true && accepted) {
        terminalResult =
          terminalResult === "error" ||
          next.value.is_error === true ||
          (typeof next.value.subtype === "string" && next.value.subtype.startsWith("error_"))
            ? "error"
            : "success";
      }
      outstanding.observed = true;
      if (
        !(next.value.type === "system" && next.value.subtype === "init") &&
        next.value.type !== "command_lifecycle"
      ) {
        outstanding.replayUnsafe = true;
      }
      watchdog.noteOutput();
      next = await waitForIteratorValue(executionIterator, signal);
    }

    if (terminalResult === "none") {
      throw new Error("CLI plugin runtime completed without a terminal result.");
    }
    await params.mcpCapture?.waitForTurnInterrupt?.();
  } catch (error) {
    if (run.abortSignal?.aborted || termination.reason === "manual-cancel") {
      const reason = isSignalTimeoutReason(run.abortSignal?.reason) ? "timeout" : "aborted";
      if (!params.onInterrupted?.(reason)) {
        throw createCliAbortError(run.abortSignal);
      }
      termination.reason = "manual-cancel";
    }
    if (termination.reason === "overall-timeout" && waitingForSlot) {
      throw controller.signal.reason;
    }
    if (termination.reason === "exit" && terminalResult !== "error") {
      if (
        params.liveSession?.requiredGeneration &&
        noOutputPolicy.isReplaySafeCliResumeControlOnly(
          params.useResume,
          outstanding.replayUnsafe,
          Boolean(outstanding.approvals || outstanding.background || params.activeToolCount?.()),
        )
      ) {
        try {
          liveSession?.current();
        } catch (sessionError) {
          if (sessionError instanceof FailoverError && sessionError.reason === "session_expired") {
            const { code, message, reason } = sessionError;
            throw failover(message, reason, sessionError, { cause: error, code });
          }
        }
      }
      throw error;
    }
  } finally {
    releaseCapacityWait?.();
    slotWait?.close();
    turnStatus = undefined;
    params.mcpCapture?.registerTurnInterrupt?.(undefined);
    watchdog?.dispose();
    params.setOnActiveLoopbackAskUserDeadlineChange?.(undefined);
    params.setOnCompactionActiveChange?.(undefined);
    params.onOutstandingWorkChange?.(false);
    controller.abort(new Error("CLI plugin runtime turn is no longer active."));
    detachReplyBackend?.();
    try {
      await closePluginIterator(iterator);
    } finally {
      if (params.liveSession) {
        releaseWarmSession?.();
        finishCliLiveSessionTurn(signal);
      }
      await worktreeOwner?.settle();
    }
  }

  return {
    reason: termination.reason,
    exitCode: termination.reason === "exit" ? 0 : null,
    exitSignal: null,
    durationMs: Date.now() - startedAt,
    stdout: "",
    stderr: "",
    timedOut:
      termination.reason === "overall-timeout" || termination.reason === "no-output-timeout",
    noOutputTimedOut: termination.reason === "no-output-timeout",
  };
}
