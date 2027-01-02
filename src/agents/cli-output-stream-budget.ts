//
//
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { CliBackendConfig } from "../plugins/cli-backend.types.js";
import type { CliToolResultDelta, CliToolUseStartDelta } from "./cli-output-contracts.js";
import { normalizeClaudeCliStreamJsonRecord } from "./cli-output-echoed-binary.js";
import { dispatchClaudeCliStreamingToolEvent } from "./cli-output-events.js";
import {
  isClaudeSubagentRecord,
  isClaudeToolUseBlockType,
  readClaudeAttributedSubagentProgressId,
} from "./cli-output-records.js";
import { streamJsonOutputLimitErrorText } from "./cli-output-stream-limits.js";
import type { createToolUseTracker } from "./cli-output-tool-tracker.js";

function streamJsonOutputTruncationText(kind: "raw" | "lines", limit: number): string {
  const measure = kind === "lines" ? `${limit} lines` : `${limit} characters`;
  return `CLI JSONL output exceeded ${measure}; stopped assembling output and kept watching for the terminal result.`;
}

type CliStreamJsonTurnLimits = {
  maxTurnRawChars: number;
  maxTurnLines: number;
};

export function createCliStreamJsonTurnBudget(limits: CliStreamJsonTurnLimits) {
  let spent: { kind: "raw" | "lines"; limit: number } | null = null;
  let chargedChars = 0;
  let chargedLines = 0;
  let observedLines = 0;
  return {
    chargeChars(chars: number): boolean {
      chargedChars += chars;
      if (chargedChars <= limits.maxTurnRawChars) {
        return true;
      }
      spent ??= { kind: "raw", limit: limits.maxTurnRawChars };
      return false;
    },
    observeLine(claudeStreamJson: boolean): boolean {
      observedLines += 1;
      if (claudeStreamJson) {
        return true;
      }
      chargedLines += 1;
      if (chargedLines <= limits.maxTurnLines) {
        return true;
      }
      spent ??= { kind: "lines", limit: limits.maxTurnLines };
      return false;
    },
    chargeLine(): boolean {
      chargedLines += 1;
      if (chargedLines <= limits.maxTurnLines) {
        return true;
      }
      spent ??= { kind: "lines", limit: limits.maxTurnLines };
      return false;
    },
    get exhausted(): boolean {
      return spent !== null;
    },
    get lines(): number {
      return observedLines;
    },
    errorText(terminalResultRecovered: boolean): string {
      return spent && !terminalResultRecovered
        ? streamJsonOutputLimitErrorText(spent.kind, spent.limit)
        : "";
    },
    truncationText(terminalResultRecovered: boolean): string | null {
      return spent && terminalResultRecovered
        ? streamJsonOutputTruncationText(spent.kind, spent.limit)
        : null;
    },
  };
}

/**
 * Reply-shape facts of parent records past a spent budget. No text is assembled
 * any more, but which already-assembled text the terminal result keeps still
 * depends on where the final message starts and whether tool splits connect it
 * to that text — the same facts the parser tracks before the budget is spent.
 */
export type ClaudePostBudgetReplyBoundaries = {
  onMessageStart: (messageId: string | undefined) => void;
  onAssistantMessageId: (messageId: string) => void;
  onToolUse: () => void;
  /** A parent record that may carry text the spent budget no longer assembles. */
  onText: (record: Record<string, unknown>) => void;
};

function observePostBudgetReplyBoundaries(
  boundaries: ClaudePostBudgetReplyBoundaries,
  record: Record<string, unknown>,
): void {
  if (isClaudeSubagentRecord(record)) {
    return;
  }
  const message = isRecord(record.message) ? record.message : undefined;
  if (record.type === "assistant" && typeof message?.id === "string" && message.id) {
    boundaries.onAssistantMessageId(message.id);
  }
  const event = record.type === "stream_event" && isRecord(record.event) ? record.event : undefined;
  if (event?.type === "message_start") {
    const started = isRecord(event.message) ? event.message : undefined;
    boundaries.onMessageStart(typeof started?.id === "string" ? started.id : undefined);
  } else if (
    event?.type === "content_block_start" &&
    isRecord(event.content_block) &&
    isClaudeToolUseBlockType(event.content_block.type)
  ) {
    boundaries.onToolUse();
  }
  boundaries.onText(record);
}

export function createClaudePostBudgetWatcher(params: {
  backend: CliBackendConfig;
  providerId: string;
  captureWebSearch?: boolean;
  hasTerminalResult: () => boolean;
  onResultRecord: (record: Record<string, unknown>) => void;
  onNonTerminalRecord?: (record: Record<string, unknown>) => void;
  tracker: ReturnType<typeof createToolUseTracker>;
  onToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onToolResult?: (delta: CliToolResultDelta) => void;
  onAttributedSubagentProgress?: (parentToolUseId: string) => void;
  boundaries?: ClaudePostBudgetReplyBoundaries;
}): (record: Record<string, unknown>) => void {
  const boundaries = params.boundaries;
  const projectProgress = (record: Record<string, unknown>) => {
    const attributedParentToolUseId = readClaudeAttributedSubagentProgressId(record);
    if (attributedParentToolUseId) {
      params.onAttributedSubagentProgress?.(attributedParentToolUseId);
      return;
    }
    if (boundaries) {
      observePostBudgetReplyBoundaries(boundaries, record);
    }
    const onToolUseStart =
      boundaries && record.type === "assistant"
        ? (tool: CliToolUseStartDelta) => {
            boundaries.onToolUse();
            params.onToolUseStart?.(tool);
          }
        : params.onToolUseStart;
    dispatchClaudeCliStreamingToolEvent({
      captureWebSearch: params.captureWebSearch,
      backend: params.backend,
      providerId: params.providerId,
      parsed: record,
      tracker: params.tracker,
      onToolUseStart,
      onToolResult: params.onToolResult,
    });
  };
  return (record) => {
    normalizeClaudeCliStreamJsonRecord(record);
    const terminal = record.type === "result" && record.openclaw_interim_result !== true;
    if (!terminal) {
      params.onNonTerminalRecord?.(record);
    }
    projectProgress(record);
    if (!params.hasTerminalResult() && terminal) {
      params.onResultRecord(record);
    }
  };
}
