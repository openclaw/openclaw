import { expectDefined } from "@openclaw/normalization-core";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  buildCodeSpanIndex,
  createInlineCodeState,
} from "../../packages/markdown-core/src/code-spans.js";
import {
  findFenceSpanAt,
  scanFenceSpans,
  type FenceScanState,
} from "../../packages/markdown-core/src/fences.js";
import type { AssistantDeliveryTtsFacts } from "../llm/types.js";
import { replaceOutsideCodeRegionParts } from "../utils/directive-tags.js";

function resolveTtsDirectiveBody(body: string): string | undefined {
  const text = body.trim();
  return text && !text.includes("=") && text.toLowerCase() !== "text" ? text : undefined;
}

export function extractTtsDirectiveFacts(text: string): {
  cleanedText: string;
  facts?: AssistantDeliveryTtsFacts;
} {
  return expectDefined(extractTtsDirectiveParts([text])[0], "single TTS directive part");
}

export function extractTtsDirectiveParts(texts: readonly string[]): Array<{
  cleanedText: string;
  facts?: AssistantDeliveryTtsFacts;
}> {
  const parts: Array<{ cleanedText: string; facts?: AssistantDeliveryTtsFacts }> = texts.map(
    (cleanedText) => ({ cleanedText }),
  );
  if (!/\[\[\s*\/?\s*tts(?:\s*:|\s*\]\])/iu.test(texts.join("\n"))) {
    return parts;
  }
  const replaceStage = (
    regex: RegExp,
    replacement: (captures: unknown[], facts: AssistantDeliveryTtsFacts) => string,
  ) => {
    const cleanedTexts = replaceOutsideCodeRegionParts(
      parts.map((part) => part.cleanedText),
      regex,
      (_match, captures, _offset, _source, partIndex) => {
        const part = expectDefined(parts[partIndex], "TTS directive start part");
        return replacement(captures, (part.facts ??= { tagged: true }));
      },
    );
    cleanedTexts.forEach((cleanedText, index) => {
      expectDefined(parts[index], "TTS directive result part").cleanedText = cleanedText;
    });
  };

  const blockRegex = /\[\[\s*tts\s*:\s*text\s*\]\]([\s\S]*?)\[\[\s*\/\s*tts\s*:\s*text\s*\]\]/gi;
  replaceStage(blockRegex, ([inner], next) => {
    if (next.text == null) {
      next.text = String(inner).trim();
    }
    return "";
  });

  const plainBlockRegex = /\[\[\s*tts\s*\]\]([\s\S]*?)\[\[\s*\/\s*tts\s*\]\]/gi;
  replaceStage(plainBlockRegex, ([inner], next) => {
    const visible = String(inner).trim();
    if (next.text == null) {
      next.text = visible;
    }
    return visible;
  });

  const directiveRegex = /\[\[\s*tts\s*:\s*([^\]]+)\]\]/gi;
  replaceStage(directiveRegex, ([body], next) => {
    const spoken = resolveTtsDirectiveBody(String(body));
    if (spoken) {
      next.text ??= spoken;
      return spoken;
    }
    const tokens = String(body).split(/\s+/).filter(Boolean);
    let provider: string | undefined;
    const values: Record<string, string> = {};
    for (const token of tokens) {
      const eqIndex = token.indexOf("=");
      if (eqIndex === -1) {
        continue;
      }
      const rawKey = token.slice(0, eqIndex).trim();
      const rawValue = token.slice(eqIndex + 1).trim();
      if (!rawKey || !rawValue) {
        continue;
      }
      const key = normalizeLowercaseStringOrEmpty(rawKey);
      if (key === "provider") {
        provider = normalizeLowercaseStringOrEmpty(rawValue) || undefined;
        continue;
      }
      values[key] = rawValue;
    }
    if (provider || Object.keys(values).length > 0) {
      next.directives ??= [];
      next.directives.push({ ...(provider ? { provider } : {}), values });
    }
    return "";
  });

  const bareTagRegex = /\[\[\s*tts\s*\]\]/gi;
  replaceStage(bareTagRegex, () => "");

  const closingTagRegex = /\[\[\s*\/\s*tts(?:\s*:\s*[^\]]*)?\]\]/gi;
  replaceStage(closingTagRegex, () => "");

  return parts;
}

