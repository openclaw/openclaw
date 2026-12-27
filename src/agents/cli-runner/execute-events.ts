import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ObservedToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { stripMixedSilentReplyTokens } from "../../auto-reply/reply/mixed-silent-reply-tokens.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { projectAgentToolActivity } from "../../infra/agent-activity-events.js";
import {
  emitAgentEvent,
  emitAgentEventWithAssistantSourceIfCurrent,
  type AgentAssistantProjection,
  type AgentAssistantSourceReceipt,
  type AgentEventStream,
} from "../../infra/agent-events.js";
import { emitTrustedDiagnosticEvent } from "../../infra/diagnostic-events.js";
import { markToolExecutionLivenessDiagnosticEvent } from "../../infra/diagnostic-tool-execution-liveness.js";
import { projectProgressCardChannelUpdate } from "../../session-cards/progress-card-channel-summary.js";
import { isAgentPlanProgressToolName } from "../../session-cards/progress-card-input.js";
import { projectAgentActivityItem } from "../agent-activity-presentation.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import {
  findSkillUsageMatch,
  recordSkillUsed,
  resolvedSkillUsageMatch,
} from "../agent-tools.before-tool-call.diagnostics.js";
import { peekAdjustedParamsForToolCall } from "../agent-tools.before-tool-call.js";
import type {
  CliCompactionDelta,
  CliOutput,
  CliStreamingDelta,
  CliThinkingDelta,
  CliThinkingProgress,
  CliToolInputDelta,
  CliToolResultDelta,
  CliToolUseStartDelta,
} from "../cli-output-contracts.js";
import { isClaudeForegroundAgentToolName } from "../cli-output-records.js";
import type { ToolSummaryTrace } from "../embedded-agent-runner/types.js";
import { extractToolErrorMessage, prepareToolResult } from "../embedded-agent-tool-results.js";
import { runAgentHarnessAfterToolCallHook } from "../harness/hook-helpers.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { resolveCliToolTerminalReason } from "../run-termination.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { isToolResultError } from "../tool-result-error.js";
import { settleRecreatedNotice } from "../worktrees/recreated-notice.js";
import { cliAssistantItemId, cliInterimAssistantItemId } from "./assistant-identity.js";
import type { CliToolTracking } from "./execute-tool-tracking.js";
import { normalizeCliToolName } from "./tool-policy.js";
import { recordCliTrajectoryEvent } from "./trajectory.js";
import type { PreparedCliRunContext } from "./types.js";

function resolveCliToolSource(name: string, kind?: CliToolUseStartDelta["kind"]): "core" | "mcp" {
  return kind === "mcp_tool_use" || name.startsWith("mcp__") ? "mcp" : "core";
}

function withPresentationDetails(result: unknown, presentation: Record<string, unknown>): unknown {
  if (isRecord(result) && Array.isArray(result.content)) {
    return { ...result, details: { ...asOptionalRecord(result.details), ...presentation } };
  }
  if (typeof result === "string" || typeof result === "number" || typeof result === "boolean") {
    return { content: [{ type: "text", text: String(result) }], details: presentation };
  }
  return result;
}

