import {
  asOptionalObjectRecord,
  asOptionalRecord as readRecordField,
} from "@openclaw/normalization-core/record-coerce";
import { readStringValue } from "@openclaw/normalization-core/string-coerce";
import {
  type AgentCommandOutputEventData,
  projectAgentToolActivity,
} from "../infra/agent-activity-events.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { readAutomationDisplayState } from "../infra/agent-run-registry.automation.js";
import { peekAdjustedParamsForToolCall } from "./agent-tools.before-tool-call.state.js";
import { extractLiveExecOutput } from "./embedded-agent-subscribe.handlers.tools.results.js";
import {
  buildCommandItemId,
  buildCommandItemTitle,
  emitAgentEventCallbackBestEffort,
  emitToolActivityEvent,
  emitTrackedItemEvent,
  isExecToolName,
} from "./embedded-agent-subscribe.handlers.tools.start.js";
import type {
  ExecLiveItemMetadata,
  ToolHandlerContext,
} from "./embedded-agent-subscribe.handlers.types.js";
import {
  capLiveExecResult,
  sanitizeToolResult,
  truncateLiveExecOutput,
} from "./embedded-agent-tool-results.js";
import type { AgentEvent } from "./runtime/index.js";
import { normalizeToolPolicyName } from "./tool-policy.js";
import { buildToolStartKey, toolStartData } from "./tool-start-data.js";

const LIVE_EXEC_UPDATE_MIN_INTERVAL_MS = 250;

function readChannelToolProgress(result: unknown): string | undefined {
  const progress = readRecordField(asOptionalObjectRecord(result)?.progress);
  if (progress?.visibility !== "channel" || progress.privacy !== "public") {
    return undefined;
  }
  const text = readStringValue(progress.text)?.trim();
  return text ? truncateLiveExecOutput(text) : undefined;
}

function prepareLiveExecUpdate(
  ctx: ToolHandlerContext,
  toolCallId: string,
  partialResult: unknown,
  itemMetadata: ExecLiveItemMetadata,
): { update?: { result: unknown; output?: string }; emitItems: boolean } {
  const now = Date.now();
  const state = (ctx.state.execLiveUpdateStateById ??= new Map());
  const previous = state.get(toolCallId);
  if (previous && now - previous.lastEmittedAtMs < LIVE_EXEC_UPDATE_MIN_INTERVAL_MS) {
    const emitItems =
      previous.itemMetadata.name !== itemMetadata.name ||
      previous.itemMetadata.meta !== itemMetadata.meta ||
      previous.itemMetadata.commandBearing !== itemMetadata.commandBearing ||
      previous.itemMetadata.hideFromChannelProgress !== itemMetadata.hideFromChannelProgress;
    if (emitItems) {
      previous.itemMetadata = itemMetadata;
    }
    return { emitItems };
  }
  const sanitizedResult = sanitizeToolResult(partialResult);
  const output = extractLiveExecOutput(sanitizedResult);
  const result = capLiveExecResult(sanitizedResult);
  state.set(toolCallId, { lastEmittedAtMs: Date.now(), itemMetadata });
  return { update: { result, output }, emitItems: true };
}

