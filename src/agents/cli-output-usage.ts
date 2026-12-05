import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliJsonlStreamingParserOptions, CliUsage } from "./cli-output-contracts.js";
import {
  isClaudeStreamJsonDialect,
  isClaudeSubagentRecord,
  readCliUsage,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
import {
  createUsageAccumulator,
  mergeUsageIntoAccumulator,
  toNormalizedUsage,
} from "./embedded-agent-runner/usage-accumulator.js";
import { deriveSessionTotalTokens } from "./usage.js";

/** Keep context on the parent model call; a terminal result may bill many calls. */
export function createCliUsageObserver(params: CliJsonlStreamingParserOptions) {
  const claudeStreamJson = isClaudeStreamJsonDialect(params);
  let parentStreamId: string | undefined;
  let refinedParentId: string | undefined;
  let measuredParentId: string | undefined;
  const resultTotals = createUsageAccumulator();
  let diagnosticUsage: CliUsage | undefined;
  return (parsed: Record<string, unknown>, previousUsage: CliUsage | undefined) => {
    let usage = previousUsage;
    const nextUsage = readCliUsage(parsed);
    const isClaudeTerminalResult =
      claudeStreamJson && parsed.type === "result" && !isClaudeSubagentRecord(parsed);
    if (isClaudeTerminalResult && nextUsage) {
      // Each result bills one query. A background-task continuation can finish another
      // query in this turn; the CLI's dollar total, by contrast, spans the warm process.
      const continuation = resultTotals.total > 0;
      mergeUsageIntoAccumulator(resultTotals, nextUsage);
      if (continuation) {
        diagnosticUsage = toNormalizedUsage(resultTotals);
      } else if (usage) {
        diagnosticUsage = nextUsage;
      }
    }
    if (nextUsage) {
      params.onUsage?.(
        isClaudeTerminalResult ? (diagnosticUsage ?? nextUsage) : nextUsage,
        isClaudeTerminalResult,
      );
    }
    if (claudeStreamJson && !isClaudeSubagentRecord(parsed)) {
      const evt =
        parsed.type === "stream_event" && isRecord(parsed.event) ? parsed.event : undefined;
      const message =
        parsed.type === "assistant"
          ? parsed.message
          : evt?.type === "message_start"
            ? evt.message
            : undefined;
      const id = isRecord(message) && typeof message.id === "string" ? message.id : undefined;
      if (evt?.type === "message_start") {
        parentStreamId = id;
        refinedParentId = undefined;
      }
      const delta = evt?.type === "message_delta" && parentStreamId !== undefined;
      // Claude deltas refine the current call; null counters mean unchanged, not zero.
      const previous = delta && parentStreamId === measuredParentId ? usage : undefined;
      const patch = delta && isRecord(evt.usage) ? evt.usage : undefined;
      const measured = patch
        ? readCliUsage({
            usage: {
              input_tokens: patch.input_tokens ?? previous?.input,
              output_tokens: patch.output_tokens ?? previous?.output,
              cache_read_input_tokens: patch.cache_read_input_tokens ?? previous?.cacheRead,
              cache_creation_input_tokens:
                patch.cache_creation_input_tokens ?? previous?.cacheWrite,
              cache_creation:
                patch.cache_creation ??
                (patch.cache_creation_input_tokens == null ||
                patch.cache_creation_input_tokens === previous?.cacheWrite
                  ? { ephemeral_1h_input_tokens: previous?.cacheWrite1h }
                  : undefined),
            },
          })
        : isRecord(message) && message.model !== "<synthetic>" && (!id || id !== refinedParentId)
          ? readCliUsage({ usage: message.usage })
          : undefined;
      const tokens = deriveSessionTotalTokens({ lastCallUsage: measured });
      if (measured && tokens !== undefined) {
        usage = measured;
        measuredParentId = delta ? parentStreamId : id;
        if (delta) {
          refinedParentId = parentStreamId;
        }
        params.onContextTokens?.(tokens);
      } else if (isClaudeTerminalResult && !usage && parsed.openclaw_interim_result !== true) {
        usage = nextUsage;
      }
      if (evt?.type === "message_stop") {
        parentStreamId = undefined;
      }
    } else if (
      !claudeStreamJson &&
      (!supportsCliJsonlToolEvents(params) || parsed.type !== "result" || !usage)
    ) {
      usage = nextUsage ?? usage;
    }
    return { usage, diagnosticUsage };
  };
}

/** Associate native child records with Agent tasks started in this turn. */
export function createClaudeChildCallObserver() {
  type Task = {
    sessionId: string;
    taskId: string;
    messageIds: Set<string>;
    startId?: string;
    endTime?: number;
  };
  const tasks = new Map<string, Task>();
  const latestByTaskId = new Map<string, Task>();
  return {
    observe(record: Record<string, unknown>) {
      if (record.isReplay === true || typeof record.session_id !== "string") {
        return;
      }
      if (record.type === "system" && typeof record.task_id === "string") {
        if (
          record.subtype === "task_started" &&
          record.task_type === "local_agent" &&
          typeof record.tool_use_id === "string" &&
          !tasks.has(record.tool_use_id)
        ) {
          const task: Task = {
            sessionId: record.session_id,
            taskId: record.task_id,
            messageIds: new Set(),
          };
          tasks.set(record.tool_use_id, task);
          latestByTaskId.set(record.task_id, task);
        } else if (record.subtype === "task_updated" && isRecord(record.patch)) {
          const task = latestByTaskId.get(record.task_id);
          const endTime = record.patch.end_time;
          if (task?.sessionId === record.session_id && typeof endTime === "number") {
            task.endTime = endTime;
          }
        }
        return;
      }
      if (typeof record.parent_tool_use_id !== "string" || !isRecord(record.message)) {
        return;
      }
      const task = tasks.get(record.parent_tool_use_id);
      if (!task || task.sessionId !== record.session_id) {
        return;
      }
      if (
        record.type === "assistant" &&
        typeof record.message.id === "string" &&
        record.message.model !== "<synthetic>"
      ) {
        task.messageIds.add(record.message.id);
      } else if (
        record.type === "user" &&
        record.agent_id === task.taskId &&
        typeof record.uuid === "string" &&
        Array.isArray(record.message.content) &&
        record.message.content.some((block) => isRecord(block) && block.type === "text")
      ) {
        // The foreground Agent's input receipt also exists in its native transcript.
        task.startId ??= record.uuid;
      }
    },
    forSession(sessionId: string) {
      return [...tasks.values()].filter(
        (task) =>
          task.sessionId === sessionId &&
          (task.messageIds.size > 0 || (task.startId && task.endTime !== undefined)),
      );
    },
  };
}
