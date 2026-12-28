import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isSyntheticMissingToolResult } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import type { AgentActivityItem } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  formatSubagentProgressReference,
  projectAgentActivityItem,
  readActivityDispatch,
  resolveCompletedActivityWrappers,
} from "../agents/agent-activity-presentation.js";
import {
  isProcessPollResultDetails,
  isToolCallDispatcherName,
  readCatalogToolIdentity,
  readDispatchedCommand,
  unwrapToolCallForDisplay,
} from "../agents/tool-display-call.js";
import { isCommandBearingToolCall, resolveToolDisplay } from "../agents/tool-display.js";
import { isToolResultError } from "../agents/tool-result-error.js";
import type { ToolCallIdentity } from "../chat/tool-call-grouping.js";
import {
  isToolCallContentType,
  isToolResultContentType,
  readToolErrorFlag,
  resolveToolUseId,
} from "../chat/tool-content.js";
import {
  readNestedToolActivity,
  nestedToolActivityContent,
} from "../sessions/nested-tool-activity.js";
import { readSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { emitAgentEvent, type AgentApprovalEventData } from "./agent-events.js";

type AgentItemEventStatus = NonNullable<AgentActivityItem["status"]>;

export type AgentItemEventData = AgentActivityItem &
  Record<string, unknown> & { status: AgentItemEventStatus };

export type AgentCommandOutputEventFields = {
  itemId: string;
  phase: "delta" | "end";
  title: string;
  toolCallId: string;
  name?: string;
  output?: string;
  status?: AgentItemEventStatus | "running";
  exitCode?: number | null;
  durationMs?: number;
  cwd?: string;
};
export type AgentCommandOutputEventData = Record<string, unknown> & AgentCommandOutputEventFields;

type AgentPatchSummaryEventData = Record<string, unknown> & {
  itemId: string;
  phase: "end";
  title: string;
  toolCallId: string;
  name?: string;
  added: string[];
  modified: string[];
  deleted: string[];
  summary: string;
};

type AgentActivityEventDataByStream = {
  item: AgentItemEventData;
  approval: AgentApprovalEventData & Record<string, unknown>;
  command_output: AgentCommandOutputEventData;
  patch: AgentPatchSummaryEventData;
};

type ToolActivityInput = {
  toolCallId: string;
  name: string;
  presentationName?: string;
  phase: "start" | "update" | "result";
  args?: unknown;
  result?: unknown;
  meta?: string;
  status?: AgentItemEventStatus | "unknown";
  isError?: boolean;
  hideFromChannelProgress?: boolean;
  nativeOperation?: "wait" | "process.poll";
};

export function projectAgentToolActivity(
  tool: ToolActivityInput & ({ phase: "start" | "update" } | { status: AgentItemEventStatus }),
): AgentItemEventData;
export function projectAgentToolActivity(tool: ToolActivityInput): AgentActivityItem;
export function projectAgentToolActivity(tool: ToolActivityInput): AgentActivityItem {
  const details = asOptionalRecord(asOptionalRecord(tool.result)?.details);
  const dispatcher = isToolCallDispatcherName(tool.name);
  const target =
    tool.phase === "result" && dispatcher ? readCatalogToolIdentity(details) : undefined;
  const input = {
    name: tool.name,
    args: dispatcher ? readActivityDispatch(tool.name, tool.args, target && [target]) : tool.args,
  };
  const unwrapped = unwrapToolCallForDisplay(input);
  const call =
    unwrapped === input && tool.presentationName
      ? { name: tool.presentationName, args: input.args }
      : unwrapped;
  const display = resolveToolDisplay(call);
  const meta =
    [
      display.progress ? display.progress.detail : (tool.meta ?? display.detail),
      call.name === "sessions_spawn"
        ? formatSubagentProgressReference(normalizeOptionalString(details?.childSessionKey))
        : undefined,
    ]
      .filter(Boolean)
      .join(" ") || undefined;
  const label = display.progress?.label ?? display.label;
  const approval =
    tool.phase === "result" &&
    (details?.status === "approval-pending" || details?.status === "approval-unavailable");
  const skipped = tool.phase === "result" && details?.status === "skipped";
  const status =
    tool.phase !== "result"
      ? "running"
      : skipped && details.deniedReason === "steering"
        ? "skipped"
        : approval || skipped || details?.gated === true || details?.status === "blocked"
          ? "blocked"
          : tool.status === "unknown"
            ? undefined
            : (tool.status ??
              (tool.isError === true
                ? "failed"
                : tool.isError === false
                  ? "completed"
                  : undefined));
  const activity: AgentActivityItem = projectAgentActivityItem(
    {
      itemId: `tool:${tool.toolCallId}`,
      toolCallId: tool.toolCallId,
      name: tool.name,
      kind: "tool",
      phase: tool.phase === "result" ? "end" : tool.phase,
      title: label,
      ...(status ? { status } : { summary: "Outcome unknown" }),
      ...(approval
        ? {
            approvalId: normalizeOptionalString(details?.approvalId),
            approvalSlug: normalizeOptionalString(details?.approvalSlug),
            summary:
              details?.status === "approval-pending"
                ? "Awaiting approval before command can run."
                : "Command is blocked because no interactive approval route is available.",
          }
        : {}),
      ...(skipped ? { summary: "Skipped" } : {}),
      ...(meta ? { meta } : {}),
      commandBearing: isCommandBearingToolCall(call.name, call.args),
      ...(tool.hideFromChannelProgress ? { hideFromChannelProgress: true } : {}),
    },
    { args: tool.args, result: tool.result, nativeOperation: tool.nativeOperation },
  );
  return { ...activity, name: call.name };
}

export function projectStandaloneToolActivity(
  tool: ToolActivityInput,
  activity: AgentActivityItem = projectAgentToolActivity(tool),
): AgentActivityItem {
  if (tool.phase !== "result") {
    return activity;
  }
  const target = readDispatchedCommand(tool.name, tool.result);
  const resultOnly = tool.args === undefined && tool.presentationName === undefined;
  if (!target) {
    const catalog =
      resultOnly && isToolCallDispatcherName(tool.name)
        ? readCatalogToolIdentity(asOptionalRecord(tool.result)?.details)
        : undefined;
    return catalog
      ? projectAgentToolActivity({ ...tool, presentationName: catalog.name })
      : activity;
  }
  const invocation = resultOnly ? undefined : readActivityDispatch(tool.name, tool.args, [target]);
  if (
    !resultOnly &&
    (!invocation ||
      activity.name !== target.name ||
      (invocation.id !== target.id && invocation.id !== target.name))
  ) {
    return activity;
  }
  const details = asOptionalRecord(asOptionalRecord(target.result)?.details);
  return projectAgentToolActivity({
    ...tool,
    name: target.name,
    presentationName: target.name,
    args: invocation?.args,
    result: target.result,
    status: activity.status ?? "unknown",
    ...(resultOnly && target.name === "process" && isProcessPollResultDetails(details)
      ? { nativeOperation: "process.poll" as const }
      : {}),
  });
}

export type AgentHistoryActivity = { messageId: string; items: AgentActivityItem[] };

export function projectAgentHistoryActivity(
  messages: ReadonlyArray<{ messageId: string; message: unknown }>,
): AgentHistoryActivity[] {
  const facts = new Map<string, ToolActivityInput & ToolCallIdentity>();
  let turn = 0;
  const entries = messages.map(({ messageId, message }) => {
    const record = asOptionalRecord(message);
    const metadata = asOptionalRecord(record?.["__openclaw"]);
    const nestedActivity = readNestedToolActivity(message);
    const nested = nestedActivity?.details;
    const content = nestedActivity
      ? nestedToolActivityContent(nestedActivity)
      : Array.isArray(record?.content)
        ? record.content
        : [];
    const blocks = content.flatMap((block) => {
      const value = asOptionalRecord(block);
      return value && (isToolCallContentType(value.type) || isToolResultContentType(value.type))
        ? [value]
        : [];
    });
    const onlyToolResults =
      blocks.length > 0 &&
      blocks.length === content.length &&
      blocks.every((block) => isToolResultContentType(block.type));
    if (
      record?.role === "user" &&
      !onlyToolResults &&
      !metadata?.steerTargetRunId &&
      !(record.excludeFromContext === true && metadata?.contextFreeCommand === true)
    ) {
      turn += 1;
    }
    if (
      record &&
      (isToolResultContentType(record.role) || record.role === "tool" || record.role === "function")
    ) {
      blocks.splice(0, blocks.length, record);
    }
    return {
      messageId,
      hasTools: blocks.length > 0,
      blocks: blocks.map((block, index) => {
        const toolCallId =
          normalizeOptionalString(block.toolCallId) ??
          normalizeOptionalString(block.tool_call_id) ??
          normalizeOptionalString(block.toolUseId) ??
          normalizeOptionalString(block.tool_use_id) ??
          (block === record ? undefined : resolveToolUseId(block));
        const recordedRunId =
          normalizeOptionalString(block.runId) ??
          nested?.runId ??
          readSessionTranscriptRunId(message) ??
          normalizeOptionalString(record?.runId);
        return {
          block,
          runId: recordedRunId ? JSON.stringify([turn, recordedRunId]) : undefined,
          parentToolCallId:
            nested && nested.toolCallId === toolCallId
              ? nested.parentToolCallId
              : normalizeOptionalString(block.parentToolCallId),
          key: toolCallId
            ? JSON.stringify([
                turn,
                nested?.runId ?? readSessionTranscriptRunId(message),
                nested?.scopeId,
                toolCallId,
              ])
            : "history:" + messageId + ":" + index,
          toolCallId: toolCallId ?? "history:" + messageId + ":" + index,
          callId: toolCallId,
          executedArgs: nested && nested.toolCallId === toolCallId ? nested.input : undefined,
          isError:
            readToolErrorFlag(block) ??
            (record ? readToolErrorFlag(record) : undefined) ??
            (typeof nested?.isError === "boolean" ? nested.isError : undefined),
        };
      }),
    };
  });
  const groups = new Map<string, { calls: number; results: number; synthetic: number }>();
  for (const { blocks } of entries) {
    for (const { block, key } of blocks) {
      const group = groups.get(key) ?? { calls: 0, results: 0, synthetic: 0 };
      group[
        isToolCallContentType(block.type)
          ? "calls"
          : isSyntheticMissingToolResult(block)
            ? "synthetic"
            : "results"
      ] += 1;
      groups.set(key, group);
    }
  }
  for (const entry of entries) {
    entry.blocks = entry.blocks.filter(({ block, key }) => {
      const group = groups.get(key)!;
      return !(group.calls <= 1 && group.results === 1 && isSyntheticMissingToolResult(block));
    });
    for (const [index, block] of entry.blocks.entries()) {
      const group = groups.get(block.key)!;
      if (group.calls > 1 || group.results + (group.results === 1 ? 0 : group.synthetic) > 1) {
        block.key = "history:" + entry.messageId + ":" + index;
      }
    }
  }
  for (const { blocks } of entries) {
    for (const {
      block,
      key,
      toolCallId,
      callId,
      executedArgs,
      runId,
      parentToolCallId,
    } of blocks) {
      if (isToolCallContentType(block.type)) {
        const name =
          normalizeOptionalString(block.name) ?? normalizeOptionalString(block.toolName) ?? "Tool";
        const args = executedArgs ?? block.arguments ?? block.args ?? block.input;
        facts.set(key, {
          toolCallId,
          callId,
          runId,
          parentToolCallId,
          name,
          presentationName: name,
          phase: "result",
          args,
        });
      }
    }
  }
  for (const { blocks } of entries) {
    for (const {
      block,
      key,
      toolCallId,
      callId,
      executedArgs,
      isError,
      runId,
      parentToolCallId,
    } of blocks) {
      if (isToolCallContentType(block.type)) {
        continue;
      }
      const call = facts.get(key);
      const name =
        call?.name ??
        normalizeOptionalString(block.toolName) ??
        normalizeOptionalString(block.name) ??
        "Tool";
      const synthetic = isSyntheticMissingToolResult(block);
      const failed = !synthetic && (isError === true || isToolResultError(block));
      const details = asOptionalRecord(block.details);
      const exitReasonLost =
        (name === "exec" || name === "bash" || name === "process") &&
        details?.status === "completed" &&
        typeof details.exitCode === "number" &&
        Number.isFinite(details.exitCode) &&
        details.exitCode !== 0 &&
        details.persistedDetailsTruncated === true &&
        details.exitReason === undefined &&
        Array.isArray(details.originalDetailKeys) &&
        details.originalDetailKeys.includes("exitReason");
      const poll = name === "process" && isProcessPollResultDetails(details);
      facts.set(key, {
        ...call,
        toolCallId,
        callId,
        runId: call?.runId ?? runId,
        parentToolCallId: call?.parentToolCallId ?? parentToolCallId,
        name,
        phase: "result",
        args: executedArgs ?? call?.args,
        result: synthetic ? undefined : block,
        isError: synthetic ? undefined : failed ? true : poll ? false : isError,
        ...(!failed && exitReasonLost ? { status: "unknown" as const } : {}),
        ...(poll ? { nativeOperation: "process.poll" } : {}),
      });
    }
  }
  const prepared = [...facts].map(([key, fact]) => {
    const activity = projectAgentToolActivity({
      ...fact,
      ...(fact.name === "collab.wait" ? { nativeOperation: "wait" as const } : {}),
    });
    if (fact.result === undefined) {
      activity.unpairedCall = true;
      delete activity.summary;
    }
    return {
      key,
      fact,
      callId: fact.callId,
      runId: fact.runId,
      parentToolCallId: fact.parentToolCallId,
      activity,
    };
  });
  const wrappers = resolveCompletedActivityWrappers(prepared);
  const visible = new Map<string, AgentActivityItem>();
  for (const call of prepared) {
    if (wrappers.has(call)) {
      continue;
    }
    const item = projectStandaloneToolActivity(call.fact, call.activity);
    if (!item.hideFromChannelProgress && !item.suppressChannelProgress) {
      visible.set(call.key, item);
    }
  }
  return entries.flatMap(({ messageId, blocks, hasTools }) => {
    if (!hasTools) {
      return [];
    }
    const items = new Map<string, AgentActivityItem>();
    for (const { key } of blocks) {
      const item = visible.get(key);
      if (item) {
        items.set(item.itemId, item);
      }
    }
    return [{ messageId, items: [...items.values()] }];
  });
}

type AgentActivityEventParams = {
  [Stream in keyof AgentActivityEventDataByStream]: {
    runId: string;
    sessionKey?: string;
    stream: Stream;
    data: AgentActivityEventDataByStream[Stream];
  };
}[keyof AgentActivityEventDataByStream];

export function emitAgentActivityEvent(params: AgentActivityEventParams): void {
  emitAgentEvent({
    runId: params.runId,
    stream: params.stream,
    data: params.data,
    ...(params.sessionKey ? { sessionKey: params.sessionKey } : {}),
  });
}