export function handleToolExecutionUpdate(
  ctx: ToolHandlerContext,
  evt: AgentEvent & {
    toolName: string;
    toolCallId: string;
    partialResult?: unknown;
    hideFromChannelProgress?: boolean;
  },
) {
  const toolName = normalizeToolPolicyName(evt.toolName);
  const toolCallId = evt.toolCallId;
  const startData = toolStartData.get(buildToolStartKey(ctx.params.runId, toolCallId));
  const parentToolCallId = startData?.parentToolCallId;
  const args = peekAdjustedParamsForToolCall(toolCallId, ctx.params.runId) ?? startData?.args;
  if (startData && evt.hideFromChannelProgress === true) {
    startData.hideFromChannelProgress = true;
  }
  const explicitHideFromChannelProgress =
    evt.hideFromChannelProgress === true || startData?.hideFromChannelProgress === true;
  const routineAutomation = readAutomationDisplayState(ctx.params.runId) !== "ordinary";
  const partial = evt.partialResult;
  const isExecTool = isExecToolName(toolName);
  const toolMeta = ctx.state.toolMetaById.get(toolCallId);
  const execProgress = isExecTool
    ? prepareLiveExecUpdate(ctx, toolCallId, partial, {
        name: toolName,
        meta: toolMeta?.meta,
        commandBearing: toolMeta?.commandBearing,
        hideFromChannelProgress: explicitHideFromChannelProgress || routineAutomation,
      })
    : undefined;
  const execUpdate = execProgress?.update;
  const liveResult = isExecTool ? execUpdate?.result : sanitizeToolResult(partial);
  const toolProgress = isExecTool ? undefined : readChannelToolProgress(liveResult);
  const hideFromChannelProgress =
    explicitHideFromChannelProgress || (routineAutomation && !toolProgress);
  const replacedWhileRunning =
    ctx.state.toolActivityPresentation.isReplacedWhileRunning(toolCallId);
  const routedTargetId =
    replacedWhileRunning && toolProgress
      ? ctx.state.toolActivityPresentation.resolveRunningProgressTargetId(toolCallId)
      : undefined;
  const targetStartData = routedTargetId
    ? toolStartData.get(buildToolStartKey(ctx.params.runId, routedTargetId))
    : undefined;
  const targetMeta = routedTargetId ? ctx.state.toolMetaById.get(routedTargetId) : undefined;
  const targetArgs = routedTargetId
    ? (peekAdjustedParamsForToolCall(routedTargetId, ctx.params.runId) ?? targetStartData?.args)
    : undefined;
  const targetToolName = routedTargetId ? (targetStartData?.toolName ?? toolName) : toolName;
  const itemData = routedTargetId
    ? {
        ...projectAgentToolActivity({
          toolCallId: routedTargetId,
          name: targetToolName,
          phase: "update",
          args: targetArgs,
          meta: targetMeta?.meta,
          hideFromChannelProgress,
        }),
        commandBearing: targetMeta?.commandBearing,
        progressText: toolProgress,
        meta: undefined,
      }
    : {
        ...projectAgentToolActivity({
          toolCallId,
          name: toolName,
          phase: "update",
          args,
          meta: toolMeta?.meta,
          hideFromChannelProgress,
        }),
        commandBearing: toolMeta?.commandBearing,
        ...(toolProgress ? { progressText: toolProgress, meta: undefined } : {}),
        ...(replacedWhileRunning && !hideFromChannelProgress
          ? { suppressChannelProgress: true }
          : {}),
      };
  const updateData = (includeResult: boolean) => ({
    phase: "update" as const,
    name: toolName,
    toolCallId,
    ...(parentToolCallId ? { parentToolCallId } : {}),
    ...(includeResult ? { partialResult: liveResult } : {}),
    ...(hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
  });
  const emitDetailedLiveUpdate = !toolProgress && (!isExecTool || execUpdate !== undefined);
  if (emitDetailedLiveUpdate) {
    emitAgentEvent({
      runId: ctx.params.runId,
      stream: "tool",
      data: updateData(true),
    });
  }
  emitTrackedItemEvent(ctx, itemData, execProgress?.emitItems);
  if (!toolProgress) {
    emitAgentEventCallbackBestEffort(ctx, {
      stream: "tool",
      data: updateData(false),
    });
  }
  if (isExecTool) {
    const output = execUpdate?.output;
    if (emitDetailedLiveUpdate && output) {
      const outputData: AgentCommandOutputEventData = {
        itemId: buildCommandItemId(toolCallId),
        phase: "delta",
        title: buildCommandItemTitle(toolName, toolMeta?.meta),
        toolCallId,
        name: toolName,
        output,
        status: "running",
      };
      emitToolActivityEvent(ctx, {
        stream: "command_output",
        data: outputData,
      });
    }
  }
}
