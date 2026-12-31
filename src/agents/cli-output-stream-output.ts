import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliReplyRange,
  CliReplySegment,
} from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
import { isGeminiStreamJsonDialect, supportsCliJsonlToolEvents } from "./cli-output-records.js";
import { withCliRawFinalText } from "./cli-output-results.js";

export const CLI_STREAM_JSON_MISSING_RESULT_ERROR =
  "CLI stream-json output ended without a result event.";

const CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR =
  "Claude CLI interrupted during raw tool protocol.";

type StreamOutputState = {
  params: CliJsonlStreamingParserOptions;
  texts: readonly string[];
  assistantText: string;
  afterRejection: boolean;
  sessionId: string | undefined;
  usage: CliOutput["usage"];
  resumeCheckpointId: string | undefined;
  rawLines: number;
  sawCustomJsonlEvent: boolean;
  sawGeminiStructuredOutput: boolean;
  claudeStreamJson: boolean;
  finalStreamedMessageText: () => string;
};

type ParsedOutput = CliOutput & { partialOutputRejected?: true };

function interruptedProtocolStart(text: string): number | undefined {
  const codeRegions = findCodeRegions(text);
  for (const match of text.matchAll(/(?:^|\n)[ \t]*<(?:invoke|parameter)(?=[\s/>]|$)/gu)) {
    if (!isInsideCode(match.index + match[0].lastIndexOf("<"), codeRegions)) {
      return match.index;
    }
  }
  return undefined;
}

type ObservedRange = CliReplyRange & { nativeOnly?: true };

function heldSegments(
  ranges: ObservedRange[],
  result: string,
  tainted?: boolean,
): CliReplySegment[] {
  const segments: CliReplySegment[] = [];
  let answer: CliReplyRange[] = [];
  const emitAnswer = () => {
    if (answer.length) {
      segments.push({ text: result, ranges: answer });
      answer = [];
    }
  };
  const boundaries = [0];
  for (const separator of result.matchAll(/\n{2,}/gu)) {
    boundaries.push(separator.index + separator[0].length);
  }
  let cursor = 0;
  const gap = (end: number) => {
    const raw = result.slice(cursor, end);
    const trimmed = raw.replace(/^\n+/u, "");
    const text = trimmed.replace(/\n+$/u, "");
    if (text.trim()) {
      const start = cursor + raw.length - trimmed.length;
      answer.push({
        kind: "held",
        text,
        start,
        end: start + text.length,
        timestamp: Date.now(),
        tainted,
      });
    }
  };
  for (let i = 0; i < ranges.length;) {
    const first = ranges[i]!;
    let last = i + 1;
    while (
      last < ranges.length &&
      !ranges[last - 1]!.nativeOnly &&
      !ranges[last]!.nativeOnly &&
      ranges[last - 1]!.end === ranges[last]!.start &&
      ranges[last]!.kind !== "commentary" &&
      first.kind !== "commentary"
    ) {
      last++;
    }
    const group = ranges.slice(i, last);
    i = last;
    const text = group.map((range) => range.text).join("");
    const aligned =
      !first.nativeOnly &&
      first.start >= cursor &&
      result.slice(first.start, first.start + text.length) === text;
    const start = aligned
      ? first.start
      : boundaries.find((offset) => {
          const end = offset + text.length;
          return (
            offset >= cursor &&
            (end === result.length || result.slice(end, end + 2) === "\n\n") &&
            result.slice(offset, end) === text
          );
        });
    if (start === undefined) {
      emitAnswer();
      for (const range of group) {
        segments.push({
          text: range.text,
          ranges: [{ ...range, start: 0, end: range.text.length }],
        });
      }
      continue;
    }
    gap(start);
    cursor = start;
    for (const range of group) {
      const end = cursor + range.text.length;
      answer.push({ ...range, start: cursor, end });
      cursor = end;
    }
  }
  gap(result.length);
  emitAnswer();
  return segments;
}