type CliNativeId = Parameters<typeof cliInterimAssistantItemId>[1];
export function createCliEventHandlers(params: {
  context: PreparedCliRunContext;
  toolTracking: CliToolTracking;
  getRunState: () => { failed: boolean; error: unknown };
}) {
  const context = params.context;
  const runParams = context.params;
  const emitLiveEvents = runParams.executionMode !== "side-question";
  let lastRawText = "";
  let liveTextOffset = 0;
  const assistantSource: AgentAssistantSourceReceipt = {
    itemId: cliAssistantItemId(runParams.runId),
  };
  const emitLiveEvent = (
    stream: AgentEventStream,
    data: () => Record<string, unknown>,
    source?: AgentAssistantSourceReceipt,
    projection?: AgentAssistantProjection,
  ) => {
    if (emitLiveEvents) {
      emitAgentEventWithAssistantSourceIfCurrent(
        { runId: runParams.runId, stream, data: data() },
        source,
        projection,
      );
    }
  };
  let observedCliActivity = false;
  let compactionActive = false;
  let nativeCompaction: NonNullable<CliOutput["nativeCompaction"]> | undefined;
  let onCompactionActiveChange: (() => void) | undefined;
  type ExecutionPhase =
    | "model_call_started"
    | "tool_execution_started"
    | "assistant_output_started";
  const signaledPhases = new Set<ExecutionPhase>();
  const signalExecutionPhase = (phase: ExecutionPhase) => {
    if (signaledPhases.has(phase)) {
      return;
    }
    signaledPhases.add(phase);
    settleRecreatedNotice(runParams.sessionKey, runParams);
    runParams.onExecutionPhase?.({
      phase,
      provider: runParams.provider,
      model: context.modelId,
      backend: context.backendResolved.id,
    });
  };
  let commentaryCounter = 0;
  let assistantVisibleText = "";
  let projectedVisibleText = "";
  const toolSummaryById = new Map<string, { failed: boolean; terminalObserved?: boolean }>();
  const toolArgsByCallId = new Map<
    string,
    {
      args: Record<string, unknown>;
      kind: CliToolUseStartDelta["kind"];
      tracked: boolean;
      startedAt: number;
    }
  >();
  const emitToolEvent = (
    data: Parameters<typeof projectAgentToolActivity>[0] & {
      result?: unknown;
      resultContentSource?: ObservedToolResultContentSource;
      followsAssistantText?: true;
    },
    execution?: { args: unknown; requestedArgs?: unknown },
  ) => {
    let item = projectAgentToolActivity({
      ...data,
      name: stripOpenClawMcpToolPrefix(data.name),
      args: execution ? execution.args : data.args,
    });
    if (execution?.args === undefined && execution?.requestedArgs !== undefined) {
      item = projectAgentActivityItem(item, { args: execution.requestedArgs });
    }
    const activity = { runId: runParams.runId, stream: "item", data: item };
    if (data.phase === "start") {
      emitAgentEvent(activity);
    }
    emitAgentEvent({
      runId: runParams.runId,
      stream: "tool",
      data: { ...data, name: stripOpenClawMcpToolPrefix(data.name) },
    });
    if (data.phase !== "start") {
      emitAgentEvent(activity);
    }
  };
  const toolSummaryNames = new Set<string>();
  const activeParsedTools = new Map<
    string,
    { startedAt: number; toolName: string; kind: CliToolUseStartDelta["kind"] }
  >();
  const recordToolSummary = (event: { toolCallId: string; name: string }, failed: boolean) => {
    let current = toolSummaryById.get(event.toolCallId);
    if (current) {
      current.failed ||= failed;
    } else {
      current = { failed };
      toolSummaryById.set(event.toolCallId, current);
    }
    if (event.name) {
      toolSummaryNames.add(event.name);
    }
    return current;
  };
  const getToolSummary = (): ToolSummaryTrace => ({
    calls: toolSummaryById.size,
    tools: [...toolSummaryNames],
    failures: Array.from(toolSummaryById.values()).filter((entry) => entry.failed).length,
  });
  const emitToolUseStart = (
    event: CliToolUseStartDelta,
    tracked: boolean,
    deadlineAtMs?: number,
  ) => {
    runParams.diagnosticOwner?.watchdogAttempt?.toolEvent({
      phase: "start",
      toolName: event.name,
      toolCallId: event.toolCallId,
      deadlineAtMs,
    });
    observedCliActivity = true;
    toolArgsByCallId.set(event.toolCallId, {
      args: event.args,
      kind: event.kind,
      tracked,
      startedAt: Date.now(),
    });
    recordToolSummary(event, false);
    recordCliTrajectoryEvent(context.trajectoryRecorder, "tool.call", {
      toolCallId: event.toolCallId,
      name: normalizeCliToolName(stripOpenClawMcpToolPrefix(event.name)),
      args: event.args,
    });
    signalExecutionPhase("tool_execution_started");
    if (tracked) {
      params.toolTracking.handleCliToolUseStart(event);
    }
    if (emitLiveEvents) {
      emitToolEvent({
        phase: "start",
        name: event.name,
        toolCallId: event.toolCallId,
        args: event.args,
        ...(event.followsAssistantText ? { followsAssistantText: true } : {}),
      });
    }
  };
  const readNativeSkillCommand = (args: Record<string, unknown> | undefined) =>
    typeof args?.skill === "string"
      ? context.claudeSkillsPlugin.skillCommands?.get(args.skill.trim())
      : undefined;
  const readNativeSkillUsage = (args: Record<string, unknown> | undefined) => {
    if (typeof args?.file_path !== "string") {
      return undefined;
    }
    return findSkillUsageMatch({
      toolName: "read",
      toolParams: { path: args.file_path },
      ctx: {
        ...(context.cwd ? { cwd: context.cwd } : {}),
        workspaceDir: context.workspaceDir,
        ...(runParams.skillsSnapshot ? { skillsSnapshot: runParams.skillsSnapshot } : {}),
      },
    });
  };
  const emitToolResult = (event: CliToolResultDelta, tracked: boolean) => {
    runParams.diagnosticOwner?.watchdogAttempt?.toolEvent({
      phase: "end",
      toolName: event.name,
      toolCallId: event.toolCallId,
    });
    observedCliActivity = true;
    const readResult = prepareToolResult(
      Array.isArray(event.result) ? { content: event.result } : event.result,
    );
    const summary = recordToolSummary(event, event.isError);
    const firstTerminal = !summary.terminalObserved;
    summary.terminalObserved = true;
    const loopbackOutcome = tracked
      ? params.toolTracking.resolveCliLoopbackTerminalOutcome(event.toolCallId)
      : undefined;
    if (context.trajectoryRecorder && firstTerminal) {
      recordCliTrajectoryEvent(context.trajectoryRecorder, "tool.result", {
        toolCallId: event.toolCallId,
        name: normalizeCliToolName(stripOpenClawMcpToolPrefix(event.name)),
        ...(loopbackOutcome
          ? {
              status: loopbackOutcome.outcome,
              ...(loopbackOutcome.outcome === "unknown"
                ? {}
                : { success: loopbackOutcome.outcome === "completed" }),
            }
          : { success: !(event.isError || isToolResultError(event.result)) }),
        result: readResult(),
      });
    }
    const loopbackCall = tracked
      ? params.toolTracking.resolveCliLoopbackCall(event.toolCallId)
      : undefined;
    const browserTab =
      !event.isError && stripOpenClawMcpToolPrefix(event.name) === "browser"
        ? loopbackCall?.browserTab
        : undefined;
    const presentation = {
      ...(browserTab === undefined ? {} : { browserTab }),
      ...(loopbackCall?.mcpConnect ? { mcpConnect: loopbackCall.mcpConnect } : {}),
    };
    const executedArgs = tracked ? params.toolTracking.handleCliToolResult(event) : undefined;
    const startedCall = toolArgsByCallId.get(event.toolCallId);
    toolArgsByCallId.delete(event.toolCallId);
    const nativeSkill =
      event.name === "Skill" && firstTerminal && !event.isError
        ? readNativeSkillCommand(startedCall?.args)
        : undefined;
    if (nativeSkill) {
      recordSkillUsed({
        ctx: runParams,
        match: resolvedSkillUsageMatch({ activation: "read", skill: nativeSkill }),
        toolName: event.name,
        toolCallId: event.toolCallId,
      });
    }
    if (
      normalizeCliToolName(event.name) === "read" &&
      event.name === stripOpenClawMcpToolPrefix(event.name) &&
      firstTerminal &&
      !event.isError
    ) {
      const nativeReadSkill = readNativeSkillUsage(
        asOptionalRecord(peekAdjustedParamsForToolCall(event.toolCallId, runParams.runId)) ??
          startedCall?.args,
      );
      if (nativeReadSkill) {
        recordSkillUsed({
          ctx: runParams,
          match: nativeReadSkill,
          toolName: event.name,
          toolCallId: event.toolCallId,
        });
      }
    }
    if (
      event.name.trim() &&
      firstTerminal &&
      !runParams.isolatedCompletion &&
      !loopbackOutcome &&
      stripOpenClawMcpToolPrefix(event.name) === event.name
    ) {
      const result = readResult();
      void runAgentHarnessAfterToolCallHook({
        toolName: normalizeCliToolName(event.name),
        toolCallId: event.toolCallId,
        runId: runParams.runId,
        agentId: runParams.agentId,
        sessionId: runParams.sessionId,
        sessionKey: runParams.sessionKey,
        channelId: runParams.currentChannelId,
        startArgs: executedArgs ?? startedCall?.args ?? {},
        result,
        ...(event.isError
          ? { error: extractToolErrorMessage(result) ?? "CLI tool execution failed" }
          : {}),
        startedAt: startedCall?.startedAt,
      }).catch(() => {});
    }
    if (emitLiveEvents) {
      const strippedName = stripOpenClawMcpToolPrefix(event.name);
      const resultContentSource =
        tracked && loopbackOutcome?.outcome !== "blocked"
          ? (context.resultContentSourceByToolName?.get(strippedName) ??
            loopbackOutcome?.resultContentSource ??
            (context.backendResolved
              .projectNativeToolAuthority?.([event.name])
              .some((capability) => capability === "web_search" || capability === "web_fetch")
              ? "network"
              : undefined))
          : undefined;
      if (resultContentSource && context.turnTaint) {
        context.turnTaint.observed = true;
      }
      const startedArgs = startedCall?.args;
      const planUpdate =
        tracked &&
        startedCall?.tracked &&
        !event.isError &&
        (!loopbackOutcome || loopbackOutcome.outcome === "completed") &&
        isAgentPlanProgressToolName(strippedName)
          ? projectProgressCardChannelUpdate(executedArgs ?? startedArgs)
          : undefined;
      if (planUpdate) {
        emitAgentEvent({
          runId: runParams.runId,
          stream: "plan",
          data: {
            phase: "update",
            title: "Plan updated",
            source: "openclaw",
            ...planUpdate,
          },
        });
      }
      emitToolEvent(
        {
          phase: "result",
          name: event.name,
          toolCallId: event.toolCallId,
          isError: event.isError,
          result:
            Object.keys(presentation).length === 0
              ? readResult()
              : withPresentationDetails(readResult(), presentation),
          ...(tracked && startedArgs ? { args: startedArgs } : {}),
          ...(resultContentSource ? { resultContentSource } : {}),
        },
        {
          args:
            executedArgs ??
            (startedCall?.kind === "tool_use" && !event.name.startsWith("mcp_")
              ? startedArgs
              : undefined),
          requestedArgs: startedArgs,
        },
      );
    }
  };
  const emitParsedToolUseStart = (event: CliToolUseStartDelta) => {
    const startedAt = Date.now();
    activeParsedTools.set(event.toolCallId, {
      startedAt,
      toolName: event.name,
      kind: event.kind,
    });
    const diagnosticEvent = {
      type: "tool.execution.started",
      runId: runParams.runId,
      sessionId: runParams.sessionId,
      ...(runParams.sessionKey ? { sessionKey: runParams.sessionKey } : {}),
      ...(runParams.agentId ? { agentId: runParams.agentId } : {}),
      toolName: event.name,
      toolSource: resolveCliToolSource(event.name, event.kind),
      toolOwner: "cli-runner",
      toolCallId: event.toolCallId,
    } as const;
    const timeoutMs = context.managedMcpToolTimeoutMs;
    const deadlineAtMs =
      timeoutMs !== undefined && event.name.startsWith("mcp__openclaw__")
        ? startedAt + timeoutMs
        : undefined;
    emitTrustedDiagnosticEvent(
      deadlineAtMs === undefined
        ? diagnosticEvent
        : markToolExecutionLivenessDiagnosticEvent(diagnosticEvent, { deadlineAtMs }),
    );
    emitToolUseStart(event, true, deadlineAtMs);
  };
  const emitParsedToolTerminal = (event: {
    toolCallId: string;
    name: string;
    isError: boolean;
    incomplete?: boolean;
  }) => {
    const activeTool = activeParsedTools.get(event.toolCallId);
    activeParsedTools.delete(event.toolCallId);
    const trustedOutcome = params.toolTracking.resolveCliLoopbackTerminalOutcome(event.toolCallId);
    const toolName = activeTool?.toolName ?? event.name;
    const now = Date.now();
    const trustedTerminalReason =
      trustedOutcome &&
      trustedOutcome.outcome !== "blocked" &&
      trustedOutcome.outcome !== "completed" &&
      trustedOutcome.outcome !== "unknown"
        ? trustedOutcome.outcome
        : undefined;
    const runState = params.getRunState();
    const terminalReason =
      trustedTerminalReason ??
      resolveCliToolTerminalReason({
        error: event.incomplete ? runState.error : undefined,
        abortSignal: runParams.abortSignal,
      });
    const useEnclosingTerminalReason =
      event.incomplete &&
      runState.failed &&
      activeTool !== undefined &&
      activeTool.kind !== "server_tool_use";
    const diagnosticBase = {
      runId: runParams.runId,
      sessionId: runParams.sessionId,
      ...(runParams.sessionKey ? { sessionKey: runParams.sessionKey } : {}),
      ...(runParams.agentId ? { agentId: runParams.agentId } : {}),
      toolName,
      toolSource: resolveCliToolSource(toolName, activeTool?.kind),
      toolOwner: "cli-runner",
      toolCallId: event.toolCallId,
      durationMs: Math.max(0, now - (activeTool?.startedAt ?? now)),
    };
    if (
      (trustedOutcome?.outcome === "unknown" && !useEnclosingTerminalReason) ||
      (event.incomplete && activeTool?.kind === "server_tool_use" && !trustedOutcome)
    ) {
      emitTrustedDiagnosticEvent({
        type: "tool.execution.error",
        ...diagnosticBase,
        errorCategory: "cli_tool_ambiguous",
        errorCode: "tool_outcome_unknown",
      });
      return;
    }
    const trustedFailure = trustedOutcome !== undefined && trustedOutcome.outcome !== "completed";
    emitTrustedDiagnosticEvent(
      trustedOutcome?.outcome === "blocked"
        ? {
            type: "tool.execution.blocked",
            ...diagnosticBase,
            deniedReason: trustedOutcome.deniedReason,
            reason: "blocked by before-tool policy",
          }
        : trustedFailure || (!trustedOutcome && event.isError)
          ? {
              type: "tool.execution.error",
              ...diagnosticBase,
              errorCategory:
                terminalReason === "cancelled"
                  ? "aborted"
                  : event.incomplete && (!trustedOutcome || useEnclosingTerminalReason)
                    ? "cli_tool_incomplete"
                    : "cli_tool",
              terminalReason,
            }
          : { type: "tool.execution.completed", ...diagnosticBase },
    );
  };
  const emitParsedToolResult = (event: CliToolResultDelta) => {
    emitParsedToolTerminal(event);
    emitToolResult(event, true);
  };
  const emitCliCompaction = (event: CliCompactionDelta) => {
    observedCliActivity = true;
    if (event.phase === "start" && compactionActive) {
      return;
    }
    if (event.phase === "end" && event.completed) {
      nativeCompaction = {
        compactionCount: (nativeCompaction?.compactionCount ?? 0) + 1,
        ...(event.tokensBefore !== undefined ? { compactionTokensBefore: event.tokensBefore } : {}),
        ...(event.tokensAfter !== undefined ? { compactionTokensAfter: event.tokensAfter } : {}),
      };
    }
    const previous = compactionActive;
    compactionActive = event.phase === "start";
    if (compactionActive !== previous) {
      onCompactionActiveChange?.();
    }
    emitLiveEvent("compaction", () => ({ ...event, backend: context.backendResolved.id }));
  };
  const finalizeParsedTools = () => {
    for (const [toolCallId, activeTool] of Array.from(activeParsedTools)) {
      emitParsedToolTerminal({
        toolCallId,
        name: activeTool.toolName,
        isError: true,
        incomplete: true,
      });
    }
  };
  const emitCliCommentaryText = (text: string, id?: CliNativeId) => {
    if (!emitLiveEvents || params.toolTracking.shouldSuppressAssistantOutput()) {
      return;
    }
    const prepared = prepareAgentRunTerminalReply({ rawText: text });
    const visibleText = applyPluginTextReplacements(
      prepared.text,
      context.backendResolved.textTransforms?.output,
    );
    if (!visibleText) {
      return;
    }
    commentaryCounter += 1;
    emitLiveEvent("item", () => ({
      kind: "preamble",
      itemId: id
        ? cliInterimAssistantItemId(runParams.runId, id)
        : `commentary-${runParams.runId}-${commentaryCounter}`,
      phase: "end",
      title: "commentary",
      status: "running",
      progressText: visibleText,
    }));
  };
  const normalizeVisibleAssistantText = (value: string) => {
    const candidate = value.trimStart().toUpperCase();
    const stripped = stripMixedSilentReplyTokens(value);
    const hidden =
      stripped === null &&
      (SILENT_REPLY_TOKEN.startsWith(candidate) || isSilentReplyText(candidate));
    return { hidden, sourceText: hidden ? "" : (stripped ?? value) };
  };
  const nativeReplyStarts = new Map<string, number>();
  const rebaseNativeReplies = (shift: number) => {
    const nextReplies = new Map<string, { key: string; end: number }>();
    for (const [id, r] of assistantSource.nativeReplies ?? []) {
      if (r.end > shift) {
        nextReplies.set(id, { ...r, end: r.end - shift });
        const start = nativeReplyStarts.get(id);
        if (start !== undefined) {
          nativeReplyStarts.set(id, Math.max(0, start - shift));
        }
      } else {
        nativeReplyStarts.delete(id);
      }
    }
    assistantSource.nativeReplies = nextReplies;
  };
  const emitCliAssistantDelta = (
    { text: rawText, delta, replace }: CliStreamingDelta,
    forceProjection = false,
  ) => {
    lastRawText = rawText;
    if (params.toolTracking.shouldSuppressAssistantOutput()) {
      return;
    }
    if (!forceProjection && !replace && (rawText || delta)) {
      runParams.diagnosticOwner?.watchdogAttempt?.progress("semantic", "cli:assistant");
      observedCliActivity = true;
      signalExecutionPhase("assistant_output_started");
    }
    const full = normalizeVisibleAssistantText(rawText);
    if (full.hidden && !replace && !forceProjection) {
      return;
    }
    let projection: AgentAssistantProjection | undefined;
    if (liveTextOffset > 0) {
      if (!projectedVisibleText && rawText.length > liveTextOffset) {
        const sep = /^\n{1,2}/.exec(rawText.slice(liveTextOffset))?.[0].length ?? 0;
        if (sep > 0) {
          liveTextOffset += sep;
          rebaseNativeReplies(sep);
        }
      }
      const sliced = normalizeVisibleAssistantText(rawText.slice(liveTextOffset));
      if (
        !forceProjection &&
        (replace || full.sourceText === assistantVisibleText) &&
        sliced.sourceText === projectedVisibleText
      ) {
        return;
      }
      projectedVisibleText = sliced.sourceText;
      projection = {
        itemId: assistantSource.itemId ?? cliAssistantItemId(runParams.runId),
        text: applyPluginTextReplacements(
          sliced.sourceText,
          context.backendResolved.textTransforms?.output,
        ),
        replace: forceProjection || replace === true,
      };
    } else if (!forceProjection && replace && full.sourceText === assistantVisibleText) {
      return;
    }
    const sourceDelta = full.sourceText.startsWith(assistantVisibleText)
      ? full.sourceText.slice(assistantVisibleText.length)
      : full.sourceText;
    assistantVisibleText = full.sourceText;
    const preparedText = applyPluginTextReplacements(
      full.sourceText,
      context.backendResolved.textTransforms?.output,
    );
    emitLiveEvent(
      "assistant",
      () => ({
        itemId: assistantSource.itemId,
        text: preparedText,
        delta:
          replace || forceProjection
            ? ""
            : applyPluginTextReplacements(
                sourceDelta,
                context.backendResolved.textTransforms?.output,
              ),
        ...(replace ? { replace } : {}),
      }),
      assistantSource,
      projection,
    );
  };
  const emitCliCompletedReply = (text: string, assistantMessageIndex: number) => {
    if (params.toolTracking.shouldSuppressAssistantOutput()) {
      return;
    }
    if (text) {
      runParams.diagnosticOwner?.watchdogAttempt?.progress("semantic", "cli:completed_reply");
      observedCliActivity = true;
    }
    assistantVisibleText = "";
    projectedVisibleText = "";
    const prepared = prepareAgentRunTerminalReply({ rawText: text });
    const visibleText = applyPluginTextReplacements(
      prepared.text,
      context.backendResolved.textTransforms?.output,
    );
    if (!visibleText) {
      return;
    }
    emitLiveEvent("assistant", () => ({
      assistantMessageIndex,
      completedText: visibleText,
    }));
  };

  const emitCliThinkingDelta = ({
    text,
    delta,
    isReasoningSnapshot,
    modelProgress,
  }: CliThinkingDelta) => {
    if (params.toolTracking.shouldSuppressAssistantOutput()) {
      return;
    }
    if (modelProgress) {
      signalExecutionPhase("model_call_started");
      if (text || delta) {
        signalExecutionPhase("assistant_output_started");
      }
      runParams.diagnosticOwner?.watchdogAttempt?.progressModel("cli:thinking");
    }
    if (text || delta) {
      observedCliActivity = true;
    }
    emitLiveEvent("thinking", () => ({
      text,
      delta,
      ...(isReasoningSnapshot ? { isReasoningSnapshot } : {}),
    }));
  };

  const emitCliThinkingProgress = ({ progressTokens, modelProgress }: CliThinkingProgress) => {
    if (!params.toolTracking.shouldSuppressAssistantOutput() && modelProgress) {
      signalExecutionPhase("model_call_started");
      if (progressTokens > 0) {
        signalExecutionPhase("assistant_output_started");
      }
      runParams.diagnosticOwner?.watchdogAttempt?.progressModel("cli:thinking_tokens");
    }
    observedCliActivity = true;
    emitLiveEvent("thinking", () => ({ progressTokens }));
  };

  const emitCliToolInputDelta = (progress: CliToolInputDelta) => {
    observedCliActivity = true;
    emitLiveEvent("tool", () => ({ phase: "input_delta", ...progress }));
  };

  return {
    emitLiveEvents,
    assistantSource,
    getLiveTextOffset: () => liveTextOffset,
    recordNativeReplyStreamed: (externalId: string, key: string, end: number, start?: number) => {
      if (
        emitLiveEvents &&
        !params.toolTracking.shouldSuppressAssistantOutput() &&
        end > liveTextOffset
      ) {
        (assistantSource.nativeReplies ??= new Map()).set(externalId, {
          key,
          end: end - liveTextOffset,
        });
        const relStart = Math.max(0, (start ?? 0) - liveTextOffset);
        const existingStart = nativeReplyStarts.get(externalId);
        nativeReplyStarts.set(
          externalId,
          existingStart === undefined ? relStart : Math.min(existingStart, relStart),
        );
      }
    },
    deleteNativeReplyStreamed: (externalId: string) => {
      assistantSource.nativeReplies?.delete(externalId);
      nativeReplyStarts.delete(externalId);
    },
    resetLiveAssistantText: (settledExternalIds: readonly string[]) => {
      let shift = 0;
      for (const externalId of settledExternalIds) {
        const entry = assistantSource.nativeReplies?.get(externalId);
        if (!entry || entry.end <= shift) {
          continue;
        }
        const start = nativeReplyStarts.get(externalId) ?? 0;
        if (
          start > shift &&
          /\S/.test(lastRawText.slice(liveTextOffset + shift, liveTextOffset + start))
        ) {
          break;
        }
        shift = entry.end;
      }
      if (shift === 0) {
        return;
      }
      liveTextOffset += shift;
      projectedVisibleText = "";
      rebaseNativeReplies(shift);
      emitCliAssistantDelta({ text: lastRawText, delta: "" }, true);
    },
    signalModelCallStarted: () => signalExecutionPhase("model_call_started"),
    emitCliToolInputDelta,
    emitCliDisplayToolUseStart: (event: CliToolUseStartDelta) => emitToolUseStart(event, false),
    emitCliDisplayToolResult: (event: CliToolResultDelta) => emitToolResult(event, false),
    emitParsedToolUseStart,
    emitParsedToolResult,
    emitCliCompaction,
    finalizeParsedTools,
    emitCliCommentaryText,
    emitCliAssistantDelta,
    emitCliCompletedReply,
    emitCliThinkingDelta,
    emitCliThinkingProgress,
    hasObservedCliActivity: () => observedCliActivity,
    hasActiveCompaction: () => compactionActive,
    setOnCompactionActiveChange: (listener: (() => void) | undefined) => {
      onCompactionActiveChange = listener;
    },
    activeParsedToolCount: () => activeParsedTools.size,
    isActiveForegroundAgentTool: (toolCallId: string) => {
      const tool = activeParsedTools.get(toolCallId);
      return tool !== undefined && isClaudeForegroundAgentToolName(tool.toolName);
    },
    getToolSummary,
    getNativeCompaction: () => nativeCompaction,
  };
}

export type CliEventHandlers = ReturnType<typeof createCliEventHandlers>;
