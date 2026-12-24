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
    }
    if (reportedUsage) {
      params.onUsage?.(reportedUsage, isClaudeTerminalResult);
    }
    const shouldUseUsage =
      !supportsCliJsonlToolEvents(params) || parsed.type !== "result" || !usage;
    if (shouldUseUsage) {
      usage = nextUsage ?? usage;
    }
    return { usage, diagnosticUsage };
  };
}