export function createClaudeReplyRanges() {
  const settled: CliReplySegment[] = [];
  let ranges: ObservedRange[] = [];
  let origin = 0;
  let cursor = 0;
  let rejectedSuffix = false;
  const pending = (stream: string, kind: "commentary" | "pending", tainted?: boolean) => {
    if (rejectedSuffix) {
      return undefined;
    }
    const raw = stream.slice(cursor);
    const valid = raw.slice(0, interruptedProtocolStart(raw));
    const trimmed = valid.replace(/^\n+/u, "");
    const text = trimmed.trimEnd();
    const start = cursor - origin + valid.length - trimmed.length;
    return text.trim()
      ? { kind, start, end: start + text.length, text, timestamp: Date.now(), tainted }
      : undefined;
  };
  const flush = (stream: string, kind: "commentary" | "pending", tainted?: boolean) => {
    const piece = pending(stream, kind, tainted);
    if (piece) {
      ranges.push(piece);
    }
    cursor = stream.length;
  };
  return {
    boundary(stream: string, kind: "commentary" | "pending", tainted?: boolean) {
      flush(stream, kind, tainted);
      rejectedSuffix = false;
    },
    record(stream: string, text: string, externalId: string, tainted?: boolean) {
      const end = stream.trimEnd().length;
      const start = end - text.length;
      const covered = start >= cursor && stream.slice(start, end) === text;
      flush(covered ? stream.slice(0, start) : stream, "pending", tainted);
      cursor = stream.length;
      if (rejectedSuffix) {
        return;
      }
      const cut = interruptedProtocolStart(text);
      rejectedSuffix = cut !== undefined;
      const valid = text.slice(0, cut).trimEnd();
      if (!valid.trim()) {
        return;
      }
      const offset = covered ? start - origin : 0;
      ranges.push({
        kind: cut === undefined ? "native" : "pending",
        start: offset,
        end: offset + valid.length,
        text: valid,
        externalId,
        timestamp: Date.now(),
        tainted,
        ...(!covered && { nativeOnly: true as const }),
      });
    },
    discard(externalId: string) {
      ranges = ranges.filter((range) => range.externalId !== externalId);
    },
    reject(end: number) {
      ranges = ranges.filter((range) => range.nativeOnly || range.end <= end - origin);
      cursor = Math.min(cursor, end);
    },
    hold(stream: string, result: string, tainted?: boolean) {
      flush(stream, "pending", tainted);
      settled.push(...heldSegments(ranges, result, tainted));
      ranges = [];
      origin = stream.length;
      rejectedSuffix = false;
    },
    snapshot(stream: string, tainted?: boolean): CliReplySegment[] {
      const tail = pending(stream, "pending", tainted);
      const current = tail ? [...ranges, tail] : ranges;
      const segments = [...settled];
      let group: CliReplyRange[] = [];
      const emit = () => {
        if (group.length) {
          const text = stream.slice(origin, origin + group.at(-1)!.end);
          segments.push({ text, ranges: group });
          group = [];
        }
      };
      for (const range of current) {
        if ("nativeOnly" in range && range.nativeOnly) {
          emit();
          segments.push({ text: range.text, ranges: [range] });
        } else {
          group.push(range);
        }
      }
      emit();
      return segments;
    },
  };
}

export function resolveCliStreamOutput(
  state: StreamOutputState & {
    output: CliOutput | null;
    parseErrorText: string;
    diagnosticUsage?: CliOutput["diagnosticUsage"];
    pendingNativeText?: string;
  },
): ParsedOutput | null {
  const { output, sessionId, usage, diagnosticUsage, parseErrorText } = state;
  if (parseErrorText) {
    return {
      text: "",
      sessionId,
      usage,
      ...(diagnosticUsage ? { diagnosticUsage } : {}),
      errorText: parseErrorText,
    };
  }
  const current = output ?? resolveIncompleteCliStreamOutput(state);
  const visible = claudeVisibleText(state.pendingNativeText ?? "");
  const pending =
    output && state.claudeStreamJson
      ? visible.slice(0, interruptedProtocolStart(visible)).trimEnd()
      : visible;
  return current && (diagnosticUsage || pending)
    ? {
        ...current,
        ...(diagnosticUsage ? { diagnosticUsage } : {}),
        ...(pending ? { pendingNativeText: pending } : {}),
      }
    : current;
}

function resolveIncompleteCliStreamOutput(state: StreamOutputState): ParsedOutput | null {
  const {
    params,
    texts,
    assistantText,
    sessionId,
    usage,
    resumeCheckpointId,
    rawLines,
    sawCustomJsonlEvent,
    sawGeminiStructuredOutput,
    claudeStreamJson,
    finalStreamedMessageText,
  } = state;
  if (rawLines === 0) {
    return null;
  }
  let text = texts.join("\n");
  if (sawCustomJsonlEvent ? !text.trim() : supportsCliJsonlToolEvents(params)) {
    text = assistantText;
  }
  const settle = (o: CliOutput) => withCliRawFinalText(o, finalStreamedMessageText());
  const partialOutput = { text: text.trim(), sessionId, usage };
  if (claudeStreamJson) {
    if (state.afterRejection && !partialOutput.text) {
      return {
        ...partialOutput,
        errorText: "Claude CLI stopped before rewriting a Stop-hook-rejected reply.",
        partialOutputRejected: true,
      };
    }
    if (interruptedProtocolStart(text) !== undefined) {
      return {
        ...partialOutput,
        text: "",
        errorText: CLAUDE_INTERRUPTED_RAW_TOOL_PROTOCOL_ERROR,
        partialOutputRejected: true,
      };
    }
  }
  if (sawCustomJsonlEvent || partialOutput.text) {
    return settle({
      ...partialOutput,
      ...(!sawCustomJsonlEvent && resumeCheckpointId ? { resumeCheckpointId } : {}),
    });
  }
  if (isGeminiStreamJsonDialect(params) && sawGeminiStructuredOutput) {
    return partialOutput;
  }
  if (supportsCliJsonlToolEvents(params)) {
    return {
      ...partialOutput,
      errorText: CLI_STREAM_JSON_MISSING_RESULT_ERROR,
    };
  }
  return null;
}
