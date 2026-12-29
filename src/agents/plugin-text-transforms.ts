import { providerRequestObservation, providerSnapshotText } from "@openclaw/ai/internal/shared";
import {
  type AssistantTextSlice,
  copyAssistantEventTimes,
  prepareAssistantTextProjection,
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

type ProjectCopy = (
  start: number,
  end: number,
  output: number,
  literalLength?: number,
  matchEnd?: number,
) => void;

function projectLiteral(
  text: string,
  start: number,
  end: number,
  literal: string,
  output: number,
  project: ProjectCopy,
  matchStart = start,
) {
  const width = literal.length;
  const shared = Math.min(width, end - start);
  let prefix = 0;
  while (prefix < shared && text[start + prefix] === literal[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (suffix < shared - prefix && text[end - suffix - 1] === literal[width - suffix - 1]) {
    suffix++;
  }
  if (prefix) {
    project(start, start + prefix, output);
  }
  if (prefix + suffix < width) {
    const left = start + prefix;
    const right = end - suffix;
    const anchor = left === right && left > matchStart ? left - 1 : left;
    project(anchor, right, output + prefix, width - prefix - suffix);
  }
  if (suffix) {
    project(end - suffix, end, output + width - suffix);
  }
}

function replacementWidth(
  spans: RegExpIndicesArray,
  prefixSpans: RegExpIndicesArray,
  text: string,
  length: number,
  to: string,
  projectCopy?: ProjectCopy,
  output = 0,
) {
  const whole = spans[0]!;
  const [start, end] = whole;
  let retained = 0;
  let copied = 0;
  let unresolvedSubstitution = false;
  let literalStart = start;
  let pendingLiteral = "";
  const projectThrough = (until: number) => {
    if (projectCopy && pendingLiteral) {
      projectLiteral(
        text,
        literalStart,
        Math.max(literalStart, Math.min(end, until)),
        pendingLiteral,
        output + retained - pendingLiteral.length,
        projectCopy,
        start,
      );
      pendingLiteral = "";
    }
  };
  const appendLiteral = (literal: string) => {
    if (projectCopy) {
      pendingLiteral += literal;
    }
    if (copied === retained) {
      for (
        let i = 0;
        i < literal.length && start + copied < end && text[start + copied] === literal[i];
        i++
      ) {
        copied++;
      }
    }
    retained += literal.length;
  };
  let capture: [number, number] | undefined;
  let prefixEnd = 0;
  let suffixStart: number | undefined;
  let offset = 0;
  const substitutions = spans.groups ? /\$([$&`']|\d{1,2}|<[^>]*>)/gu : /\$([$&`']|\d{1,2})/gu;
  for (const token of to.matchAll(substitutions)) {
    const literal = to.slice(offset, token.index);
    unresolvedSubstitution ||=
      !spans.groups && literal.lastIndexOf("$<") > literal.lastIndexOf(">");
    appendLiteral(literal);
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
      span = [end, text.length];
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
        appendLiteral(key === "$" ? "$" : token[0]);
        continue;
      }
      span = spans[index];
      prefixSpan = prefixSpans[index];
    }
    if (span || prefixSpan) {
      if (!span || !prefixSpan || span[0] !== prefixSpan[0]) {
        return { retained, partial: true };
      }
      if (span[1] > span[0]) {
        if (projectCopy) {
          projectThrough(span[0]);
          projectCopy(span[0], span[1], output + retained, undefined, end);
          literalStart = Math.max(start, Math.min(end, span[1]));
        }
        if (span[0] >= start && span[1] <= end) {
          if (retained === 0) {
            capture = span;
          } else if (capture && capture[1] === span[0] && capture[1] - capture[0] === retained) {
            capture = [capture[0], span[1]];
          }
        }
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
  appendLiteral(to.slice(offset));
  projectThrough(end);

  return {
    retained,
    partial: false,
    unresolvedSubstitution,
    prefixEnd,
    suffixStart,
    copied,
    capture: capture && capture[1] - capture[0] === retained ? capture : undefined,
  };
}

function rewrittenPrefixLength(
  text: string,
  length: number,
  from: string | RegExp,
  to: string,
  context?: string,
  sourceStart = 0,
  reconstructed = false,
) {
  const initial =
    typeof from === "string"
      ? undefined
      : replacementOffsets(context ?? text.slice(0, length), from);
  let cursor = 0;
  let retained = 0;
  for (const spans of replacementOffsets(text, from)) {
    const whole = spans[0];
    if (!whole) {
      return retained;
    }
    const [start, end] = whole;
    if (start > length || (start === length && end > start)) {
      break;
    }
    retained += start - cursor;
    const standalone = initial?.next();
    if (start < sourceStart && end <= sourceStart) {
      const width = replacementWidth(spans, spans, text, text.length, to);
      if (reconstructed && length < text.length && width.unresolvedSubstitution) {
        return 0;
      }
      retained += width.retained;
      cursor = end;
      continue;
    }
    if (standalone?.done || (standalone ? standalone.value[0]?.[0] !== start : end > length)) {
      const { copied } = replacementWidth(spans, spans, text, text.length, to);
      return retained + Math.min(copied ?? 0, length - start);
    }
    const prefixSpans = standalone?.value ?? spans;
    cursor = end;
    const width = replacementWidth(spans, prefixSpans, text, length, to);
    if (width.partial) {
      return reconstructed ? retained : retained + width.retained;
    }
    retained += width.retained;
    if (end > length || prefixSpans[0]?.[1] !== end) {
      return retained;
    }
  }
  return retained + length - cursor;
}

type ProjectedSlice = AssistantTextSlice & { offset?: number; generated?: number[] };
type SourceRange = {
  sourceStart?: number;
  slices?: ProjectedSlice[];
  step?: number;
};

type QueuedPrefix = SourceRange & {
  length: number;
  standalone?: string;
  standaloneRange?: SourceRange;
  arrivals?: AssistantTextSlice[];
  reconstructed?: boolean;
};

function projectSlices(
  input: ProjectedSlice[],
  text: string,
  from: string | RegExp,
  to: string,
  side: 0 | 1,
  step = 0,
) {
  const slices: ProjectedSlice[] = [];
  let matchStart = 0;
  let requiredInput: number | undefined;
  let requiredEnd: number | undefined;
  const append = (
    source: ProjectedSlice,
    end: number,
    completion?: AssistantTextSlice,
    offset?: number,
    matchOwner?: number,
    generated = source.generated,
  ) => {
    const { owner } = source;
    const requiredFrom = Math.min(source.requiredFrom ?? owner, requiredInput ?? owner);
    const requiredTo = Math.max(source.requiredTo ?? owner, requiredEnd ?? owner);
    let available = source.available;
    if (
      completion &&
      (matchOwner ?? owner) <= owner &&
      (completion.owner > owner || completion.available)
    ) {
      const candidates = new Set([
        ...(available ?? []),
        completion.owner,
        ...(completion.available ?? []),
      ]);
      available = Array.from(candidates)
        .filter((index) => index > owner)
        .toSorted((a, b) => a - b);
    }
    const previous = slices.at(-1);
    if (
      previous?.owner === owner &&
      previous.requiredFrom === requiredFrom &&
      previous.requiredTo === requiredTo &&
      previous.available === available &&
      previous.offset === undefined &&
      offset === undefined
    ) {
      previous.end = end;
    } else {
      slices.push({ owner, end, available, offset, requiredFrom, requiredTo, generated });
    }
  };
  const sliceAt = (position: number) => {
    let low = 0;
    let high = input.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (input[mid]!.end <= position) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  };
  const project: ProjectCopy = (start, end, output, literalLength, matchEnd) => {
    let low = sliceAt(literalLength && side === 0 && end > start ? end - 1 : start);
    if (literalLength) {
      if (start === end && low > 0 && input[low - 1]?.end === start && from instanceof RegExp) {
        const atBoundary = new RegExp(from.source, from.sticky ? from.flags : from.flags + "y");
        atBoundary.lastIndex = start;
        if (atBoundary.exec(text.slice(0, start))?.[0] === "") {
          low--;
        }
      }
      const index = Math.min(low, input.length - 1);
      const source = input[index];
      if (source) {
        let first = Math.min(index, sliceAt(start));
        while (first < index && input[first]?.owner !== source.owner) {
          first++;
        }
        const origin = input[first] ?? source;
        const left = input[first - 1]?.end ?? 0;
        const anchor =
          origin.offset === undefined ? undefined : origin.offset + Math.max(0, start - left);
        const generated =
          anchor === undefined ? undefined : [...(origin.generated ?? []), step, anchor];
        if (generated) {
          for (let k = first + 1; k < input.length && input[k - 1]!.end < end; k++) {
            const current = input[k]!;
            const previous = input[k - 1]!;
            const previousStart = input[k - 2]?.end ?? 0;
            if (
              previous.generated !== current.generated ||
              current.offset !== (previous.offset ?? 0) + previous.end - previousStart
            ) {
              generated.push(
                -1,
                previous.end - start,
                current.offset ?? -1,
                ...(current.generated ?? []),
              );
            }
          }
        }
        const offset = generated ? output - matchStart - shift : undefined;
        append(source, output + literalLength, undefined, offset, undefined, generated);
      }
      return;
    }
    const completion = matchEnd !== undefined ? input[sliceAt(matchEnd - 1)] : undefined;
    for (let index = low; index < input.length; index++) {
      const slice = input[index]!;
      const left = input[index - 1]?.end ?? 0;
      const offset =
        slice.offset === undefined ? undefined : slice.offset + Math.max(0, start - left);
      append(
        slice,
        output + Math.min(end, slice.end) - start,
        completion,
        offset,
        completion ? input[sliceAt(matchStart)]?.owner : undefined,
      );
      if (slice.end >= end) {
        break;
      }
    }
  };
  const substitution = to.includes("$");
  let cursor = 0;
  let shift = 0;
  for (const spans of replacementOffsets(text, from)) {
    const match = spans[0];
    if (!match) {
      continue;
    }
    const [start, end] = match;
    if (start > cursor) {
      project(cursor, start, cursor + shift);
    }
    cursor = end;
    matchStart = start;
    let readStart = start;
    let readEnd = end;
    for (const span of spans) {
      if (span && span[1] > span[0]) {
        readStart = Math.min(readStart, span[0]);
        readEnd = Math.max(readEnd, span[1]);
      }
    }
    if (from instanceof RegExp && readStart > 0) {
      const prefix = input[0];
      requiredInput = prefix?.requiredFrom ?? prefix?.owner;
    }
    for (let index = sliceAt(readStart); index < input.length; index++) {
      const matched = input[index]!;
      const first = matched.requiredFrom ?? matched.owner;
      requiredInput = Math.min(requiredInput ?? first, first);
      requiredEnd = Math.max(requiredEnd ?? 0, matched.requiredTo ?? matched.owner);
      if (matched.end >= readEnd) {
        break;
      }
    }
    const replacement = substitution
      ? replacementWidth(spans, spans, text, text.length, to, project, start + shift)
      : undefined;
    const width = replacement?.retained ?? to.length;
    if (!substitution && width) {
      let literalEnd = end;
      if (
        from instanceof RegExp &&
        width < end - start &&
        text.endsWith(to, end) &&
        !text.startsWith(to, start)
      ) {
        const earlier = new RegExp(from.source, from.sticky ? from.flags : from.flags + "y");
        earlier.lastIndex = start;
        const initial = earlier.exec(text.slice(0, end - width));
        if (initial?.[0]) {
          literalEnd = start + initial[0].length;
        }
      }
      projectLiteral(text, start, literalEnd, to, start + shift, project);
    }
    requiredInput = undefined;
    requiredEnd = undefined;
    shift += width - (end - start);
  }
  if (cursor < text.length) {
    project(cursor, text.length, cursor + shift);
  }
  return slices;
}

function mapSourceRange(
  range: SourceRange,
  text: string,
  from: string | RegExp,
  to: string,
  side: 0 | 1,
) {
  const start = range.sourceStart ?? 0;
  const input = range.slices ?? [
    { end: start, owner: 0, offset: 0 },
    { end: text.length, owner: 1, offset: start },
  ];
  range.step = (range.step ?? 0) + 1;
  range.slices = projectSlices(input, text, from, to, side, range.step);
  range.sourceStart = range.slices[0]?.owner === 0 ? range.slices[0].end : 0;
}

export function applyPluginTextReplacements(
  text: string,
  replacements?: PluginTextReplacement[],
  dataRanges?: RuntimeContextDataRange[],
  queuedPrefix?: QueuedPrefix,
  independent?: PluginTextReplacement[],
): string {
  if (!replacements || replacements.length === 0 || !text) {
    return text;
  }
  let next = text;
  if (independent && queuedPrefix?.sourceStart !== undefined) {
    queuedPrefix.standaloneRange ??= { sourceStart: queuedPrefix.sourceStart };
  }
  let index = 0;
  for (const { from, to } of replacements) {
    if (queuedPrefix?.arrivals) {
      queuedPrefix.arrivals = projectSlices(queuedPrefix.arrivals, next, from, to, 1);
    } else if (queuedPrefix?.length) {
      queuedPrefix.length = rewrittenPrefixLength(
        next,
        queuedPrefix.length,
        from,
        to,
        queuedPrefix.standalone,
        queuedPrefix.sourceStart,
        queuedPrefix.reconstructed,
      );
      mapSourceRange(queuedPrefix, next, from, to, 1);
    }
    if (independent && queuedPrefix?.standalone !== undefined) {
      const step = independent[index++]!;
      if (queuedPrefix.standaloneRange) {
        mapSourceRange(
          queuedPrefix.standaloneRange,
          queuedPrefix.standalone,
          step.from,
          step.to,
          0,
        );
      }
      queuedPrefix.standalone = queuedPrefix.standalone.replace(step.from, step.to);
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

function copyLayers(layers: PluginTextReplacement[][]) {
  const patterns = new Map<RegExp, RegExp>();
  return layers.map((replacements) =>
    replacements.map(({ from, to }) => {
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
    }),
  );
}

function sharedSourceEnd(prefix: QueuedPrefix, start: number) {
  const full = prefix.slices;
  const early = prefix.standaloneRange?.slices;
  if (!full || !early) {
    return prefix.length;
  }
  let a = 0;
  let b = 0;
  let position = start;
  while (position < prefix.length) {
    while (full[a] && full[a]!.end <= position) {
      a++;
    }
    while (early[b] && early[b]!.end <= position) {
      b++;
    }
    const left = full[a];
    const right = early[b];
    if (!left || !right) {
      break;
    }
    if (
      left.offset !== undefined &&
      right.offset !== undefined &&
      (left.offset - (full[a - 1]?.end ?? 0) !== right.offset - (early[b - 1]?.end ?? 0) ||
        left.generated?.length !== right.generated?.length ||
        left.generated?.some((value, index) => value !== right.generated?.[index]))
    ) {
      return position;
    }
    position = Math.min(left.end, right.end);
  }
  return prefix.length;
}

function applyLayers(text: string, layers: PluginTextReplacement[][], prefix?: QueuedPrefix) {
  const independent = prefix?.standalone ? copyLayers(layers) : undefined;
  let result = text;
  for (const [index, replacements] of layers.entries()) {
    result = applyPluginTextReplacements(
      result,
      replacements,
      undefined,
      prefix,
      prefix?.standalone ? independent?.[index] : undefined,
    );
  }
  return result;
}

function transformAssistantEventText(
  event: unknown,
  layers: PluginTextReplacement[][],
  observeTiming: boolean,
): AssistantMessageEvent {
  if (!isRecord(event)) {
    return event as AssistantMessageEvent;
  }
  const next = { ...event };
  copyAssistantEventTimes(event, next);
  if (next.type === "text_delta" && typeof next.delta === "string") {
    const timing = prepareAssistantTextProjection(next, observeTiming, (original) => {
      const saved = copyLayers(layers);
      return () => transformAssistantEventText(original, saved, true);
    });
    const length = timing?.firstTextLength;
    const prefix: QueuedPrefix | undefined = length !== undefined ? { length } : undefined;
    if (prefix && timing?.textAppends) {
      const ends: number[] = [];
      for (
        let part: typeof timing.textAppends | undefined = timing.textAppends;
        part;
        part = part.previous
      ) {
        ends.push(part.end);
      }
      prefix.arrivals = ends.toReversed().map((end, owner) => ({ end, owner }));
    }
    const source = next.delta;
    const initial =
      (observeTiming || timing?.trackTextAppends === true) &&
      length !== undefined &&
      length < source.length
        ? copyLayers(layers)
        : undefined;
    const rewritten = applyLayers(source, layers, prefix);
    next.delta = rewritten;
    if (rewritten === "") {
      updateAssistantTextPrefix(next, 0);
    } else if (prefix) {
      const arrivals = prefix.arrivals;
      updateAssistantTextPrefix(
        next,
        prefix.length,
        arrivals,
        initial
          ? (sourceEnd, outputStart, sourceStart, standalone, reconstructed) => {
              const proven: QueuedPrefix = {
                length: sourceEnd,
                sourceStart,
                reconstructed,
                standalone:
                  standalone ??
                  (arrivals && sourceEnd < source.length ? source.slice(0, sourceEnd) : undefined),
              };
              if (arrivals) {
                applyLayers(source, copyLayers(initial), proven);
                for (const range of [proven, proven.standaloneRange]) {
                  if (sourceEnd <= sourceStart || (range?.sourceStart ?? 0) > outputStart) {
                    proven.length = 0;
                    break;
                  }
                  let offset = 0;
                  for (const slice of range?.slices ?? []) {
                    if (slice.owner === 0 && slice.end > outputStart) {
                      proven.length = Math.min(proven.length, offset);
                      break;
                    }
                    offset = slice.end;
                  }
                }
              }
              const early =
                proven.standalone ??
                (sourceEnd === source.length
                  ? rewritten
                  : applyLayers(source.slice(0, sourceEnd), copyLayers(initial)));
              if (
                proven.reconstructed &&
                sourceStart > 0 &&
                sourceEnd < source.length &&
                early === applyLayers(source.slice(0, sourceStart), copyLayers(initial))
              ) {
                return { text: early, end: 0 };
              }
              const limit = Math.min(
                early.length,
                rewritten.length,
                arrivals ? sharedSourceEnd(proven, outputStart) : prefix.length,
              );
              let end = outputStart;
              while (end < limit && early.codePointAt(end) === rewritten.codePointAt(end)) {
                const width = rewritten.codePointAt(end)! > 0xffff ? 2 : 1;
                if (end + width > limit) {
                  break;
                }
                end += width;
              }
              const retained = proven.slices?.find((slice) => slice.end > outputStart);
              const copiedEnd =
                retained && !retained.generated ? Math.min(end, retained.end) : undefined;
              return { text: early, end: end > outputStart ? end : 0, copiedEnd };
            }
          : undefined,
      );
    }
  }
  for (const replacements of layers) {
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
  }
  return next as AssistantMessageEvent;
}

type IteratorFactory = MutableAssistantMessageEventStream[typeof Symbol.asyncIterator];
const outputChains = new WeakMap<
  IteratorFactory,
  { original: IteratorFactory; layers: PluginTextReplacement[][]; observeTiming: boolean }
>();

function wrapStreamTextTransforms(
  stream: MutableAssistantMessageEventStream,
  replacements: PluginTextReplacement[] | undefined,
  observeTiming: boolean,
): MutableAssistantMessageEventStream {
  if (!replacements || replacements.length === 0) {
    return stream;
  }
  const originalResult = stream.result.bind(stream);
  stream.result = async () =>
    transformContentText(await originalResult(), replacements, "message") as AssistantMessage;

  const current = stream[Symbol.asyncIterator];
  const inner = outputChains.get(current);
  const originalAsyncIterator = inner?.original ?? current.bind(stream);
  const layers = inner ? [...inner.layers, replacements] : [replacements];
  const timing = observeTiming || inner?.observeTiming === true;
  stream[Symbol.asyncIterator] = function () {
    return createStreamIteratorWrapper({
      iterator: originalAsyncIterator(),
      next: async (streamIterator) => {
        const result = await streamIterator.next();
        return result.done
          ? result
          : {
              done: false as const,
              value:
                layers.length > 1 && (result.value.type !== "text_delta" || result.value.partial)
                  ? layers.reduce(
                      (event, layer) => transformAssistantEventText(event, [layer], timing),
                      result.value,
                    )
                  : transformAssistantEventText(result.value, layers, timing),
            };
      },
    });
  };
  outputChains.set(stream[Symbol.asyncIterator], {
    original: originalAsyncIterator,
    layers,
    observeTiming: timing,
  });
  return stream;
}

function mapSnapshotRanges(text: string, ends: number[], from: string | RegExp, to: string) {
  const lengthIndex = ends.length - 1;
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
      ? replacementWidth(spans, spans, text, text.length, to)
      : undefined;
    const width = replacement?.retained ?? to.length;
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
        } else if (replacement?.capture) {
          ends[index] =
            start + shift + Math.min(width, Math.max(0, position - replacement.capture[0]));
        } else if (to.startsWith("$&")) {
          ends[index] = position + shift;
        } else {
          ends[index] = start + shift + side * width;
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
        const width = replacementWidth(spans, spans, prefix, prefix.length, to).retained;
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
    const observation = providerRequestObservation.get(options);
    const observeTiming = observation !== undefined && observation.observeOutputTiming !== false;
    const nextOptions =
      output?.length && observeTiming
        ? providerSnapshotText.withProjection(options ?? {}, (text, partEnds, phase) =>
            projectSnapshotText(text, output, partEnds, phase),
          )
        : options;
    return mapAssistantMessageStream(params.streamFn(model, nextContext, nextOptions), (stream) =>
      wrapStreamTextTransforms(stream, output, observeTiming),
    );
  };
}
