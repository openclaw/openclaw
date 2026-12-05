import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ObservedToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { stripMixedSilentReplyTokens } from "../../auto-reply/reply/mixed-silent-reply-tokens.js";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "../../auto-reply/tokens.js";
import { projectAgentToolActivity } from "../../infra/agent-activity-events.js";
import { emitAgentEvent, type AgentEventStream } from "../../infra/agent-events.js";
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
import { getRunTurnTaintOwner } from "../embedded-agent-runner/run/turn-taint-state.js";
import type { ToolSummaryTrace } from "../embedded-agent-runner/types.js";
import { extractToolErrorMessage, prepareToolResult } from "../embedded-agent-tool-results.js";
import { runAgentHarnessAfterToolCallHook } from "../harness/hook-helpers.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import { resolveCliToolTerminalReason } from "../run-termination.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { isToolResultError } from "../tool-result-error.js";
import { cliAssistantItemId } from "./assistant-identity.js";
import type { CliToolTracking } from "./execute-tool-tracking.js";
import { normalizeCliToolName } from "./tool-policy.js";
import { recordCliTrajectoryEvent } from "./trajectory.js";
import type { PreparedCliRunContext } from "./types.js";

const NATIVE_NETWORK_CAPABILITIES = new Set(["web_search", "web_fetch"]);
const NATIVE_NETWORK_TOOL_NAMES = new Set([
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
  "google_web_search",
]);

function resolveCliToolResultContentSource(
  context: PreparedCliRunContext,
  eventName: string,
  tracked: boolean,
  loopbackSource: ObservedToolResultContentSource | undefined,
): ObservedToolResultContentSource | undefined {
  const strippedName = stripOpenClawMcpToolPrefix(eventName);
  if (tracked) {
    const prepared = context.resultContentSourceByToolName?.get(strippedName) ?? loopbackSource;
    if (prepared) {
      return prepared;
    }
  }
  if (strippedName !== eventName) {
    return undefined;
  }
  const capabilities = context.backendResolved.projectNativeToolAuthority?.([strippedName]);
  if (capabilities?.some((capability) => NATIVE_NETWORK_CAPABILITIES.has(capability))) {
    return "network";
  }
  return NATIVE_NETWORK_TOOL_NAMES.has(strippedName.trim().toLowerCase()) ? "network" : undefined;
}

function resolveCliToolSource(name: string, kind?: CliToolUseStartDelta["kind"]): "core" | "mcp" {
  return kind === "mcp_tool_use" || name.startsWith("mcp__") ? "mcp" : "core";
}

