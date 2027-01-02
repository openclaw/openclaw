import {
  createPlainTextToolCallBraceProbe,
  projectPlainTextToolCallBlocks,
} from "../../../packages/tool-call-repair/src/payload.js";
import { escapeRegExp } from "../regexp.js";
import {
  scanMinimaxToolCallXml,
  stripMinimaxToolCallXml,
  stripRelevantMemoriesTags,
  stripAssistantInternalTraceLines,
  stripLegacyBracketToolCallBlocks,
  scanLegacyBracketToolCallBlocks,
  plainToolCallTransform,
  stripInvisibleAssistantText,
  traceLineHeads,
  INTERNAL_TRACE_LINE_RE,
} from "./assistant-text-transforms.js";
import {
  findCodeRegions,
  isInsideSettledBlockCode,
  projectLinesOutsideCode,
} from "./code-regions.js";
import { downgradedToolCallTextFilter } from "./downgraded-tool-call-text.js";
import { orderInternalScaffoldingStages } from "./internal-scaffolding-stages.js";
import { modelSpecialTokensTextFilter } from "./model-special-tokens.js";
import { reasoningTagTextFilter } from "./reasoning-tags.js";
import {
  applyTextFilters,
  createConditionalTextProjector,
  leadingEmptyLinesTextFilter,
  trimTextFilter,
  type TextFilter,
  type TextProjector,
} from "./text-projection.js";
import { toolCallXmlTextFilter } from "./tool-call-xml.js";

export { stripAssistantInternalScaffolding } from "./assistant-internal-scaffolding.js";
export { stripToolCallXmlTags, toolCallXmlTextFilter } from "./tool-call-xml.js";

export type AssistantVisibleTextSanitizerProfile =
  | "delivery"
  | "final-answer-delivery"
  | "history"
  | "internal-scaffolding"
  | "tool-progress";

const invisibleTextFilter: TextFilter = {
  transform: stripInvisibleAssistantText,
  create: () => {
    let visible = false;
    let visibleThrough = 0;
    let trailingHighSurrogate = "";
    const projector = createConditionalTextProjector(
      () => "",
      (input) => {
        if (!visible) {
          const appended = trailingHighSurrogate + (input.delta ?? input.text);
          trailingHighSurrogate = /[\uD800-\uDBFF]$/.test(appended) ? appended.slice(-1) : "";
          visible = Boolean(
            stripInvisibleAssistantText(trailingHighSurrogate ? appended.slice(0, -1) : appended),
          );
          if (visible) {
            visibleThrough = input.text.length;
          }
        }
        return !visible;
      },
    );
    projector.canReplaceFrom = (start) => visible && start >= visibleThrough;
    return projector;
  },
};

const profileFilters = new Map<string, readonly TextFilter[]>();

function createBoundedTagProjector(
  transform: (text: string) => string,
  tagPattern: RegExp,
  requiredMarker?: RegExp,
  checkpoint?: TextFilter["checkpoint"],
): TextProjector {
  let tail = "";
  let markerSeen = !requiredMarker;
  let tagBoundarySeen = false;
  let active = false;
  return createConditionalTextProjector(
    transform,
    (input) => {
      if (active) {
        return true;
      }
      const joined = (tail + (input.delta ?? input.text)).toLowerCase().replace(/\s+/g, " ");
      if (requiredMarker?.test(joined)) {
        markerSeen = true;
      }
      const match = tagPattern.exec(joined);
      if (match && match.index + match[0].length < joined.length) {
        tagBoundarySeen = true;
      }
      tail = joined.slice(-32);
      active = markerSeen && tagBoundarySeen;
      return active;
    },
    checkpoint,
  );
}

const memoriesShape = /<\s*\/?\s*relevant[-_]memories\b/;
const memoriesTextFilter: TextFilter = {
  transform: stripRelevantMemoriesTags,
  create: () => createBoundedTagProjector(stripRelevantMemoriesTags, memoriesShape),
};

