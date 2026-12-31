import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { markdownToIR } from "../../packages/markdown-core/src/ir.js";
import { findCodeRegions, isInsideCode } from "../shared/text/code-regions.js";
import type {
  CliJsonlStreamingParserOptions,
  CliOutput,
  CliReplyRange,
  CliReplySegment,
} from "./cli-output-contracts.js";
import { claudeVisibleText } from "./cli-output-events.js";
import {
  isClaudeToolUseBlockType,
  isGeminiStreamJsonDialect,
  supportsCliJsonlToolEvents,
} from "./cli-output-records.js";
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

type ObservedRange = CliReplyRange & { detached?: true; noteMessageId?: string; sourceId?: string };

function nativeToolParts(content: unknown) {
  if (!Array.isArray(content)) {
    return [];
  }
  const parts: string[] = [];
  let text = "";
  for (const block of content) {
    if (!isRecord(block)) {
      continue;
    }
    if (isClaudeToolUseBlockType(block.type)) {
      if (text.trim()) {
        parts.push(claudeVisibleText(text));
      }
      text = "";
    } else if (block.type === "text" && typeof block.text === "string") {
      text += block.text;
    }
  }
  if (parts.length && text.trim()) {
    parts.push(claudeVisibleText(text));
    return parts;
  }
  return [];
}

function* paragraphStarts(text: string) {
  for (const separator of text.matchAll(/(?:\r?\n){2,}/gu)) {
    yield separator.index + separator[0].length;
  }
}

export function* cliReplyReceiptEnds(range: CliReplyRange) {
  for (const start of paragraphStarts(range.text)) {
    yield range.start + start;
  }
  yield range.end;
}

function claudeReplyParagraphs(result: string, boundaries: number[]) {
  return boundaries.map((offset, index) => {
    const end = boundaries[index + 1] ?? result.length;
    const paragraph = result.slice(offset, end).trimEnd();
    const ir = markdownToIR(paragraph);
    const labels = [...ir.links, ...ir.styles]
      .toSorted((a, b) => a.start - b.start || b.end - a.end)
      .filter(
        (span, i, all) => !i || span.start !== all[i - 1]!.start || span.end !== all[i - 1]!.end,
      )
      .map((span) => ir.text.slice(span.start, span.end));
    return { end, labels, text: ir.text, source: paragraph };
  });
}

