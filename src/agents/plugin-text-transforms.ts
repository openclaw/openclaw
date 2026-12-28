import { providerSnapshotText } from "@openclaw/ai/internal/shared";
import {
  copyAssistantEventTimes,
  getAssistantEventTimes,
  updateAssistantTextPrefix,
} from "@openclaw/llm-core/event-stream";
import {
  getRuntimeContextDataRanges,
  getRuntimeContextDataText,
  setRuntimeContextDataRanges,
  type RuntimeContextDataRange,
} from "@openclaw/llm-core/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AssistantMessage, AssistantMessageEvent } from "../llm/types.js";
import { mapAssistantMessageStream } from "../llm/utils/stream-wrapper.js";
import type { PluginTextReplacement, PluginTextTransforms } from "../plugins/cli-backend.types.js";
import { mapNestedStrings } from "../shared/map-nested-strings.js";
import type { StreamFn } from "./runtime/index.js";
import type { MutableAssistantMessageEventStream } from "./stream-compat.js";
import { createStreamIteratorWrapper } from "./stream-iterator-wrapper.js";

export function mergePluginTextTransforms(
  ...transforms: Array<PluginTextTransforms | undefined>
): PluginTextTransforms | undefined {
  const input = transforms.flatMap((entry) => entry?.input ?? []);
  const output = transforms.flatMap((entry) => entry?.output ?? []);
  if (input.length === 0 && output.length === 0) {
    return undefined;
  }
  return {
    ...(input.length > 0 ? { input } : {}),
    ...(output.length > 0 ? { output } : {}),
  };
}

function* replacementOffsets(text: string, from: string | RegExp): Generator<RegExpIndicesArray> {
  if (typeof from === "string") {
    const start = text.indexOf(from);
    if (start >= 0) {
      yield [[start, start + from.length]];
    }
    return;
  }
  const pattern = new RegExp(from.source, from.hasIndices ? from.flags : "d" + from.flags);
  pattern.lastIndex = from.global ? 0 : from.lastIndex;
  for (const match of pattern[Symbol.matchAll](text)) {
    if (match.indices) {
      yield match.indices;
    }
  }
}

