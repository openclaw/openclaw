import {
  advanceProtectionScanState,
  createProtectionScanState,
} from "../../../packages/tool-call-repair/src/protection-fast-path.js";
import { escapeRegExp } from "../regexp.js";
import {
  createCodeOwnershipResolver,
  findCodeRegions,
  findTextCheckpoint,
} from "./code-regions.js";
import {
  collapseDuplicateParagraphs,
  createDuplicateParagraphProjector,
  createProtectedParagraphProbe,
} from "./duplicate-paragraphs.js";
import { stripLeadingEmptyLines } from "./strip-leading-empty-lines.js";
import type {
  TextProjection,
  TextProjectionUpdate,
  TextProjector,
} from "./text-projection-types.js";
import { trimTextPreservingCode } from "./trim-code-text.js";

export { trimTextPreservingCode };
export type { TextProjection, TextProjector } from "./text-projection-types.js";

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
  context: {
    contentStart: number;
    codeRegions: () => ReturnType<typeof findCodeRegions>;
    codeOwnership: () => ReturnType<ReturnType<typeof createCodeOwnershipResolver>> | undefined;
  },
) => TextCheckpoint;
export type TextFilter = {
  transform: (text: string) => string;
  checkpoint?: CheckpointTransform;
  boundaryWhitespaceOnly?: true;
} & ({ activationTokens: readonly string[] } | { create: () => TextProjector });

export function createConditionalTextProjector(
  transform: (text: string) => string,
  shouldTransform: (input: TextProjection) => boolean,
  checkpoint?: CheckpointTransform,
): TextProjector {
  const project = checkpoint ? createCheckpointTransform(checkpoint) : undefined;
  let previous = "";
  let checkpointActive = false;
  let previousRetained: TextProjectionUpdate["retained"];
  let identity = true;
  const projector: TextProjector = (input) => {
    if (input.delta === "") {
      if (previousRetained) {
        return { text: identity ? input.text : previous, delta: "", retained: previousRetained };
      }
      return identity ? input : { text: previous, delta: "" };
    }
    const shouldProject = shouldTransform(input);
    const checkpointResult = shouldProject
      ? project?.(input.text, input.delta, previous, input.retained)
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
    retained?: TextProjectionUpdate["retained"],
  ): TextProjectionUpdate => {
    if (inputDelta === null && retained && initialized) {
      const offset = sourceLength - pending.length;
      pending = pending.slice(0, retained.prefix.length - offset) + retained.tail;
    } else {
      pending +=
        inputDelta !== null && source.length === sourceLength + inputDelta.length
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
    let ownership: ReturnType<typeof resolveOwnership> | undefined;
    const codeOwnership = () =>
      /[`~\t]| {4}/u.test(text) ? (ownership ??= resolveOwnership(text)) : undefined;
    const result = project(text, boundary.offset, {
      contentStart: contextLength,
      codeOwnership,
      codeRegions: () => codeOwnership()?.regions ?? [],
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
  return createConditionalTextProjector(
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
    (value: TextProjectionUpdate) => {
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
        let next = stage.projector(input);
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
    { boundaryWhitespaceOnly: true, canReplaceFrom: () => true },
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
    get matchesTrimmedSource(): boolean {
      return (matchesTrimmedSource ??=
        text.length === Math.max(0, trimEnd - trimStart) &&
        (project.boundaryWhitespaceOnly || source.startsWith(text, trimStart)));
    },
    append(delta: string, preparedSource?: string): TextProjection {
      if (trimEnd === 0) {
        trimStart += delta.length - delta.trimStart().length;
      }
      const contentLength = delta.trimEnd().length;
      if (contentLength > 0) {
        trimEnd = source.length + contentLength;
      }
      source = preparedSource ?? source + delta;
      matchesTrimmedSource = undefined;
      const next = project({ text: source, delta });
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
      const next = project({ text: source, delta: null });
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
    let probe: TextProjector | undefined = createDuplicateParagraphProjector("probe");
    let duplicate = false;
    const probeProtectedParagraphs = createProtectedParagraphProbe();
    let followsList = false;
    let extend: ((delta: string) => boolean) | undefined;
    const checkpoint = createConditionalTextProjector(
      collapseDuplicateParagraphs,
      () => true,
      (text, settleBefore, context) => {
        const candidate = probeProtectedParagraphs(text, context.codeOwnership(), followsList);
        extend = candidate.extend;
        const regions = candidate.ranges;
        duplicate = candidate.duplicate;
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
          if (previousStart <= settleBefore && !/[ \t]/u.test(text.charAt(previousStart))) {
            retainStart = previousStart;
          }
          previousStart = paragraphStart;
          paragraphStart = end;
        }
        if (candidate.split) {
          retainStart =
            candidate.boundaries.findLast((start) => start < retainStart) ?? retainStart;
        }
        return {
          text,
          retainStart,
          retainedOutputStart: retainStart,
          retainedContext: "",
          commit() {
            followsList ||= candidate.boundaries.some((start) => start <= retainStart);
          },
        };
      },
    );
    const project: TextProjector = (input) => {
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
    let protection = createProtectionScanState();
    let scanned = 0;
    let visible = "";
    let deferred = 0;
    let retained: TextProjectionUpdate["retained"];
    const projector: TextProjector = (input) => {
      if (input.delta === null) {
        protection = createProtectionScanState();
        scanned = 0;
      }
      const fence = protection.fenceChar;
      if ((input.delta ?? input.text).includes("\n")) {
        const end = input.text.lastIndexOf("\n") + 1;
        advanceProtectionScanState(protection, input.text.slice(scanned, end));
        scanned = end;
      }
      if (input.delta !== null && !fence && extend?.(input.delta)) {
        deferred += input.delta.length;
        visible = input.text;
        return retained
          ? {
              ...input,
              retained: { prefix: retained.prefix, tail: visible.slice(retained.prefix.length) },
            }
          : input;
      }
      if (
        fence &&
        protection.fenceChar &&
        !protection.structuralUnknown &&
        input.delta !== null &&
        !input.delta.includes(fence) &&
        !input.text.slice(scanned, scanned + 4).includes(fence)
      ) {
        deferred += input.delta.length;
        visible += input.delta;
        return { text: visible, delta: input.delta };
      }
      const result = project(
        deferred && input.delta !== null
          ? { ...input, delta: input.text.slice(-deferred - input.delta.length) }
          : input,
      );
      visible = result.text;
      retained = result.retained;
      if (deferred) {
        deferred = 0;
        return { ...result, delta: null };
      }
      return result;
    };
    projector.canReplaceFrom = (start) =>
      !deferred && !duplicate && checkpoint.canReplaceFrom?.(start) === true;
    return projector;
  },
};
