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
import {
  deriveSessionTotalTokens,
  normalizeUsage,
  type NormalizedUsage,
  type UsageLike,
} from "./usage.js";

function tokenCount(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function completeClaudeMeasurement(
  raw: unknown,
  positive: CliUsage | undefined,
): NormalizedUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const total = raw.total ?? raw.totalTokens ?? raw.total_tokens;
  const input = raw.input ?? raw.inputTokens ?? raw.input_tokens;
  const output = raw.output ?? raw.outputTokens ?? raw.output_tokens;
  if (!(total !== undefined ? tokenCount(total) : tokenCount(input) && tokenCount(output))) {
    return undefined;
  }
  return positive ?? { ...normalizeUsage(raw as UsageLike), usageReport: { state: "available" } };
}

export function createCliUsageObserver(params: CliJsonlStreamingParserOptions) {
  const claudeStreamJson = isClaudeStreamJsonDialect(params);
  let parentStreamId: string | undefined;
  let refinedParentId: string | undefined;
  let streamUsage: Record<string, unknown> | undefined;
  let hasMeasuredResult = false;
  const resultTotals = createUsageAccumulator();
  const queryCalls = new Map<string, NormalizedUsage | undefined>();
  let unidentifiedQueryCall = false;
  let diagnosticUsage: NormalizedUsage | undefined;
  let missingQueryAggregate = false;
  let pendingQuery = false;
  return (parsed: Record<string, unknown>, previousUsage: CliUsage | undefined) => {
    let usage = previousUsage;
    const nextUsage = readCliUsage(parsed);
    let reportedUsage = nextUsage;
    const isClaudeTerminalResult =
      claudeStreamJson && parsed.type === "result" && !isClaudeSubagentRecord(parsed);
    const terminalUsage =
      nextUsage ??
      (isClaudeTerminalResult ? completeClaudeMeasurement(parsed.usage, undefined) : undefined);
    const sourceReplyAggregateComplete =
      parsed.openclaw_source_reply === true &&
      !unidentifiedQueryCall &&
      queryCalls.size > 0 &&
      [...queryCalls.values()].every((call) => call !== undefined);
    if (isClaudeTerminalResult && terminalUsage) {
      const continuation = hasMeasuredResult;
      hasMeasuredResult = true;
      mergeUsageIntoAccumulator(resultTotals, terminalUsage);
      if (continuation) {
        diagnosticUsage = toNormalizedUsage(resultTotals);
      } else if (usage || !nextUsage || parsed.openclaw_interim_result === true) {
        diagnosticUsage = terminalUsage;
      }
      reportedUsage = diagnosticUsage ?? terminalUsage;
    } else if (isClaudeTerminalResult && parsed.openclaw_source_reply === true) {
      for (const call of queryCalls.values()) {
        if (call) {
          hasMeasuredResult = true;
          mergeUsageIntoAccumulator(resultTotals, call);
        }
      }
      diagnosticUsage = toNormalizedUsage(resultTotals);
      reportedUsage = diagnosticUsage;
    }
    if (isClaudeTerminalResult) {
      missingQueryAggregate ||= terminalUsage === undefined && !sourceReplyAggregateComplete;
      pendingQuery = false;
      unidentifiedQueryCall = false;
      queryCalls.clear();
    }
    if (reportedUsage) {
      params.onUsage?.(reportedUsage, isClaudeTerminalResult);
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
      if (isRecord(message) && message.model !== "<synthetic>") {
        pendingQuery = true;
        if (id) {
          if (!queryCalls.has(id)) {
            queryCalls.set(id, undefined);
          }
        } else {
          unidentifiedQueryCall = true;
        }
      }
      const messageUsage =
        isRecord(message) && message.model !== "<synthetic>" && isRecord(message.usage)
          ? message.usage
          : undefined;
      if (evt?.type === "message_start") {
        parentStreamId = id;
        refinedParentId = undefined;
        streamUsage = messageUsage;
      } else if (id && id === parentStreamId && id !== refinedParentId && messageUsage) {
        streamUsage = messageUsage;
      }
      const delta =
        evt?.type === "message_delta" && parentStreamId !== undefined && isRecord(evt.usage)
          ? evt.usage
          : undefined;
      if (delta) {
        streamUsage = {
          ...delta,
          input_tokens: delta.input_tokens ?? streamUsage?.input_tokens,
          output_tokens: delta.output_tokens ?? streamUsage?.output_tokens,
          cache_read_input_tokens:
            delta.cache_read_input_tokens ?? streamUsage?.cache_read_input_tokens,
          cache_creation_input_tokens:
            delta.cache_creation_input_tokens ?? streamUsage?.cache_creation_input_tokens,
          cache_creation:
            delta.cache_creation ??
            (delta.cache_creation_input_tokens == null ||
            delta.cache_creation_input_tokens === streamUsage?.cache_creation_input_tokens
              ? streamUsage?.cache_creation
              : undefined),
        };
      }
      const raw = delta ? streamUsage : !id || id !== refinedParentId ? messageUsage : undefined;
      const measured = raw ? readCliUsage({ usage: raw }) : undefined;
      const callId = delta ? parentStreamId : id;
      if (
        callId &&
        raw &&
        (parsed.type === "assistant" ||
          (delta && (tokenCount(delta.output_tokens) || tokenCount(delta.total_tokens))))
      ) {
        const final = completeClaudeMeasurement(raw, measured);
        if (final) {
          queryCalls.set(callId, final);
          if (delta) {
            refinedParentId = callId;
          }
        }
      }
      const tokens = deriveSessionTotalTokens({ lastCallUsage: measured });
      if (measured && tokens !== undefined) {
        usage = measured;
        params.onContextTokens?.(tokens);
      } else if (isClaudeTerminalResult && !usage && parsed.openclaw_interim_result !== true) {
        usage = nextUsage;
      }
      if (evt?.type === "message_stop") {
        parentStreamId = undefined;
        streamUsage = undefined;
      }
    } else if (
      !claudeStreamJson &&
      (!supportsCliJsonlToolEvents(params) || parsed.type !== "result" || !usage)
    ) {
      usage = nextUsage ?? usage;
    }
    return {
      usage,
      diagnosticUsage:
        (missingQueryAggregate || pendingQuery) && (diagnosticUsage || usage)
          ? { ...(diagnosticUsage ?? usage), usageReport: { state: "unavailable" as const } }
          : diagnosticUsage,
    };
  };
}