function replacementWidth(
  spans: RegExpIndicesArray,
  prefixSpans: RegExpIndicesArray,
  textLength: number,
  length: number,
  to: string,
) {
  const whole = spans[0]!;
  const [start, end] = whole;
  let retained = 0;
  let copied = 0;
  let prefixEnd = 0;
  let suffixStart: number | undefined;
  let offset = 0;
  const substitutions = spans.groups ? /\$([$&`']|\d{1,2}|<[^>]*>)/gu : /\$([$&`']|\d{1,2})/gu;
  for (const token of to.matchAll(substitutions)) {
    retained += token.index - offset;
    offset = token.index + token[0].length;
    const key = token[0].slice(1);
    let span: [number, number] | undefined;
    let prefixSpan: [number, number] | undefined;
    if (key === "&") {
      span = whole;
      prefixSpan = prefixSpans[0];
    } else if (key === "`") {
      span = [0, start];
      prefixSpan = span;
    } else if (key === "'") {
      span = [end, textLength];
      prefixSpan = [prefixSpans[0]?.[1] ?? end, length];
    } else if (key.startsWith("<") && spans.groups) {
      const name = key.slice(1, -1);
      span = spans.groups[name];
      prefixSpan = prefixSpans.groups?.[name];
    } else {
      let index = Number(key);
      if (
        key.length === 2 &&
        index >= spans.length &&
        Number(key[0]) > 0 &&
        Number(key[0]) < spans.length
      ) {
        index = Number(key[0]);
        offset--;
      }
      if (!(index > 0 && index < spans.length)) {
        retained += key === "$" ? 1 : token[0].length;
        continue;
      }
      span = spans[index];
      prefixSpan = prefixSpans[index];
    }
    if (span || prefixSpan) {
      if (!span || !prefixSpan || span[0] !== prefixSpan[0]) {
        return { retained, partial: true };
      }
      if (span[0] < start && prefixEnd === retained) {
        prefixEnd = retained + Math.min(start, span[1]) - span[0];
      }
      if (span[1] > end) {
        suffixStart ??= retained + Math.max(0, end - span[0]);
      }
      if (copied === retained && span[0] === start + retained) {
        copied += Math.min(end, span[1]) - span[0];
      }
      retained += Math.max(0, Math.min(span[1], prefixSpan[1], length) - span[0]);
      if (span[1] !== prefixSpan[1] || span[1] > length) {
        return { retained, partial: true };
      }
    }
  }
  retained += to.length - offset;

  return { retained, partial: false, prefixEnd, suffixStart, copied };
}

function retainedMatchPrefix(text: string, start: number, width: number, to: string, copied = 0) {
  if (copied) {
    return Math.min(width, copied);
  }
  let length = 0;
  while (length < width && to[length] !== "$" && text[start + length] === to[length]) {
    length++;
  }
  return length;
}

function rewrittenPrefixLength(text: string, length: number, from: string | RegExp, to: string) {
  const initial =
    typeof from === "string" ? undefined : replacementOffsets(text.slice(0, length), from);
  let cursor = 0;
  let retained = 0;
  for (const spans of replacementOffsets(text, from)) {
    const whole = spans[0];
    if (!whole) {
      return retained;
    }
    const [start, end] = whole;
    if (start >= length) {
      break;
    }
    retained += start - cursor;
    const standalone = initial?.next();
    if (standalone?.done || (standalone ? standalone.value[0]?.[0] !== start : end > length)) {
      const copied = to.startsWith("$")
        ? replacementWidth(spans, spans, text.length, text.length, to).copied
        : undefined;
      return retained + retainedMatchPrefix(text, start, Math.min(end, length) - start, to, copied);
    }
    const prefixSpans = standalone?.value ?? spans;
    cursor = end;
    const width = replacementWidth(spans, prefixSpans, text.length, length, to);
    retained += width.retained;
    if (width.partial) {
      return retained;
    }
    if (end > length || prefixSpans[0]?.[1] !== end) {
      return retained;
    }
  }
  return retained + length - cursor;
}

export function applyPluginTextReplacements(
  text: string,
  replacements?: PluginTextReplacement[],
  dataRanges?: RuntimeContextDataRange[],
  queuedPrefix?: { length: number; liveRange?: number[] },
): string {
  if (!replacements || replacements.length === 0 || !text) {
    return text;
  }
  let next = text;
  for (const { from, to } of replacements) {
    if (queuedPrefix?.liveRange) {
      mapSnapshotRanges(next, queuedPrefix.liveRange, from, to, true);
      queuedPrefix.length = queuedPrefix.liveRange[0] ?? 0;
    } else if (queuedPrefix?.length) {
      queuedPrefix.length = rewrittenPrefixLength(next, queuedPrefix.length, from, to);
    }
    if (!dataRanges?.length || to.includes("$")) {
      const rewritten = next.replace(from, to);
      if (dataRanges?.length && rewritten !== next) {
        dataRanges.length = 0;
      }
      next = rewritten;
      continue;
    }
    let shift = 0;
    next = next.replace(from, (match: string, ...args: unknown[]) => {
      const start = args.findLast((arg): arg is number => typeof arg === "number")! + shift;
      const end = start + match.length;
      const delta = to.length - match.length;
      if (match !== to) {
        for (let i = dataRanges.length - 1; i >= 0; i--) {
          const range = dataRanges[i]!;
          if (end <= range.start) {
            range.start += delta;
            range.end += delta;
          } else if (start < range.end) {
            if (start >= range.start && end <= range.end && range.end + delta > range.start) {
              range.end += delta;
            } else {
              dataRanges.splice(i, 1);
            }
          }
        }
      }
      shift += delta;
      return to;
    });
  }
  return next;
}

function transformContentText(
  content: unknown,
  replacements?: PluginTextReplacement[],
  mode: "content" | "arguments" | "message" = "content",
): unknown {
  if (mode === "arguments") {
    return mapNestedStrings(content, (value) => applyPluginTextReplacements(value, replacements));
  }
  if (mode === "message" && !isRecord(content)) {
    return content;
  }
  if (typeof content === "string") {
    return applyPluginTextReplacements(content, replacements);
  }
  if (Array.isArray(content)) {
    return content.map((entry) => transformContentText(entry, replacements, mode));
  }
  if (!isRecord(content)) {
    return content;
  }
  const next = { ...content };
  if (mode === "content" && typeof next.text === "string") {
    next.text = applyPluginTextReplacements(next.text, replacements);
    if (next.type === "text" && next.text === content.text && !Object.hasOwn(next, "content")) {
      return content;
    }
  }
  if (Object.hasOwn(next, "content")) {
    next.content = transformContentText(next.content, replacements);
  }
  if (mode === "content" && next.type === "toolCall" && Object.hasOwn(next, "arguments")) {
    next.arguments = transformContentText(next.arguments, replacements, "arguments");
  }
  if (mode === "message" && typeof next.errorMessage === "string") {
    next.errorMessage = applyPluginTextReplacements(next.errorMessage, replacements);
  }
  return next;
}

function copyReplacementState(replacements: PluginTextReplacement[]) {
  const patterns = new Map<RegExp, RegExp>();
  return replacements.map(({ from, to }) => {
    if (typeof from === "string") {
      return { from, to };
    }
    let copy = patterns.get(from);
    if (!copy) {
      copy = new RegExp(from.source, from.flags);
      copy.lastIndex = from.lastIndex;
      patterns.set(from, copy);
    }
    return { from: copy, to };
  });
}

function transformAssistantEventText(
  event: unknown,
  replacements?: PluginTextReplacement[],
): AssistantMessageEvent {
  if (!isRecord(event) || !replacements || replacements.length === 0) {
    return event as AssistantMessageEvent;
  }
  const next = { ...event };
  copyAssistantEventTimes(event, next);
  if (next.type === "text_delta" && typeof next.delta === "string") {
    const timing = getAssistantEventTimes(next);
    const length = timing?.firstTextLength;
    let liveRange: number[] | undefined;
    if (timing?.liveAppend && length !== undefined) {
      liveRange = [];
      for (
        let append: typeof timing.liveAppend | undefined = timing.liveAppend;
        append;
        append = append.previous
      ) {
        liveRange.push(append.end, append.end);
      }
      liveRange.push(length, length);
      liveRange.reverse();
      liveRange.push(next.delta.length);
    }
    const prefix = length !== undefined ? { length, liveRange } : undefined;
    const source = next.delta;
    const initial =
      length !== undefined && length < source.length
        ? copyReplacementState(replacements)
        : undefined;
    const rewritten = applyPluginTextReplacements(source, replacements, undefined, prefix);
    next.delta = rewritten;
    if (prefix) {
      updateAssistantTextPrefix(
        next,
        prefix.length,
        prefix.liveRange,
        initial
          ? (sourceEnd, outputStart) => {
              if (sourceEnd === source.length) {
                return true;
              }
              const early = applyPluginTextReplacements(source.slice(0, sourceEnd), initial);
              return (
                early.startsWith(rewritten.slice(0, outputStart)) &&
                early.codePointAt(outputStart) === rewritten.codePointAt(outputStart)
              );
            }
          : undefined,
      );
    }
  }
  if (next.type === "text_end" && typeof next.content === "string") {
    next.content = applyPluginTextReplacements(next.content, replacements);
  }
  if (
    next.type === "toolcall_end" &&
    isRecord(next.toolCall) &&
    Object.hasOwn(next.toolCall, "arguments")
  ) {
    next.toolCall = {
      ...next.toolCall,
      arguments: transformContentText(next.toolCall.arguments, replacements, "arguments"),
    };
  }
  for (const field of ["partial", "message", "error"]) {
    if (Object.hasOwn(next, field)) {
      next[field] = transformContentText(next[field], replacements, "message");
    }
  }
  return next as AssistantMessageEvent;
}

function wrapStreamTextTransforms(
  stream: MutableAssistantMessageEventStream,
  replacements?: PluginTextReplacement[],
): MutableAssistantMessageEventStream {
  if (!replacements || replacements.length === 0) {
    return stream;
  }
  const originalResult = stream.result.bind(stream);
  stream.result = async () =>
    transformContentText(await originalResult(), replacements, "message") as AssistantMessage;

  const originalAsyncIterator = stream[Symbol.asyncIterator].bind(stream);
  stream[Symbol.asyncIterator] = function () {
    return createStreamIteratorWrapper({
      iterator: originalAsyncIterator(),
      next: async (streamIterator) => {
        const result = await streamIterator.next();
        return result.done
          ? result
          : {
              done: false as const,
              value: transformAssistantEventText(result.value, replacements),
            };
      },
    });
  };
  return stream;
}

function mapSnapshotRanges(
  text: string,
  ends: number[],
  from: string | RegExp,
  to: string,
  queued = false,
) {
  const lengthIndex = ends.length - 1;
  let checkLiveBoundary = queued;
  const cursors = [0, 1];
  const substitution = to.includes("$");
  let shift = 0;
  for (const spans of replacementOffsets(text, from)) {
    const match = spans[0];
    if (!match) {
      continue;
    }
    const [start, end] = match;
    const replacement = substitution
      ? replacementWidth(spans, spans, text.length, text.length, to)
      : undefined;
    const width = replacement?.retained ?? to.length;
    const preserved = retainedMatchPrefix(text, start, end - start, to, replacement?.copied);
    for (const side of [0, 1]) {
      let index = cursors[side]!;
      while (index < lengthIndex) {
        const position = ends[index]!;
        if (position > end) {
          break;
        }
        if (position < start) {
          ends[index] = position + shift;
        } else if (start === end) {
          if (position > 0 && (position === text.length || side === 1)) {
            break;
          }
          ends[index] = position + shift;
        } else if (position === end) {
          if (side === 1 || replacement?.suffixStart === undefined) {
            break;
          }
          ends[index] = start + shift + replacement.suffixStart;
        } else if (position === start) {
          ends[index] = start + shift + side * (replacement?.prefixEnd ?? 0);
        } else if (position <= start + preserved) {
          ends[index] = position + shift;
        } else if (checkLiveBoundary && side === 0 && index > 0 && width > preserved) {
          checkLiveBoundary = false;
          const independent = rewrittenPrefixLength(text, position, from, to);
          ends[index] = Math.max(
            start + shift + preserved,
            Math.min(start + shift + width, independent),
          );
        } else {
          ends[index] = start + shift + (side === 0 ? preserved : width);
        }
        index += 2;
      }
      cursors[side] = index;
    }
    shift += width - (end - start);
  }
  for (let index of cursors) {
    for (; index < lengthIndex; index += 2) {
      ends[index]! += shift;
    }
  }
  ends[lengthIndex] = text.length + shift;
}

function projectSnapshotText(
  text: string,
  replacements: PluginTextReplacement[],
  partEnds?: number[],
  phase?: "settled",
): string | undefined {
  let prefix = text;
  for (const { from, to } of replacements) {
    if (!phase) {
      if (typeof from !== "string" || to.includes("$'")) {
        return undefined;
      }
      const start = prefix.indexOf(from);
      if (start < 0 && prefix) {
        return undefined;
      }
      if (start >= 0 && partEnds?.length) {
        const end = start + from.length;
        const spans: RegExpIndicesArray = [[start, end]];
        const width = replacementWidth(spans, spans, prefix.length, prefix.length, to).retained;
        partEnds.forEach((position, index) => {
          if (position > start) {
            partEnds[index] =
              position >= end
                ? position + width - from.length
                : to.startsWith("$&")
                  ? position
                  : start;
          }
        });
      }
    } else if (partEnds?.length) {
      mapSnapshotRanges(prefix, partEnds, from, to);
    }
    const pattern = typeof from === "string" ? from : new RegExp(from.source, from.flags);
    if (typeof pattern !== "string" && typeof from !== "string") {
      pattern.lastIndex = from.lastIndex;
    }
    prefix = prefix.replace(pattern, to);
  }
  return prefix;
}

export function wrapStreamFnTextTransforms(params: {
  streamFn: StreamFn;
  input?: PluginTextReplacement[];
  output?: PluginTextReplacement[];
  transformSystemPrompt?: boolean;
}): StreamFn {
  return (model, context, options) => {
    const nextContext = params.input?.length
      ? ({
          ...context,
          systemPrompt:
            params.transformSystemPrompt !== false && context.systemPrompt !== undefined
              ? applyPluginTextReplacements(context.systemPrompt, params.input)
              : context.systemPrompt,
          messages: context.messages.map((message) => {
            if (message.role === "user") {
              const text = getRuntimeContextDataText(message);
              const ranges = getRuntimeContextDataRanges(message);
              if (text !== undefined && ranges?.length) {
                const mapped = ranges.map(({ start, end }) => ({ start, end }));
                const replacement = applyPluginTextReplacements(text, params.input, mapped);
                const content =
                  typeof message.content === "string"
                    ? replacement
                    : [{ type: "text" as const, text: replacement }];
                const rewritten = { ...message, content };
                setRuntimeContextDataRanges(rewritten, mapped);
                return rewritten;
              }
            }
            return transformContentText(message, params.input, "message");
          }),
        } as Parameters<StreamFn>[1])
      : context;
    const output = params.output;
    const nextOptions = output?.length
      ? providerSnapshotText.withProjection(options ?? {}, (text, partEnds, phase) =>
          projectSnapshotText(text, output, partEnds, phase),
        )
      : options;
    return mapAssistantMessageStream(params.streamFn(model, nextContext, nextOptions), (stream) =>
      wrapStreamTextTransforms(stream, params.output),
    );
  };
}