export function assistantVisibleTextFilters(
  profile: AssistantVisibleTextSanitizerProfile,
  streaming = false,
  options?: { preserveTrailingWhitespace?: boolean },
): readonly TextFilter[] {
  const key = `${profile}:${streaming}:${Boolean(options?.preserveTrailingWhitespace)}`;
  const cached = profileFilters.get(key);
  if (cached) {
    return cached;
  }
  const preserve = profile === "internal-scaffolding";
  const preserveCodeIndentation = profile === "delivery" || profile === "final-answer-delivery";
  const trim =
    preserve || profile === "history"
      ? "none"
      : options?.preserveTrailingWhitespace
        ? "start"
        : "both";
  const reasoning = reasoningTagTextFilter({
    mode: preserve ? "preserve" : "strict",
    scope: profile === "final-answer-delivery" ? "leading" : "all",
    recoverUnclosed: !streaming,
  });
  if (preserve) {
    const filters = orderInternalScaffoldingStages<TextFilter>({
      reasoning,
      modelTokens: modelSpecialTokensTextFilter,
      memories: memoriesTextFilter,
      xml: toolCallXmlTextFilter({}, streaming),
      trace: assistantTraceTextFilter,
      legacy: legacyBracketToolCallTextFilter,
      plain: plainToolCallTextFilter,
      leading: leadingEmptyLinesTextFilter,
      invisible: invisibleTextFilter,
    });
    profileFilters.set(key, filters);
    return filters;
  }
  const filters: TextFilter[] = [
    minimaxToolCallTextFilter(streaming),
    modelSpecialTokensTextFilter,
    memoriesTextFilter,
    toolCallXmlTextFilter(
      {
        stripFunctionCallsXmlPayloads: profile === "tool-progress",
        stripFunctionResponseAfterPluralToolCalls:
          profile === "delivery" || profile === "final-answer-delivery",
      },
      streaming,
    ),
    ...(profile === "tool-progress" ? [] : [assistantTraceTextFilter]),
    legacyBracketToolCallTextFilter,
    plainToolCallTextFilter,
    downgradedToolCallTextFilter(options),
  ];
  filters.push(reasoning);
  filters.push(trimTextFilter(trim, { preserveCodeIndentation }), invisibleTextFilter);
  profileFilters.set(key, filters);
  return filters;
}

const encodedMinimaxOpen = escapeRegExp("<]minimax[>[<tool_call>");
const encodedMinimaxInvokeOpen = `${escapeRegExp("<]minimax[>[<invoke")}(?=[\\s>])`;
const minimaxShape = new RegExp(
  `<invoke\\b|<\\/?minimax:tool_call|${encodedMinimaxOpen}|${encodedMinimaxInvokeOpen}`,
);
const minimaxRequires = new RegExp(
  `minimax:tool_call|${encodedMinimaxOpen}|${encodedMinimaxInvokeOpen}`,
);
export function minimaxToolCallTextFilter(streaming = false): TextFilter {
  const transform = (text: string) =>
    stripMinimaxToolCallXml(text, { recoverUnclosed: !streaming });
  return {
    transform,
    create: () =>
      createBoundedTagProjector(
        transform,
        minimaxShape,
        minimaxRequires,
        (text, settleBefore, context) => {
          const scan = scanMinimaxToolCallXml(text, {
            recoverUnclosed: !streaming,
            codeRegions: context.codeRegions(),
            settleBefore,
          });
          const retainStart =
            scan.canSettle && settleBefore > context.contentStart ? settleBefore : 0;
          return {
            text: scan.text,
            retainStart,
            retainedOutputStart: retainStart ? scan.retainedOutputStart : 0,
          };
        },
      ),
  };
}

export const legacyBracketToolCallTextFilter: TextFilter = {
  transform: stripLegacyBracketToolCallBlocks,
  activationTokens: ["TOOL_CALL", "TOOL_RESULT"],
  checkpoint(text, boundary, context) {
    const regions = context.codeRegions();
    const scan = scanLegacyBracketToolCallBlocks(text, regions);
    const prefix = scanLegacyBracketToolCallBlocks(text.slice(0, boundary), regions);
    const retainStart = scan.pending || prefix.pending ? 0 : boundary;
    return {
      text: scan.text,
      retainStart,
      retainedOutputStart: retainStart ? prefix.text.length : 0,
    };
  },
};