// Live tool output text is read only from content block arrays; other shapes stay untouched.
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
  const emitLiveEvent = (stream: AgentEventStream, data: () => Record<string, unknown>) => {
    if (emitLiveEvents) {
      emitAgentEvent({ runId: runParams.runId, stream, data: data() });
    }
  };
  let observedCliActivity = false;
  let compactionActive = false;
  // One owner for native compaction facts: the published end event, the run's count, and its sizes.
  let nativeCompaction: NonNullable<CliOutput["nativeCompaction"]> | undefined;
  let onCompactionActiveChange: (() => void) | undefined;
  const signaledPhases = new Set<"tool_execution_started" | "assistant_output_started">();
  const signalExecutionPhase = (phase: "tool_execution_started" | "assistant_output_started") => {
    if (signaledPhases.has(phase)) {
      return;
    }
    signaledPhases.add(phase);
    runParams.onExecutionPhase?.({
      phase,
      provider: runParams.provider,
      model: context.modelId,
      backend: context.backendResolved.id,
    });
  };
  let commentaryCounter = 0;
  let assistantVisibleText = "";
  const toolSummaryById = new Map<string, { failed: boolean; terminalObserved?: boolean }>();
  // CLI results report an outcome without repeating the request, so the terminal
  // progress event would otherwise describe the output instead of the command.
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
      // Requested arguments can identify a quiet poll without proving command execution.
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
    // Empty arguments are meaningful: progress-card calls use {} to clear the card.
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
  // Native reads bypass the OpenClaw read wrapper, so its skill matcher never runs for
  // them; resolve the same match here from the terminal result of the CLI's own Read tool.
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
    // Claude reports content blocks bare; OpenClaw tool results carry them as `content`.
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
        // The host's outcome survives CLI replies that cannot disambiguate parallel calls.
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
    // Resolve presentation metadata before the result retires loopback correlation. Claude
    // relays only content, so the browser tab and the sign-in action come from the capture.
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
    // Claude loads plugin skills through its own Skill tool, which never passes the
    // OpenClaw tool wrapper; map the materialized command back to its canonical SKILL.md.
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
    // Native file reads also skip the OpenClaw read wrapper; successful reads of a known
    // skill's SKILL.md still owe a usage receipt. Bridged loopback tools keep their mcp__
    // name and are already recorded by the gateway wrapper, so only native names count.
    if (
      normalizeCliToolName(event.name) === "read" &&
      event.name === stripOpenClawMcpToolPrefix(event.name) &&
      firstTerminal &&
      !event.isError
    ) {
      // A before_tool_call hook may rewrite the request before execution; the approved
      // arguments name the file that was actually read, so prefer them over the streamed
      // start arguments and fall back when no approved snapshot exists. The non-consuming
      // peek preserves the later after-tool bookkeeping that owns the retained snapshot.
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
    // Gateway owns loopback completion even when CLI correlation is absent or ambiguous.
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
    const strippedName = stripOpenClawMcpToolPrefix(event.name);
    // A blocked, cancelled or trusted-preflight-failed loopback call returned a host
    // refusal, not network content.
    const resultContentSource =
      loopbackOutcome?.outcome === "blocked" ||
      loopbackOutcome?.outcome === "cancelled" ||
      loopbackOutcome?.trustedPreflightFailure
        ? undefined
        : resolveCliToolResultContentSource(
            context,
            event.name,
            tracked,
            loopbackOutcome?.resultContentSource,
          );
    if (
      resultContentSource === "network" &&
      !runParams.isolatedCompletion &&
      !runParams.abortSignal?.aborted
    ) {
      getRunTurnTaintOwner(runParams.admittedRunContext?.operationalRunInstance)?.observe({
        toolName: normalizeCliToolName(strippedName),
        resultContentSource,
      });
    }
    if (emitLiveEvents) {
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
        // An ambiguous MCP loopback has no authoritative executed args; native tools do.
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
    // Claude enforces this MCP response timeout. Keep recovery behind that
    // deadline while the request is still in the CLI's own tool runtime.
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
    // Incomplete client/MCP tools inherit the enclosing failed run even when
    // the loopback disconnect is ambiguous. Server-native tools do not.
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
    // Claude Code resends its `compacting` status every 30 s while one compaction
    // runs. The activity above feeds the watchdog; publish only the first start.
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
    // Native compaction is silent but busy: the no-output watchdog reads this
    // between phase boundaries, so an end event must always clear the flag,
    // even for a failed compaction (`completed: false`).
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
      // The JSONL parser flushes a complete pre-tool text segment here.
      // Mark its boundary so channels can safely create their first notification.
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
    const candidate = text.trimStart().toUpperCase();
    const stripped = stripMixedSilentReplyTokens(text);
    const hidden =
      stripped === null &&
      (SILENT_REPLY_TOKEN.startsWith(candidate) || isSilentReplyText(candidate));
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
    emitLiveEvent("assistant", () => ({
      itemId: cliAssistantItemId(runParams.runId),
      text: preparedText,
      delta: replace
        ? ""
        : applyPluginTextReplacements(sourceDelta, context.backendResolved.textTransforms?.output),
      ...(replace ? { replace } : {}),
    }));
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

  // Emit-always: thinking reaches the event bus and session archive like the
  // embedded reasoning stream; /reasoning and /verbose gate presentation only.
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
    emitCliToolInputDelta,
    // Display-only native events never enter host-tool correlation or delivery accounting.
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