function heldSegments(
  ranges: ObservedRange[],
  result: string,
  heldIndex: number,
  tainted?: boolean,
): CliReplySegment[] {
  const segments: CliReplySegment[] = [];
  let answer: CliReplyRange[] = [];
  const emitAnswer = () => {
    if (answer.length) {
      segments.push({ text: result, ranges: answer, heldIndex });
      answer = [];
    }
  };
  const boundaries = [0, ...paragraphStarts(result)];
  let formatted: ReturnType<typeof claudeReplyParagraphs> | undefined;
  const formattedParagraph = (text: string, limit: number) => {
    formatted ??= claudeReplyParagraphs(result, boundaries);
    return formatted.find(
      (p) =>
        p.end > cursor &&
        p.end <= limit &&
        ((p.text !== p.source && p.text === text) || p.labels.includes(text)),
    );
  };
  let cursor = 0;
  const gap = (end: number, coveredExternalIds?: string[]) => {
    const raw = result.slice(cursor, end);
    const trimmed = raw.replace(/^\n+/u, "");
    const text = trimmed.replace(/\n+$/u, "");
    if (text.trim()) {
      const start = cursor + raw.length - trimmed.length;
      answer.push({
        kind: "held",
        ...(coveredExternalIds?.length && { coveredExternalIds }),
        text,
        start,
        end: start + text.length,
        timestamp: Date.now(),
        tainted,
      });
    }
  };
  const unmatched: { group: ObservedRange[]; text: string }[] = [];
  const flushBefore = (limit: number) => {
    for (let i = 0; i < unmatched.length; i++) {
      const { group, text } = unmatched[i]!;
      const paragraph =
        group[0]!.kind !== "commentary" && cursor < limit
          ? formattedParagraph(text, limit)
          : undefined;
      if (paragraph) {
        const ids = group.flatMap((r) => (r.externalId ? [r.externalId] : []));
        if (paragraph.text !== text) {
          let label = paragraph.labels.findIndex((value) => value === text);
          while (i + 1 < unmatched.length) {
            const next = unmatched[i + 1]!;
            const at = paragraph.labels.findIndex(
              (value, index) => index > label && value === next.text,
            );
            if (at < 0 || next.group[0]!.kind === "commentary") {
              break;
            }
            for (const range of next.group) {
              if (range.externalId) {
                ids.push(range.externalId);
              }
            }
            label = at;
            i++;
          }
        }
        gap(paragraph.end, ids);
        cursor = paragraph.end;
        continue;
      }
      emitAnswer();
      for (const range of group) {
        segments.push({
          text: range.text,
          ranges: [{ ...range, start: 0, end: range.text.length }],
        });
      }
    }
    unmatched.length = 0;
    gap(limit);
    cursor = limit;
  };
  for (let i = 0; i < ranges.length;) {
    const first = ranges[i]!;
    let last = i + 1;
    if (first.sourceId && first.kind === "commentary") {
      while (ranges[last]?.sourceId === first.sourceId) {
        last++;
      }
      const parts = ranges.slice(i, last);
      for (const offset of boundaries) {
        if (offset < cursor || !result.startsWith(first.text, offset)) {
          continue;
        }
        const aligned: CliReplyRange[] = [];
        let end = offset;
        for (const part of parts) {
          while (
            end < result.length &&
            /\s/u.test(result.charAt(end)) &&
            !result.startsWith(part.text, end)
          ) {
            end++;
          }
          if (!result.startsWith(part.text, end)) {
            break;
          }
          aligned.push({ ...part, start: end, end: end + part.text.length });
          end += part.text.length;
        }
        if (
          aligned.length === parts.length &&
          parts.length > 1 &&
          (end === result.length || result.startsWith("\n\n", end))
        ) {
          flushBefore(offset);
          answer.push(...aligned);
          cursor = end;
          i = last;
          break;
        }
      }
      if (i === last) {
        continue;
      }
      last = i + 1;
    }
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
            !(first.detached && first.kind === "commentary") &&
            offset >= cursor &&
            (end === result.length || result.slice(end, end + 2) === "\n\n") &&
            result.slice(offset, end) === text
          );
        });
    if (start === undefined) {
      if (group.length > 1 && !formattedParagraph(text, result.length)) {
        for (const range of group) {
          unmatched.push({ group: [range], text: range.text });
        }
      } else {
        unmatched.push({ group, text });
      }
      continue;
    }
    flushBefore(start);
    for (const range of group) {
      const end = cursor + range.text.length;
      answer.push({ ...range, start: cursor, end });
      cursor = end;
    }
  }
  flushBefore(result.length);
  emitAnswer();
  return segments;
}