export const assistantTraceTextFilter: TextFilter = {
  transform: stripAssistantInternalTraceLines,
  create() {
    let active = false;
    const resetLine = () => traceLineHeads.map((parts) => ({ parts, part: 0, offset: 0 }));
    let candidates = resetLine();
    return createConditionalTextProjector(
      stripAssistantInternalTraceLines,
      (input) => {
        if (active) {
          return true;
        }
        const appended = input.delta ?? input.text;
        for (let at = 0; at < appended.length; at++) {
          const char = appended.charAt(at).toLowerCase();
          if (char === "\n") {
            candidates = resetLine();
            continue;
          }
          const whitespace = /\s/.test(char);
          candidates = candidates.filter((candidate) => {
            if (candidate.offset === 0 && whitespace) {
              return true;
            }
            if (candidate.parts[candidate.part]?.charAt(candidate.offset) !== char) {
              return false;
            }
            candidate.offset++;
            if (candidate.offset === candidate.parts[candidate.part]?.length) {
              candidate.part++;
              candidate.offset = 0;
              active ||= candidate.part === candidate.parts.length;
            }
            return true;
          });
          if (active) {
            return true;
          }
          if (candidates.length === 0) {
            const newline = appended.indexOf("\n", at + 1);
            if (newline === -1) {
              break;
            }
            at = newline - 1;
          }
        }
        return false;
      },
      (text, retainStart) =>
        projectLinesOutsideCode(
          text,
          (line) => INTERNAL_TRACE_LINE_RE.test(line.trim()),
          retainStart,
        ),
    );
  },
};

const plainToolCallActivationTokens = ["<parameter=", "<function=", "to="] as const;
function createPlainToolCallTextProjector(preview = false) {
  const checkpoint: NonNullable<TextFilter["checkpoint"]> = (text, settleBefore, context) =>
    projectPlainTextToolCallBlocks(text, {
      resolveProtectedRanges: context.codeRegions,
      settleBefore,
      preview,
      isProtectionSettled: (offset) =>
        offset < settleBefore || isInsideSettledBlockCode(offset, text, context.codeRegions()),
    });
  const activation = new RegExp(plainToolCallActivationTokens.map(escapeRegExp).join("|"), "i");
  const overlap = Math.max(...plainToolCallActivationTokens.map((token) => token.length - 1));
  const braceProbe = createPlainTextToolCallBraceProbe(preview);
  let active = false;
  let tail = "";
  return createConditionalTextProjector(
    plainToolCallTransform,
    (input) => {
      if (!active) {
        const appended = tail + (input.delta ?? input.text);
        active = activation.test(appended) || braceProbe(input.delta ?? input.text);
        tail = !active && overlap ? appended.slice(-overlap) : "";
      }
      return active;
    },
    checkpoint,
  );
}

export const plainToolCallTextFilter: TextFilter = {
  transform: plainToolCallTransform,
  create: createPlainToolCallTextProjector,
};

export const plainToolCallPreviewTextFilter: TextFilter = {
  transform: plainToolCallTransform,
  create: () => createPlainToolCallTextProjector(true),
};

export function hasUnsettledPlainTextToolCall(text: string): boolean {
  if (!text) {
    return false;
  }
  const projected = projectPlainTextToolCallBlocks(text, {
    resolveProtectedRanges: findCodeRegions,
  });
  return projected.unsettled;
}

export function sanitizeAssistantVisibleTextWithProfile(
  text: string,
  profile: AssistantVisibleTextSanitizerProfile = "delivery",
  streaming = false,
): string {
  return applyTextFilters(text, assistantVisibleTextFilters(profile, streaming));
}

export function sanitizeAssistantVisibleText(text: string): string {
  return sanitizeAssistantVisibleTextWithProfile(text, "delivery");
}

export function sanitizeAssistantVisibleTextWithOptions(
  text: string,
  options?: { trim?: "none" | "both" },
): string {
  const profile = options?.trim === "none" ? "history" : "delivery";
  return sanitizeAssistantVisibleTextWithProfile(text, profile);
}
