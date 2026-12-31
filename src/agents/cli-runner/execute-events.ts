import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ObservedToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { stripMixedSilentReplyTokens } from "../../auto-reply/reply/mixed-silent-reply-tokens.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { projectAgentToolActivity } from "../../infra/agent-activity-events.js";
import {
  emitAgentEvent,
  emitAgentEventWithAssistantSourceIfCurrent,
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
import { cliAssistantItemId } from "./assistant-identity.js";
import {
  evictOldestEntries,
  MAX_RETAINED_TOOL_ARG_CHARS,
  MAX_TRACKED_TOOL_NAMES,
  MAX_TRACKED_TOOL_SUMMARIES,
  MAX_UNFINISHED_TOOL_CALLS,
  measureToolArgChars,
} from "./execute-event-retention.js";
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

export function createCliEventHandlers(params: {
  context: PreparedCliRunContext;
  toolTracking: CliToolTracking;
  getRunState: () => { failed: boolean; error: unknown };
}) {
  const context = params.context;
  const runParams = context.params;
  const emitLiveEvents = runParams.executionMode !== "side-question";
  const assistantSource: AgentAssistantSourceReceipt = {
    itemId: cliAssistantItemId(runParams.runId),
  };
  const emitLiveEvent = (
    stream: AgentEventStream,
    data: () => Record<string, unknown>,
    source?: AgentAssistantSourceReceipt,
  ) => {
    if (emitLiveEvents) {
      emitAgentEventWithAssistantSourceIfCurrent(
        { runId: runParams.runId, stream, data: data() },
        source,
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
  // Bounded; see `execute-event-retention.ts`. The counts a summary reports are
  // kept as running totals instead of being read off this map's size, so FIFO
  // eviction costs recent-call dedup rather than corrupting the trace.
  const toolSummaryById = new Map<string, { failed: boolean; terminalObserved?: boolean }>();
  let toolCallCount = 0;
  let toolFailureCount = 0;
  // CLI results report an outcome without repeating the request, so the terminal
  // progress event would otherwise describe the output instead of the command.
  // Bounded twice: by how many calls may be outstanding at once, and by how many
  // argument characters all of them together may retain.
  const toolArgsByCallId = new Map<
    string,
    {
      args: Record<string, unknown>;
      argChars: number;
      kind: CliToolUseStartDelta["kind"];
      tracked: boolean;
      startedAt: number;
    }
  >();
  let retainedToolArgChars = 0;
  const releaseStartArgs = (toolCallId: string) => {
    const retained = toolArgsByCallId.get(toolCallId);
    if (!retained) {
      return undefined;
    }
    retainedToolArgChars -= retained.argChars;
    toolArgsByCallId.delete(toolCallId);
    return retained;
  };
  /**
   * Eviction, as opposed to a call finishing. The two holders of a start's
   * decoded arguments keep different sets under pressure — this map evicts
   * oldest-first, while the tracking side refuses new entries and keeps its
   * oldest — so an evicted entry whose arguments the tracking still held would
   * leave the two retaining DISJOINT sets, i.e. twice the intended bound. The
   * single retention decision has to follow the arguments here too.
   */
  const evictStartArgs = (toolCallId: string) => {
    const evicted = releaseStartArgs(toolCallId);
    if (evicted?.tracked && evicted.argChars > 0) {
      params.toolTracking.dropRetainedToolArgs(toolCallId);
    }
  };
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
      if (failed && !current.failed) {
        current.failed = true;
        toolFailureCount += 1;
      }
    } else {
      current = { failed };
      toolSummaryById.set(event.toolCallId, current);
      toolCallCount += 1;
      if (failed) {
        toolFailureCount += 1;
      }
      evictOldestEntries(toolSummaryById, MAX_TRACKED_TOOL_SUMMARIES);
    }
    if (event.name) {
      toolSummaryNames.add(event.name);
      evictOldestEntries(toolSummaryNames, MAX_TRACKED_TOOL_NAMES);
    }
    return current;
  };
  const getToolSummary = (): ToolSummaryTrace => ({
    calls: toolCallCount,
    tools: [...toolSummaryNames],
    failures: toolFailureCount,
  });
  /** Retains what this call's terminal event will need, within the run's bounds. */
  const rememberStartArgs = (event: CliToolUseStartDelta, tracked: boolean): boolean => {
    releaseStartArgs(event.toolCallId);
    // Empty arguments are meaningful: progress-card calls use {} to clear the card.
    const argChars = measureToolArgChars(event.args);
    // Over the aggregate bound the correlation entry still exists — the result
    // path reads `kind`, `tracked` and `startedAt` from it — but the arguments
    // it would have retained are not held. The start event below already carried
    // the real arguments downstream; what degrades is the terminal event's
    // argument echo, on a stream that is already pathological.
    const retainArgs = retainedToolArgChars + argChars <= MAX_RETAINED_TOOL_ARG_CHARS;
    toolArgsByCallId.set(event.toolCallId, {
      args: retainArgs ? event.args : {},
      argChars: retainArgs ? argChars : 0,
      kind: event.kind,
      tracked,
      startedAt: Date.now(),
    });
    if (retainArgs) {
      retainedToolArgChars += argChars;
    }
    evictOldestEntries(toolArgsByCallId, MAX_UNFINISHED_TOOL_CALLS, evictStartArgs);
    return retainArgs;
  };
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
    const retainedArgs = rememberStartArgs(event, tracked);
    recordToolSummary(event, false);
    recordCliTrajectoryEvent(context.trajectoryRecorder, "tool.call", {
      toolCallId: event.toolCallId,
      name: normalizeCliToolName(stripOpenClawMcpToolPrefix(event.name)),
      args: event.args,
    });
    signalExecutionPhase("tool_execution_started");
    if (tracked) {
      // Ordered: loopback correlation and messaging-delivery evidence are both
      // decided inside this call from the real arguments, so the retention drop
      // has to come after it rather than by handing it emptied arguments.
      params.toolTracking.handleCliToolUseStart(event);
      if (!retainedArgs) {
        // Both maps hold the SAME decoded object, so releasing only one frees
        // nothing. One decision, applied to every consumer that would retain it.
        params.toolTracking.dropRetainedToolArgs(event.toolCallId);
      }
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
    const startedCall = releaseStartArgs(event.toolCallId);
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
    // Refuse-new rather than FIFO: the oldest entry here is the long-running
    // foreground `Agent` call that `isActiveForegroundAgentTool` needs so its
    // attributed subagent progress keeps renewing the recovery clock. Evicting
    // it would re-create the abort this branch exists to prevent. Past the cap a
    // new tool is simply not tracked; its terminal still fires, through the same
    // `activeTool === undefined` path a `server_tool_use` result already takes.
    if (
      activeParsedTools.has(event.toolCallId) ||
      activeParsedTools.size < MAX_UNFINISHED_TOOL_CALLS
    ) {
      activeParsedTools.set(event.toolCallId, {
        startedAt,
        toolName: event.name,
        kind: event.kind,
      });
    }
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
  const emitCliCommentaryText = (text: string) => {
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
      itemId: `commentary-${runParams.runId}-${commentaryCounter}`,
      phase: "end",
      title: "commentary",
      status: "running",
      progressText: visibleText,
    }));
  };
  const emitCliAssistantDelta = ({ text, delta, replace }: CliStreamingDelta) => {
    if (params.toolTracking.shouldSuppressAssistantOutput()) {
      return;
    }
    if (!replace && (text || delta)) {
      runParams.diagnosticOwner?.watchdogAttempt?.progress("semantic", "cli:assistant");
      observedCliActivity = true;
      signalExecutionPhase("assistant_output_started");
    }
    const candidate = text.trimStart();
    const stripped = stripMixedSilentReplyTokens(text);
    const hidden =
      stripped === null &&
      (isSilentReplyText(candidate) ||
        (candidate.length <= SILENT_REPLY_TOKEN.length &&
          SILENT_REPLY_TOKEN.startsWith(candidate.toUpperCase())));
    if (hidden && !replace) {
      return;
    }
    const sourceText = hidden ? "" : (stripped ?? text);
    if (replace && sourceText === assistantVisibleText) {
      return;
    }
    const sourceDelta = sourceText.startsWith(assistantVisibleText)
      ? sourceText.slice(assistantVisibleText.length)
      : sourceText;
    assistantVisibleText = sourceText;
    const preparedText = applyPluginTextReplacements(
      sourceText,
      context.backendResolved.textTransforms?.output,
    );
    emitLiveEvent(
      "assistant",
      () => ({
        itemId: assistantSource.itemId,
        text: preparedText,
        delta: replace
          ? ""
          : applyPluginTextReplacements(
              sourceDelta,
              context.backendResolved.textTransforms?.output,
            ),
        ...(replace ? { replace } : {}),
      }),
      assistantSource,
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
    // The retention caps in `execute-event-retention.ts` are deliberately NOT
    // exported as counters. They are observable from what this consumer emits
    // and from what the run exports as evidence: a refused tool call echoes no
    // arguments, a reduced send keeps its routing facts and loses its body.
    // Tests and the proof harness assert those, plus retained heap, instead of
    // a production measurement seam.
    isActiveForegroundAgentTool: (toolCallId: string) => {
      const tool = activeParsedTools.get(toolCallId);
      return tool !== undefined && isClaudeForegroundAgentToolName(tool.toolName);
    },
    getToolSummary,
    getNativeCompaction: () => nativeCompaction,
  };
}

export type CliEventHandlers = ReturnType<typeof createCliEventHandlers>;
