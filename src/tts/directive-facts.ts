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
import { createCodeRegionResolver, isInsideCode } from "../shared/text/code-regions.js";
import { replaceOutsideCodeRegionParts } from "../utils/directive-tags.js";

const REMOVED_TAG = "\uE000";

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
  const removed = texts.some((text) => text.includes(REMOVED_TAG)) ? "" : REMOVED_TAG;
  const withoutRemoved = (text: string) => (removed ? text.replaceAll(removed, "") : text);
  const replaceStage = (
    regex: RegExp,
    replacement: (captures: unknown[], facts: AssistantDeliveryTtsFacts) => string,
  ) => {
    const cleanedTexts = replaceOutsideCodeRegionParts(
      parts.map((part) => part.cleanedText),
      regex,
      (_match, captures, _offset, _source, partIndex) => {
        const part = expectDefined(parts[partIndex], "TTS directive start part");
        const shown = captures.map((capture) =>
          typeof capture === "string" ? withoutRemoved(capture) : capture,
        );
        return replacement(shown, (part.facts ??= { tagged: true })) || removed;
      },
    );
    cleanedTexts.forEach((cleanedText, index) => {
      expectDefined(parts[index], "TTS directive result part").cleanedText = cleanedText;
    });
  };

  const blockRegex = /\[\[\s*tts\s*:\s*text\s*\]\]([\s\S]*?)\[\[\s*\/\s*tts\s*:\s*text\s*\]\]/gi;
  replaceStage(blockRegex, ([inner], next) => {
    const spoken = String(inner).trim();
    if (next.text == null) {
      next.text = spoken;
    } else {
      next.fallbackText = [next.fallbackText ?? next.text, spoken].filter(Boolean).join("\n");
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

  if (removed) {
    for (const part of parts) {
      part.cleanedText = withoutRemoved(
        part.cleanedText.replace(
          /^([ \t]*)\uE000[ \t\uE000]*/gmu,
          (gap: string, indent: string) => indent || (/[ \t]/u.test(gap) ? " " : ""),
        ),
      );
    }
  }
  return parts;
}

type TtsDirectiveTextStreamCleaner = {
  push: (text: string) => string;
  flush: () => string;
  hasBufferedDirectiveText: () => boolean;
  pendingFenceLine: () => string | undefined;
};

function startsIndentedCode(text: string): boolean {
  return /^(?: {4}|\t)/u.test(text);
}

export function appendTtsBlockSource(
  source: string,
  text: string,
  cleaner: TtsDirectiveTextStreamCleaner | undefined,
  cleanerInput = text,
): string {
  if (source && cleaner?.hasBufferedDirectiveText()) {
    return source + text;
  }
  if (startsIndentedCode(cleanerInput)) {
    return `${source}${!source || source.endsWith("\n") ? "" : "\n\n"}${cleanerInput}`;
  }
  if (!source) {
    return text;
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

const TTS_TAG_PREFIX = /^\[\[\s*(?:\/\s*)?(?:$|t$|tt$|tts\s*(?:$|:|\]))/iu;

export function createTtsDirectiveTextStreamCleaner(
  options: { keepUnclosedText?: boolean } = {},
): TtsDirectiveTextStreamCleaner {
  let pending = "";
  let insideHiddenTextBlock = false;
  let hiddenSource = "";
  let inlineCode = createInlineCodeState();
  let fence: FenceScanState = {};
  let source = "";
  let line = "";
  let gapAfterTag: string | undefined;
  let resolveCodeRegions = createCodeRegionResolver();
  const trackVisibleText = (
    text: string,
    code = buildCodeSpanIndex(text, inlineCode, fence),
  ): string => {
    inlineCode = code.inlineState;
    fence = code.fenceState;
    source += text;
    let output = text;
    if (gapAfterTag !== undefined) {
      const rest = text.replace(/^[ \t]+/u, "");
      const space = gapAfterTag || rest.length === text.length ? "" : " ";
      output = space + rest;
      gapAfterTag = rest ? undefined : gapAfterTag + space;
    }
    line = (line + output).slice((line + output).lastIndexOf("\n") + 1);
    return output;
  };
  const isInsideBlockCode = (segment: string, offset: number): boolean =>
    isInsideCode(
      source.length + offset,
      resolveCodeRegions(source + segment).filter((region) => region.block),
    );

  return {
    push(text: string): string {
      if (
        source &&
        !source.endsWith("\n") &&
        !pending &&
        !insideHiddenTextBlock &&
        startsIndentedCode(text)
      ) {
        source += "\n\n";
        line = "";
        gapAfterTag = undefined;
      }
      const input = pending + text;
      pending = "";
      hiddenSource += insideHiddenTextBlock ? text : "";
      let output = "";
      let index = 0;

      while (index < input.length) {
        const tagStart = input.indexOf("[[", index);
        if (tagStart === -1) {
          let tail = input.endsWith("[") ? input.length - 1 : input.length;
          if (!insideHiddenTextBlock) {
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
        const nextTag = input.indexOf("[[", tagStart + 1);
        if (
          (tagEnd === -1 || (nextTag !== -1 && nextTag < tagEnd)) &&
          !TTS_TAG_PREFIX.test(input.slice(tagStart))
        ) {
          if (!insideHiddenTextBlock) {
            output += trackVisibleText(input.slice(index, tagStart + 1));
          }
          index = tagStart + 1;
          continue;
        }
        if (tagEnd === -1) {
          if (!insideHiddenTextBlock) {
            output += trackVisibleText(input.slice(index, tagStart));
          }
          pending = input.slice(tagStart);
          break;
        }
        const tag = classifyTtsTag(input.slice(tagStart + 2, tagEnd));
        const keepTag = tag === "other";
        if (!insideHiddenTextBlock) {
          const segment = input.slice(index, tagEnd + 2);
          const code = buildCodeSpanIndex(segment, inlineCode, fence);
          const tagOffset = tagStart - index;
          if (
            code.isInside(tagOffset) ||
            (tag !== "other" && isInsideBlockCode(segment, tagOffset))
          ) {
            output += trackVisibleText(segment, code);
            index = tagEnd + 2;
            continue;
          }
          output += trackVisibleText(
            input.slice(index, keepTag ? tagEnd + 2 : tagStart),
            keepTag ? code : undefined,
          );
          if (!keepTag) {
            source += input.slice(tagStart, tagEnd + 2);
            gapAfterTag = line.trim() ? undefined : line;
          }
        }

        if (tag === "hidden-open") {
          insideHiddenTextBlock = true;
          hiddenSource = input.slice(tagEnd + 2);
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
      const unclosedText = options.keepUnclosedText
        ? extractTtsDirectiveFacts(hiddenSource).cleanedText
        : "";
      const tail = insideHiddenTextBlock ? unclosedText : pending;
      pending = "";
      hiddenSource = "";
      insideHiddenTextBlock = false;
      inlineCode = createInlineCodeState();
      fence = {};
      source = "";
      line = "";
      gapAfterTag = undefined;
      resolveCodeRegions = createCodeRegionResolver();
      return tail;
    },
    pendingFenceLine: () => fence.pendingLine?.text,
    hasBufferedDirectiveText(): boolean {
      return pending.length > 0 || insideHiddenTextBlock;
    },
  };
}
