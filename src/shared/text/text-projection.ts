import { escapeRegExp } from "../regexp.js";
import {
  createCodeOwnershipResolver,
  findCodeRegions,
  findTextCheckpoint,
} from "./code-regions.js";
import {
  collapseDuplicateParagraphs,
  createDuplicateParagraphProjector,
} from "./duplicate-paragraphs.js";
import { stripLeadingEmptyLines } from "./strip-leading-empty-lines.js";
import type {
  TextProjection,
  TextProjectionAppendOptions,
  TextProjectionEvictionPrefix,
  TextProjectionUpdate,
  TextProjector,
} from "./text-projection-types.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

export { trimTextPreservingCode };
export type {
  TextProjection,
  TextProjectionAppendOptions,
  TextProjectionEvictionPrefix,
  TextProjector,
} from "./text-projection-types.js";

type TextCheckpoint = {
  text: string;
  retainStart: number;
  retainedOutputStart: number;
  retainedContext?: string;
  resetSettled?: boolean;
  commit?: () => void;
};
type CheckpointTransform = (
  text: string,
  settleBefore: number,
  context: { contentStart: number; codeRegions: () => ReturnType<typeof findCodeRegions> },
) => TextCheckpoint;
export type TextFilter = {
  transform: (text: string) => string;
  checkpoint?: CheckpointTransform;
  boundaryWhitespaceOnly?: true;
  evictionPrefix?: (text: string) => TextProjectionEvictionPrefix | string | undefined;
} & ({ activationTokens: readonly string[] } | { create: () => TextProjector });

export function createConditionalTextProjector(
  transform: (text: string) => string,
  shouldTransform: (input: TextProjection) => boolean,
  checkpoint?: CheckpointTransform,
  getEvictionAnchor?: (input: TextProjection) => TextProjectionEvictionPrefix | string | undefined,
): TextProjector {
  const project = checkpoint ? createCheckpointTransform(checkpoint) : undefined;
  let previous = "";
  let checkpointActive = false;
  let previousRetained: TextProjectionUpdate["retained"];
  let latestInput: TextProjection = { text: "", delta: "" };
  let identity = true;
  const projector: TextProjector = (input, sourceIsAppend = false) => {
    latestInput = input;
    if (input.delta === "") {
      if (previousRetained) {
        return { text: identity ? input.text : previous, delta: "", retained: previousRetained };
      }
      return identity ? input : { text: previous, delta: "" };
    }
    const shouldProject = shouldTransform(input);
    const checkpointResult = shouldProject
      ? project?.(input.text, input.delta, previous, input.retained, sourceIsAppend)
      : undefined;
    const text = checkpointResult?.text ?? (shouldProject ? transform(input.text) : input.text);
    const nextIdentity = text === input.text;
    const delta =
      input.delta === null
        ? null
        : checkpointResult
          ? checkpointResult.delta
          : identity && nextIdentity
            ? input.delta
            : text.startsWith(previous)
              ? text.slice(previous.length)
              : null;
    checkpointActive ||= Boolean(checkpointResult);
    previous = text;
    identity = nextIdentity;
    const result =
      checkpointResult ?? (nextIdentity && delta === input.delta ? input : { text, delta });
    previousRetained = result.retained;
    return result;
  };
  projector.canReplaceFrom = (start) => checkpointActive && project?.canReplaceFrom(start) === true;
  projector.getEvictionPrefix = () => getEvictionAnchor?.(latestInput);
  return projector;
}