export function createClaudeReplyRanges() {
  const settled: CliReplySegment[] = [];
  let ranges: ObservedRange[] = [];
  let origin = 0;
  let cursor = 0;
  let rejectedSuffix = false;
  let messageStart = 0;
  let firstRange = 0;
  let messageFloor = 0;
  function acceptedRanges(stream: string, current: ObservedRange[]): ObservedRange[] {
    const match = interruptedProtocolStart(stream.slice(messageStart));
    if (match === undefined) {
      return current;
    }
    const cut = messageStart + match - origin;
    const accepted = current.slice(0, firstRange);
    for (const range of current.slice(firstRange)) {
      if (range.detached || range.end <= cut) {
        accepted.push(range);
        continue;
      }
      const prefix = range.text.slice(0, Math.max(0, cut - range.start)).trimEnd();
      if (prefix) {
        accepted.push({
          ...range,
          kind: "pending",
          externalId: undefined,
          coveredExternalIds: range.externalId ? [range.externalId] : undefined,
          text: prefix,
          end: range.start + prefix.length,
        });
      }
      break;
    }
    return accepted;
  }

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
  const advance = (end: number) => {
    messageStart = cursor = end;
    firstRange = ranges.length;
    rejectedSuffix = false;
  };
  const boundary = (
    stream: string,
    kind: "commentary" | "pending",
    tainted?: boolean,
    buffer = "",
    messageId?: string,
  ) => {
    const full = stream + buffer;
    flush(full, kind, tainted);
    ranges = acceptedRanges(full, ranges);
    if (kind === "commentary") {
      for (const range of ranges.slice(firstRange)) {
        if (range.kind === "pending") {
          range.externalId = undefined;
        }
        range.kind = "commentary";
        if (buffer) {
          range.detached = true;
          range.noteMessageId = messageId;
          range.start = 0;
          range.end = range.text.length;
        }
      }
    }
    if (kind === "pending") {
      messageFloor = ranges.length;
    }
    advance(stream.length);
  };
  return {
    boundary,
    toolResult(resultId: string) {
      const last = ranges.at(-1) ?? settled.at(-1)?.ranges.at(-1);
      if (last) {
        last.deliveryResultId = resultId;
      }
    },
    record(
      stream: string,
      text: string,
      externalId: string,
      messageId?: string,
      tainted?: boolean,
      content?: unknown,
    ) {
      const parts = nativeToolParts(content);
      if (parts.length && !rejectedSuffix) {
        const end = stream.trimEnd().length;
        const start = end - text.length;
        if (start >= cursor && stream.slice(start, end) === text) {
          flush(stream.slice(0, start), "pending", tainted);
        }
        const notes = parts.length - 1;
        const existing = ranges.slice(-notes);
        const streamed =
          ranges.length - notes >= messageFloor &&
          existing.length === notes &&
          existing.every(
            (range, i) =>
              range.kind === "commentary" &&
              !range.externalId &&
              !range.sourceId &&
              (!range.noteMessageId || range.noteMessageId === messageId) &&
              range.text === parts[i],
          );
        if (streamed) {
          ranges.splice(-notes);
          firstRange = Math.min(firstRange, ranges.length);
        }
        for (const [index, part] of parts.entries()) {
          const cut = interruptedProtocolStart(part);
          const valid = part.slice(0, cut).trimEnd();
          if (valid) {
            ranges.push({
              kind: index < notes ? "commentary" : "pending",
              start: 0,
              end: valid.length,
              text: valid,
              detached: true,
              sourceId: externalId,
              ...(index === 0 && { coveredExternalIds: [externalId] }),
              timestamp: Date.now(),
              tainted,
            });
          }
          if (cut !== undefined) {
            rejectedSuffix = true;
            break;
          }
        }
        cursor = stream.length;
        return;
      }
      const end = stream.trimEnd().length;
      const start = end - text.length;
      const covered = start >= cursor && stream.slice(start, end) === text;
      flush(covered ? stream.slice(0, start) : stream, "pending", tainted);
      cursor = stream.length;
      if (rejectedSuffix) {
        return;
      }
      const cut = covered ? undefined : interruptedProtocolStart(text);
      rejectedSuffix = cut !== undefined;
      const valid = text.slice(0, cut).trimEnd();
      if (!valid.trim()) {
        return;
      }
      const previous = ranges.at(-1);
      if (
        !covered &&
        messageId &&
        previous?.noteMessageId === messageId &&
        !previous.externalId &&
        previous.text === valid
      ) {
        if (cut === undefined) {
          previous.externalId = externalId;
        } else {
          previous.coveredExternalIds = [externalId];
        }
        return;
      }
      const offset = covered ? start - origin : 0;
      ranges.push({
        kind: cut === undefined ? "native" : "pending",
        start: offset,
        end: offset + valid.length,
        text: valid,
        externalId,
        ...(cut !== undefined && { coveredExternalIds: [externalId] }),
        timestamp: Date.now(),
        tainted,
        ...(!covered && { detached: true as const }),
      });
    },
    discard(externalId: string) {
      ranges = ranges.filter(
        (range) => range.externalId !== externalId && range.sourceId !== externalId,
      );
    },
    reject(end: number) {
      ranges = ranges.filter((range) => range.detached || range.end <= end - origin);
      advance(end);
    },
    hold(stream: string, result: string, tainted?: boolean) {
      flush(stream, "pending", tainted);
      settled.push(
        ...heldSegments(acceptedRanges(stream, ranges), result, settled.length, tainted),
      );
      ranges = [];
      messageFloor = 0;
      origin = stream.length;
      advance(origin);
    },
    snapshot(stream: string, tainted?: boolean): CliReplySegment[] {
      const tail = pending(stream, "pending", tainted);
      const current = acceptedRanges(stream, tail ? [...ranges, tail] : ranges);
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
