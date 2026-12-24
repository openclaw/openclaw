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

/** Keep context on the parent model call; a terminal result may bill many calls. */
export function createCliUsageObserver(params: CliJsonlStreamingParserOptions) {
  const claudeStreamJson = isClaudeStreamJsonDialect(params);
  let parentStreamId: string | undefined;
  let refinedParentId: string | undefined;
  const queryCalls = new Map<string, CliUsage>();
  const resultTotals = createUsageAccumulator();
  let diagnosticUsage: CliUsage | undefined;
  return (parsed: Record<string, unknown>, previousUsage: CliUsage | undefined) => {
    let usage = previousUsage;
    const nextUsage =
      claudeStreamJson && isClaudeSubagentRecord(parsed) ? undefined : readCliUsage(parsed);
    let reportedUsage = nextUsage;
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
      reportedUsage = diagnosticUsage ?? nextUsage;
    } else if (isClaudeTerminalResult && parsed.openclaw_source_reply === true) {
      // A host-ended query may flush final per-call counters but no native total.
      for (const call of queryCalls.values()) {
        mergeUsageIntoAccumulator(resultTotals, call);
        usage = call;
      }
      diagnosticUsage = toNormalizedUsage(resultTotals);
      reportedUsage = diagnosticUsage;
    }
    if (isClaudeTerminalResult) {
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
      if (evt?.type === "message_start") {
        parentStreamId = id;
        refinedParentId = undefined;
      }
      const delta = evt?.type === "message_delta" && parentStreamId !== undefined;
      // Claude deltas refine the current call; null counters mean unchanged, not zero.
      const previous = delta && parentStreamId ? queryCalls.get(parentStreamId) : undefined;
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
      const callId = delta ? parentStreamId : id;
      if (callId && measured) {
        queryCalls.set(callId, measured);
        if (delta) {
          refinedParentId = parentStreamId;
        }
      }
      if (evt?.type === "message_stop") {
        parentStreamId = undefined;
      }
    }
    const shouldUseUsage =
      !supportsCliJsonlToolEvents(params) || parsed.type !== "result" || !usage;
    if (shouldUseUsage) {
      usage = nextUsage ?? usage;
    }
    return { usage, diagnosticUsage };
  };
}
