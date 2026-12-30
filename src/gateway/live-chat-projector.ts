import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
  stripInternalRuntimeContext,
} from "../agents/internal-runtime-context.js";
import { splitTrailingDirective } from "../auto-reply/reply/streaming-directives.js";
import { inboundMetadataTextFilter } from "../auto-reply/reply/strip-inbound-meta.js";
import { isRelativeAssistantMediaReference, splitMediaOutput } from "../media/parse-output.js";
import { resolveAssistantEventPhase } from "../shared/chat-message-content.js";
import { assistantVisibleTextFilters } from "../shared/text/assistant-visible-text.js";
import {
  applyTextFilters,
  createConditionalTextProjector,
  createTextProjection,
  type TextFilter,
  type TextProjection,
} from "../shared/text/text-projection.js";
import { cleanDeferredFinalText } from "../tts/captioned-final.js";
import { inlineDirectiveDisplayTextFilter } from "../utils/directive-tags.js";
import type { AssistantTextSnapshot } from "./agent-event-assistant-text.js";
import { stripAssistantMediaDirectivesForDisplay } from "./chat-display-projection.helpers.js";

export const MAX_LIVE_CHAT_BUFFER_CHARS = 500_000;

export function capLiveAssistantText(snapshot: AssistantTextSnapshot): string {
  const { text, scope } = snapshot;
  if (text.length <= MAX_LIVE_CHAT_BUFFER_CHARS) {
    return text;
  }
  const capped = sliceUtf16Safe(text, -MAX_LIVE_CHAT_BUFFER_CHARS);
  if (scope) {
    const retired = text.length - capped.length;
    const retiredAfterPrefix = Math.max(0, retired - scope.prefix.length);
    scope.boundaryNewlines =
      retiredAfterPrefix > scope.separatorLength
        ? 0
        : Math.max(0, scope.boundaryNewlines - retiredAfterPrefix);
    scope.separatorLength = Math.max(0, scope.separatorLength - retiredAfterPrefix);
    scope.prefix = sliceUtf16Safe(scope.prefix, retired);
  }
  return capped;
}

function stripLiveSpeech(text: string): string {
  return text.includes("[[") ? cleanDeferredFinalText(text) : text;
}

export function normalizeLiveAssistantBufferedText(
  text: string,
  options?: {
    final?: boolean;
    managedMediaUrls?: readonly string[];
  },
): string {
  return applyTextFilters(text, createLiveAssistantTextFilters(options));
}

function stripPendingLiveAssistantTail(text: string): string {
  const trailing = splitTrailingDirective(text);
  const parsedTail = trailing.tail
    ? splitMediaOutput(trailing.tail, {
        extractAudioDirectives: false,
      })
    : undefined;
  return parsedTail?.mediaUrls?.length &&
    parsedTail.mediaUrls.every((url) => !isRelativeAssistantMediaReference(url))
    ? text
    : trailing.text;
}

const pendingLiveAssistantTailFilter: TextFilter = {
  transform: stripPendingLiveAssistantTail,
  create: () => {
    let previousChar = "";
    let openBrackets = false;
    let possibleMediaLine = true;
    let mediaPrefixLength = 0;
    return createConditionalTextProjector(stripPendingLiveAssistantTail, (input) => {
      for (const char of input.delta ?? input.text) {
        if (previousChar === "[" && char === "[") {
          openBrackets = true;
        } else if (previousChar === "]" && char === "]") {
          openBrackets = false;
        }
        previousChar = char;
        if (char === "\n") {
          possibleMediaLine = true;
          mediaPrefixLength = 0;
        } else if (possibleMediaLine && mediaPrefixLength < 5) {
          if (mediaPrefixLength === 0 && /\s/u.test(char)) {
            continue;
          }
          if (mediaPrefixLength === 0 && "*_`".includes(char)) {
            continue;
          }
          possibleMediaLine = char.toUpperCase() === "MEDIA"[mediaPrefixLength];
          if (possibleMediaLine) {
            mediaPrefixLength += 1;
          }
        }
      }
      return openBrackets || previousChar === "[" || (possibleMediaLine && mediaPrefixLength > 0);
    });
  },
};

function createLiveAssistantTextFilters(options?: {
  managedMediaUrls?: readonly string[];
  final?: boolean;
}): readonly TextFilter[] {
  const streaming = options?.final !== true;
  const managedMediaUrls = [...(options?.managedMediaUrls ?? [])];
  return [
    inlineDirectiveDisplayTextFilter,
    {
      activationTokens: [
        INTERNAL_RUNTIME_CONTEXT_BEGIN,
        INTERNAL_RUNTIME_CONTEXT_END,
        "runtime-generated",
      ],
      transform: stripInternalRuntimeContext,
    },
    { activationTokens: ["tts"], transform: stripLiveSpeech },
    ...assistantVisibleTextFilters("live-chat", streaming),
    inboundMetadataTextFilter(streaming, {
      preserveBoundaryWhitespace: true,
      // The terminal event must not republish a block the stream already withheld.
      withholdUnclosedActiveMemory: true,
    }),
    ...(streaming ? [pendingLiveAssistantTailFilter] : []),
    ...(managedMediaUrls.length
      ? [
          {
            activationTokens: ["MEDIA:"],
            transform: (text: string) =>
              stripAssistantMediaDirectivesForDisplay(text, managedMediaUrls),
          } satisfies TextFilter,
        ]
      : []),
  ];
}

export function createLiveAssistantTextProjection(options?: {
  managedMediaUrls?: readonly string[];
  final?: boolean;
}) {
  const projection = createTextProjection(createLiveAssistantTextFilters(options));
  const present = (result: TextProjection, replace = false) => {
    return {
      text: result.text,
      suppress: !result.text,
      delta: replace ? null : result.delta,
    };
  };
  return {
    get source() {
      return projection.source;
    },
    append: (delta: string, preparedSource?: string) =>
      present(projection.append(delta, preparedSource)),
    replace: (text: string) => present(projection.replace(text), true),
  };
}

export function projectLiveAssistantBufferedText(rawText: string): {
  text: string;
  suppress: boolean;
} {
  return { text: rawText, suppress: !rawText };
}

export function shouldSuppressAssistantEventForLiveChat(data: unknown): boolean {
  return resolveAssistantEventPhase(data) === "commentary";
}
