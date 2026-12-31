import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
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
  let codeRegions: ReturnType<typeof findCodeRegions> | undefined;
  for (const match of text.matchAll(/(?:^|\n)[ \t]*<(?:invoke|parameter)(?=[\s/>]|$)/gu)) {
    codeRegions ??= findCodeRegions(text);
    if (!isInsideCode(match.index + match[0].lastIndexOf("<"), codeRegions)) {
      return match.index;
    }
  }
  return undefined;
}

type ObservedRange = CliReplyRange & { detached?: true; noteMessageId?: string };

function acceptedRanges(text: string, ranges: ObservedRange[]): ObservedRange[] {
  const cut = interruptedProtocolStart(text);
  if (cut === undefined) {
    return ranges;
  }
  const accepted: ObservedRange[] = [];
  for (const range of ranges) {
    if (range.detached || range.end <= cut) {
      accepted.push(range);
      continue;
    }
    const prefix = text.slice(range.start, cut).trimEnd();
    if (prefix) {
      accepted.push({
        ...range,
        kind: "pending",
        externalId: undefined,
        text: prefix,
        end: range.start + prefix.length,
      });
    }
    break;
  }
  return accepted;
}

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
  let formatted: { end: number; labels: Set<string> }[] | undefined;
  const formattedEnd = (text: string) => {
    formatted ??= boundaries.map((offset, index) => {
      const end = boundaries[index + 1] ?? result.length;
      const paragraph = result.slice(offset, end).trimEnd();
      const ir = markdownToIR(paragraph);
      const labels = new Set(
        [...ir.links, ...ir.styles].map((span) => ir.text.slice(span.start, span.end)),
      );
      if (ir.text !== paragraph) {
        labels.add(ir.text);
      }
      return { end, labels };
    });
    return formatted.find(({ end, labels }) => end > cursor && labels.has(text))?.end;
  };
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
      !ranges[last - 1]!.detached &&
      !ranges[last]!.detached &&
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
      !first.detached &&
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
      const end = first.kind !== "commentary" ? formattedEnd(text) : undefined;
      if (end !== undefined) {
        gap(end);
        cursor = end;
        continue;
      }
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
    const trimmed = raw.replace(/^\n+/u, "");
    const text = trimmed.trimEnd();
    const start = cursor - origin + raw.length - trimmed.length;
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
    commentary(stream: string, buffer: string, messageId?: string, tainted?: boolean) {
      flush(stream + buffer, "commentary", tainted);
      ranges = acceptedRanges(stream.slice(origin) + buffer, ranges);
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i]!;
        if (range.detached || range.end <= stream.length - origin) {
          break;
        }
        range.detached = true;
        range.kind = "commentary";
        range.noteMessageId = messageId;
        range.start = 0;
        range.end = range.text.length;
      }
      cursor = stream.length;
    },
    boundary(stream: string, kind: "commentary" | "pending", tainted?: boolean) {
      flush(stream, kind, tainted);
      rejectedSuffix = false;
    },
    record(
      stream: string,
      text: string,
      externalId: string,
      messageId?: string,
      tainted?: boolean,
    ) {
      const end = stream.trimEnd().length;
      const start = end - text.length;
      const covered = start >= cursor && stream.slice(start, end) === text;
      flush(covered ? stream.slice(0, start) : stream, "pending", tainted);
      cursor = stream.length;
      if (rejectedSuffix) {
        return;
      }
      const previous = ranges.at(-1);
      if (
        !covered &&
        messageId &&
        previous?.noteMessageId === messageId &&
        !previous.externalId &&
        previous.text === text
      ) {
        previous.externalId = externalId;
        return;
      }
      const cut = covered ? undefined : interruptedProtocolStart(text);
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
        ...(!covered && { detached: true as const }),
      });
    },
    discard(externalId: string) {
      ranges = ranges.filter((range) => range.externalId !== externalId);
    },
    reject(end: number) {
      ranges = ranges.filter((range) => range.detached || range.end <= end - origin);
      cursor = Math.min(cursor, end);
    },
    hold(stream: string, result: string, tainted?: boolean) {
      flush(stream, "pending", tainted);
      settled.push(...heldSegments(acceptedRanges(stream.slice(origin), ranges), result, tainted));
      ranges = [];
      origin = stream.length;
      rejectedSuffix = false;
    },
    snapshot(stream: string, tainted?: boolean): CliReplySegment[] {
      const tail = pending(stream, "pending", tainted);
      const current = acceptedRanges(stream.slice(origin), tail ? [...ranges, tail] : ranges);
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
        if (range.detached) {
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