type TtsDirectiveTextStreamCleaner = {
  push: (text: string) => string;
  flush: () => string;
  hasBufferedDirectiveText: () => boolean;
  pendingFenceLine: () => string | undefined;
};

type TtsDirectiveTextStreamCleanerInternal = TtsDirectiveTextStreamCleaner & {
  hasSawDirective: () => boolean;
  hasSawHiddenSpeechText: () => boolean;
};

export function appendTtsBlockSource(
  source: string,
  text: string,
  cleaner: TtsDirectiveTextStreamCleaner | undefined,
  cleanerInput = text,
): string {
  if (!source || cleaner?.hasBufferedDirectiveText()) {
    return source + text;
  }
  const marker = cleanerInput[0];
  if (marker === "~" || marker === "`") {
    const run = cleaner?.pendingFenceLine()?.trimStart();
    if (
      run?.startsWith(marker) &&
      /^(?:~+|`+)$/u.test(run) &&
      cleanerInput.startsWith(marker.repeat(Math.max(1, 3 - run.length)))
    ) {
      const joinedSource =
        run.length === 2 && source.endsWith(marker + "\n" + marker)
          ? source.slice(0, -2) + marker
          : source;
      return joinedSource + text;
    }
  }
  return source + "\n" + text;
}

function classifyTtsTag(body: string): "hidden-open" | "hidden-close" | "tts" | "other" {
  const normalized = body.trim().replace(/\s+/g, "").toLowerCase();
  if (normalized === "tts:text") {
    return "hidden-open";
  }
  if (normalized === "/tts:text") {
    return "hidden-close";
  }
  if (
    normalized === "tts" ||
    normalized.startsWith("tts:") ||
    normalized === "/tts" ||
    normalized.startsWith("/tts:")
  ) {
    return "tts";
  }
  return "other";
}

function createTtsDirectiveTextStreamCleanerInternal(): TtsDirectiveTextStreamCleanerInternal {
  let pending = "";
  let insideHiddenTextBlock = false;
  let sawDirective = false;
  let sawHiddenSpeechText = false;
  let inlineCode = createInlineCodeState();
  let fence: FenceScanState = {};
  const trackVisibleText = (
    text: string,
    code = buildCodeSpanIndex(text, inlineCode, fence),
  ): string => {
    inlineCode = code.inlineState;
    fence = code.fenceState;
    return text;
  };
  const recordHiddenText = (text: string) => {
    if (text.trim().length > 0) {
      sawHiddenSpeechText = true;
    }
  };

  return {
    push(text: string): string {
      const input = pending + text;
      pending = "";
      let output = "";
      let index = 0;

      while (index < input.length) {
        const tagStart = input.indexOf("[[", index);
        if (tagStart === -1) {
          let tail = input.endsWith("[") ? input.length - 1 : input.length;
          if (insideHiddenTextBlock) {
            recordHiddenText(input.slice(index, tail));
          } else {
            const ticks = /`+$/.exec(input.slice(index, tail));
            if (ticks) {
              const start = tail - ticks[0].length;
              const before = buildCodeSpanIndex(input.slice(index, start), inlineCode, fence);
              const fenced = scanFenceSpans(input.slice(index, tail), fence).spans;
              if (!before.inlineState.open && !findFenceSpanAt(fenced, tail - index - 1)) {
                tail = start;
              }
            }
            output += trackVisibleText(input.slice(index, tail));
          }
          pending = input.slice(tail);
          break;
        }

        const tagEnd = input.indexOf("]]", tagStart + 2);
        if (tagEnd === -1) {
          let pendingStart = tagStart;
          while (input[pendingStart + 2] === "[") {
            pendingStart += 1;
          }
          if (insideHiddenTextBlock) {
            recordHiddenText(input.slice(index, pendingStart));
          } else {
            output += trackVisibleText(input.slice(index, pendingStart));
          }
          pending = input.slice(pendingStart);
          break;
        }
        const tag = classifyTtsTag(input.slice(tagStart + 2, tagEnd));
        if (tag === "other") {
          const nestedStart = input.indexOf("[[", tagStart + 1);
          if (nestedStart !== -1 && nestedStart < tagEnd) {
            if (insideHiddenTextBlock) {
              recordHiddenText(input.slice(index, nestedStart));
            } else {
              const prefixSegment = input.slice(index, nestedStart);
              const prefixCode = buildCodeSpanIndex(prefixSegment, inlineCode, fence);
              output += trackVisibleText(prefixSegment, prefixCode);
            }
            index = nestedStart;
            continue;
          }
        }
        const keepTag = tag === "other";
        if (insideHiddenTextBlock) {
          recordHiddenText(input.slice(index, tagStart));
          if (tag !== "hidden-close") {
            recordHiddenText(input.slice(tagStart, tagEnd + 2));
          }
        } else {
          const segment = input.slice(index, tagEnd + 2);
          const code = buildCodeSpanIndex(segment, inlineCode, fence);
          if (code.isInside(tagStart - index)) {
            output += trackVisibleText(input.slice(index, tagStart + 2));
            index = tagStart + 2;
            continue;
          }
          if (!keepTag) {
            sawDirective = true;
          }
          output += trackVisibleText(
            input.slice(index, keepTag ? tagEnd + 2 : tagStart),
            keepTag ? code : undefined,
          );
        }

        if (tag === "hidden-open") {
          insideHiddenTextBlock = true;
        } else if (tag === "hidden-close") {
          insideHiddenTextBlock = false;
        } else if (tag === "tts" && !insideHiddenTextBlock) {
          const body = /^\s*tts\s*:([\s\S]*)$/i.exec(input.slice(tagStart + 2, tagEnd))?.[1];
          if (body !== undefined) {
            output += trackVisibleText(resolveTtsDirectiveBody(body) ?? "");
          }
        }

        index = tagEnd + 2;
      }

      return output;
    },
    flush(): string {
      if (insideHiddenTextBlock) {
        recordHiddenText(pending);
      }
      const tail = insideHiddenTextBlock ? "" : pending;
      pending = "";
      insideHiddenTextBlock = false;
      inlineCode = createInlineCodeState();
      fence = {};
      return tail;
    },
    pendingFenceLine: () => fence.pendingLine?.text,
    hasBufferedDirectiveText(): boolean {
      return pending.length > 0 || insideHiddenTextBlock;
    },
    hasSawDirective: () => sawDirective,
    hasSawHiddenSpeechText: () => sawHiddenSpeechText,
  };
}

export function createTtsDirectiveTextStreamCleaner(): TtsDirectiveTextStreamCleaner {
  const cleaner = createTtsDirectiveTextStreamCleanerInternal();
  return {
    push: cleaner.push,
    flush: cleaner.flush,
    hasBufferedDirectiveText: cleaner.hasBufferedDirectiveText,
    pendingFenceLine: cleaner.pendingFenceLine,
  };
}

export function stripTtsDirectiveText(text: string): {
  cleanedText: string;
  hasDirective: boolean;
  hasHiddenSpeechText: boolean;
} {
  if (!text.includes("[[")) {
    return { cleanedText: text, hasDirective: false, hasHiddenSpeechText: false };
  }
  const cleaner = createTtsDirectiveTextStreamCleanerInternal();
  const cleanedText = `${cleaner.push(text)}${cleaner.flush()}`;
  return {
    cleanedText,
    hasDirective: cleaner.hasSawDirective(),
    hasHiddenSpeechText: cleaner.hasSawHiddenSpeechText(),
  };
}