function createCheckpointTransform(project: CheckpointTransform) {
  let sourceLength = 0;
  let pending = "";
  let settled = "";
  let settledContent = "";
  let settledWhitespace = "";
  let initialized = false;
  let settledMatchesSource = true;
  let previousTail = "";
  let context = "";
  let references = "";
  const definitions = new Set<string>();
  let previousVisible: string | undefined;
  let previousReset = false;
  const resolveOwnership = createCodeOwnershipResolver();
  const projector = (
    source: string,
    inputDelta: string | null,
    previousOutput: string,
    retained: TextProjectionUpdate["retained"] | undefined,
    sourceIsAppend: boolean,
  ): TextProjectionUpdate => {
    if (inputDelta === null && retained && initialized) {
      const offset = sourceLength - pending.length;
      pending = pending.slice(0, retained.prefix.length - offset) + retained.tail;
    } else {
      pending +=
        inputDelta !== null && sourceIsAppend && source.length === sourceLength + inputDelta.length
          ? inputDelta
          : source.slice(sourceLength);
    }
    initialized = true;
    sourceLength = source.length;
    const contextLength = references.length + context.length;
    const text = references + context + pending;
    let boundary = findTextCheckpoint(text, references.length, resolveOwnership);
    if (retained) {
      const cap = Math.max(
        contextLength,
        retained.prefix.length - (sourceLength - pending.length) + contextLength,
      );
      if (boundary.offset > cap) {
        boundary = findTextCheckpoint(text.slice(0, cap), references.length, resolveOwnership);
      }
    }
    let regions: ReturnType<typeof findCodeRegions> | undefined;
    const result = project(text, boundary.offset, {
      contentStart: contextLength,
      codeRegions: () =>
        (regions ??= /[`~\t]| {4}/u.test(text) ? resolveOwnership(text).regions : []),
    });
    if (result.retainedContext !== undefined) {
      boundary = { ...boundary, offset: result.retainStart, context: result.retainedContext };
    }
    const window = result.text.slice(contextLength);
    const reset = Boolean(result.resetSettled);
    const visible =
      !reset && settledMatchesSource && result.text === text
        ? source
        : (reset ? "" : settled) + window;
    const delta =
      inputDelta === null
        ? null
        : reset === previousReset && previousOutput === previousVisible
          ? window.length >= previousTail.length && window.startsWith(previousTail)
            ? window.slice(previousTail.length)
            : null
          : reset === previousReset && visible === source
            ? inputDelta
            : visible.startsWith(previousOutput)
              ? visible.slice(previousOutput.length)
              : null;
    const resetTransition = reset || previousReset;
    let outputRetained = resetTransition
      ? { prefix: "", tail: visible }
      : { prefix: settledContent, tail: settledWhitespace + window };
    previousVisible = visible;
    previousReset = reset;
    let retain = 0;
    if (boundary.offset > contextLength && result.retainStart === boundary.offset) {
      if (result.resetSettled) {
        settled = "";
        settledContent = "";
        settledWhitespace = "";
        settledMatchesSource = false;
      }
      result.commit?.();
      const added = result.text.slice(contextLength, result.retainedOutputStart);
      settledMatchesSource &&= added === pending.slice(0, boundary.offset - contextLength);
      const content = added.trimEnd();
      if (content) {
        settledContent = settled + content;
        settledWhitespace = added.slice(content.length);
      } else {
        settledWhitespace += added;
      }
      settled += added;
      retain = Math.max(0, result.retainedOutputStart - contextLength);
      for (const definition of boundary.definitions ?? []) {
        if (definition.end <= boundary.offset && !definitions.has(definition.identifier)) {
          definitions.add(definition.identifier);
          references += `[${definition.identifier}]: /\n\n`;
        }
      }
      pending = text.slice(boundary.offset);
      context = boundary.context;
    }
    if (delta !== null && !resetTransition) {
      outputRetained = { prefix: settledContent, tail: settledWhitespace + window.slice(retain) };
    }
    previousTail = window.slice(retain);
    return { text: visible, delta, retained: outputRetained };
  };
  return Object.assign(projector, {
    canReplaceFrom: (start: number) => initialized && start >= sourceLength - pending.length,
  });
}

function createActivatedProjector(
  filter: Extract<TextFilter, { activationTokens: readonly string[] }>,
): TextProjector {
  const activation = new RegExp(filter.activationTokens.map(escapeRegExp).join("|"), "i");
  const overlap = Math.max(0, ...filter.activationTokens.map((token) => token.length - 1));
  let tail = "";
  let active = false;
  let latestText = "";
  const conditional = createConditionalTextProjector(
    filter.transform,
    (input) => {
      if (!active) {
        const appended = tail + (input.delta ?? input.text);
        active = activation.test(appended);
        tail = !active && overlap ? appended.slice(-overlap) : "";
      }
      return active;
    },
    filter.checkpoint,
  );
  const projector: TextProjector = (input, sourceIsAppend = false) => {
    latestText = input.text;
    return conditional(input, sourceIsAppend);
  };
  projector.canReplaceFrom = (start) => conditional.canReplaceFrom?.(start) === true;
  projector.getEvictionPrefix = () =>
    conditional.getEvictionPrefix?.() ?? filter.evictionPrefix?.(latestText);
  return projector;
}

export function applyTextFilters(input: string, filters: readonly TextFilter[]): string {
  let text = input;
  for (const filter of filters) {
    text = filter.transform(text);
  }
  return text;
}

export function createTextProjector(filters: readonly TextFilter[]) {
  const stages = filters.map(
    (filter): { filter: TextFilter; projector?: TextProjector; identity?: boolean } => ({
      filter,
    }),
  );
  const project = Object.assign(
    (value: TextProjectionUpdate, sourceIsAppend = false) => {
      project.boundaryWhitespaceOnly = true;
      let input = value;
      for (const stage of stages) {
        if (
          !stage.projector ||
          (input.delta === null &&
            (!input.retained || !stage.projector.canReplaceFrom?.(input.retained.prefix.length)))
        ) {
          stage.projector =
            "create" in stage.filter
              ? stage.filter.create()
              : createActivatedProjector(stage.filter);
        }
        let next = stage.projector(input, sourceIsAppend);
        if (!stage.filter.boundaryWhitespaceOnly) {
          const identity = next === input || next.text === input.text;
          if (!identity) {
            project.boundaryWhitespaceOnly = false;
            if (input.retained && !next.retained) {
              next = { ...next, retained: { prefix: "", tail: next.text } };
            }
          } else if (input.retained && (!next.retained || next.retained === input.retained)) {
            const retained =
              stage.identity === false ? { prefix: "", tail: next.text } : input.retained;
            const delta =
              stage.identity === true && input.delta !== null ? input.delta : next.delta;
            if (next.retained !== retained || next.delta !== delta) {
              next = { ...next, delta, retained };
            }
          }
          stage.identity = identity;
        }
        input = next;
      }
      return input;
    },
    {
      boundaryWhitespaceOnly: true,
      canReplaceFrom: () => true,
      getEvictionPrefix: () => {
        const anchors = stages
          .map((stage, index) => {
            const value = stage.projector?.getEvictionPrefix?.();
            if (!value) {
              return undefined;
            }
            const anchor = typeof value === "string" ? { prefix: value } : value;
            if (!anchor.prefix) {
              return undefined;
            }
            return {
              prefix: anchor.prefix,
              order: anchor.order ?? Number.MAX_SAFE_INTEGER,
              index,
            };
          })
          .filter((anchor) => anchor !== undefined);
        if (anchors.length === 0) {
          return undefined;
        }
        // Later stages synthesize complete blocks that can already include a code fence
        // opener the inline directive stage rebuilt on its own. Replaying both would
        // duplicate the fence and either strand a fence or hide the reconstructed header.
        const fenceLine = /(?:^|\r?\n)[ \t]{0,3}(?:`{3,}|~{3,})/u;
        const fenceOnly = /^(?: {0,3}(?:`{3,}|~{3,})\r?\n?[`~]*| {4})$/u;
        const hasFenceAnchor = anchors.some(
          (anchor) => !fenceOnly.test(anchor.prefix) && fenceLine.test(anchor.prefix),
        );
        const remaining = anchors.filter(
          (anchor) => !(hasFenceAnchor && fenceOnly.test(anchor.prefix)),
        );
        if (remaining.length === 0) {
          return undefined;
        }
        remaining.sort((left, right) => left.order - right.order || left.index - right.index);
        // Anchors that land on the same offset describe the same source syntax. A later
        // stage can refine an earlier prefix (for example adding the managed media URL),
        // so keep the longer prefix and drop an unrelated later interpretation.
        const coalesced: typeof remaining = [];
        for (const anchor of remaining) {
          const current = coalesced.at(-1);
          if (current && current.order === anchor.order) {
            if (anchor.prefix.startsWith(current.prefix)) {
              coalesced[coalesced.length - 1] = anchor;
            }
            continue;
          }
          coalesced.push(anchor);
        }
        let prefix = "";
        for (const anchor of coalesced) {
          if (!prefix.endsWith(anchor.prefix)) {
            prefix += anchor.prefix;
          }
        }
        if (!prefix) {
          return undefined;
        }
        const order = coalesced[0]?.order;
        return {
          prefix,
          ...(order !== undefined && order !== Number.MAX_SAFE_INTEGER ? { order } : {}),
        };
      },
    },
  );
  return project;
}

export function createTextProjection(filters: readonly TextFilter[]) {
  const project = createTextProjector(filters);
  let source = "";
  let text = "";
  let trimStart = 0;
  let trimEnd = 0;
  let settledLength = 0;
  let matchesTrimmedSource: boolean | undefined;
  return {
    get source() {
      return source;
    },
    get text() {
      return text;
    },
    get settledLength() {
      return settledLength;
    },
    getEvictionPrefix: () => project.getEvictionPrefix?.(),
    get matchesTrimmedSource(): boolean {
      return (matchesTrimmedSource ??=
        text.length === Math.max(0, trimEnd - trimStart) &&
        (project.boundaryWhitespaceOnly || source.startsWith(text, trimStart)));
    },
    append(
      delta: string,
      preparedSource?: string,
      options?: TextProjectionAppendOptions,
    ): TextProjection {
      const sourceIsAppend =
        options?.sourceIsAppend ??
        (preparedSource === undefined ||
          (preparedSource.length === source.length + delta.length &&
            preparedSource.startsWith(source)));
      if (trimEnd === 0) {
        trimStart += delta.length - delta.trimStart().length;
      }
      const contentLength = delta.trimEnd().length;
      if (contentLength > 0) {
        trimEnd = source.length + contentLength;
      }
      source = preparedSource ?? source + delta;
      matchesTrimmedSource = undefined;
      const next = project({ text: source, delta: sourceIsAppend ? delta : null }, sourceIsAppend);
      settledLength = next.retained?.prefix.length ?? next.text.length;
      if (next.delta === null && next.text.startsWith(text)) {
        next.delta = next.text.slice(text.length);
      }
      text = next.text;
      return next.retained ? { text: next.text, delta: next.delta } : next;
    },
    replace(value: string): TextProjection {
      source = value;
      trimStart = value.length - value.trimStart().length;
      trimEnd = value.trimEnd().length;
      matchesTrimmedSource = undefined;
      const next = project({ text: source, delta: null }, false);
      settledLength = next.retained?.prefix.length ?? next.text.length;
      next.delta = null;
      text = next.text;
      return next.retained ? { text: next.text, delta: next.delta } : next;
    },
  };
}

export function trimTextFilter(
  mode: "none" | "start" | "both",
  options?: { preserveCodeIndentation?: boolean },
): TextFilter {
  return {
    boundaryWhitespaceOnly: true,
    transform: (text) =>
      mode === "none"
        ? text
        : options?.preserveCodeIndentation
          ? trimTextPreservingCode(text, mode)
          : mode === "both"
            ? text.trim()
            : text.trimStart(),
    create: () => {
      let text = "";
      let leading = true;
      let removedLeadingLength = 0;
      let retainedInput: TextProjectionUpdate["retained"];
      let retainedPrefix = "";
      let pending = "";
      const mapRetained = (input: TextProjectionUpdate) => {
        const retained = input.retained;
        if (!retained || leading || retained.prefix.length <= removedLeadingLength) {
          retainedInput = undefined;
          return retained ? { prefix: "", tail: text } : undefined;
        }
        if (retainedInput && retained.prefix.length >= retainedInput.prefix.length) {
          const growth = retained.prefix.length - retainedInput.prefix.length;
          retainedPrefix += (retainedInput.tail + (input.delta ?? "")).slice(0, growth);
        } else {
          retainedPrefix = retained.prefix.slice(removedLeadingLength);
        }
        retainedInput = retained;
        return {
          prefix: retainedPrefix,
          tail: mode === "both" ? retained.tail.trimEnd() : retained.tail,
        };
      };
      const projector: TextProjector = (input) => {
        if (mode === "none") {
          return input;
        }
        if (
          input.delta === null &&
          input.retained &&
          !leading &&
          input.retained.prefix.length > removedLeadingLength
        ) {
          const retained = mapRetained(input);
          if (retained) {
            pending = mode === "both" ? input.retained.tail.slice(retained.tail.length) : "";
            text = retained.prefix + retained.tail;
            return { text, delta: null, retained };
          }
        }
        const appended = input.delta ?? input.text;
        let delta = leading ? appended.trimStart() : appended;
        if (leading && options?.preserveCodeIndentation && delta) {
          delta = trimTextPreservingCode(input.text, "start");
          removedLeadingLength = input.text.length - delta.length;
        } else if (leading) {
          removedLeadingLength += appended.length - delta.length;
        }
        leading &&= !delta;
        if (mode === "both") {
          const content = delta.trimEnd();
          if (content) {
            const trailing = delta.slice(content.length);
            delta = pending + content;
            pending = trailing;
          } else {
            pending += delta;
            delta = "";
          }
        }
        text = removedLeadingLength === 0 && !pending ? input.text : text + delta;
        const retained = mapRetained(input);
        return {
          text,
          delta: input.delta === null ? null : delta,
          ...(retained ? { retained } : {}),
        };
      };
      projector.canReplaceFrom = (start) =>
        mode === "none" ||
        (!leading &&
          retainedInput !== undefined &&
          start >= retainedInput.prefix.length &&
          start > removedLeadingLength);
      return projector;
    },
  };
}

export const leadingEmptyLinesTextFilter: TextFilter = {
  transform: stripLeadingEmptyLines,
  create: () => {
    let started = false;
    let identity = false;
    let text = "";
    return (input) => {
      let delta = input.delta ?? input.text;
      if (!started) {
        started = /\S/.test(delta);
        text = started ? stripLeadingEmptyLines(input.text) : "";
        identity = text === input.text;
        delta = text;
      } else {
        text = identity ? input.text : text + delta;
      }
      return { text, delta: input.delta === null ? null : delta };
    };
  },
};

export const duplicateParagraphTextFilter: TextFilter = {
  transform: collapseDuplicateParagraphs,
  create() {
    let fallback: TextProjector | undefined;
    let probe: TextProjector | undefined = createDuplicateParagraphProjector(false);
    let duplicate = false;
    const checkpoint = createConditionalTextProjector(
      collapseDuplicateParagraphs,
      () => true,
      (text, settleBefore, context) => {
        const regions = context.codeRegions();
        duplicate = collapseDuplicateParagraphs(text, regions) !== text;
        let previousStart = context.contentStart;
        let paragraphStart = context.contentStart;
        let retainStart = context.contentStart;
        let regionIndex = 0;
        for (const separator of text.slice(context.contentStart).matchAll(/\n{2,}/g)) {
          const start = context.contentStart + separator.index;
          const end = start + separator[0].length;
          let region = regions[regionIndex];
          while (region && region.end <= start) {
            region = regions[++regionIndex];
          }
          if (region && region.start < end) {
            continue;
          }
          if (previousStart <= settleBefore) {
            retainStart = previousStart;
          }
          previousStart = paragraphStart;
          paragraphStart = end;
        }
        return {
          text,
          retainStart,
          retainedOutputStart: retainStart,
          retainedContext: "",
        };
      },
    );
    const projector: TextProjector = (input) => {
      if (fallback) {
        return fallback(input);
      }
      if (probe) {
        if (probe(input).text === input.text) {
          return input;
        }
        probe = undefined;
      }
      const output = checkpoint(input);
      if (duplicate) {
        fallback = createDuplicateParagraphProjector();
        return fallback({ text: input.text, delta: null });
      }
      return output;
    };
    projector.canReplaceFrom = (start) => !duplicate && checkpoint.canReplaceFrom?.(start) === true;
    return projector;
  },
};
