import { findMarkdownCodeRegions } from "../../../markdown-core/src/markdown-code-regions.js";
import {
  DEEPSEEK_DSML_MARKERS,
  DEEPSEEK_DSML_MARKER_PATTERN,
  DEEPSEEK_DSML_TOOL_WRAPPER_KINDS,
} from "./deepseek-dsml-grammar.js";

const DSML_ELEMENT_NAMES = [
  ...DEEPSEEK_DSML_TOOL_WRAPPER_KINDS,
  "tool_use_error",
  "invoke",
  "parameter",
];
const ATTRIBUTE = `\\s+[A-Za-z_][\\w-]*=(?:"[^"]*"|'[^']*'|[^\\s"'<>]+)`;
const DSML_TAG_RE = new RegExp(
  `<(/?)${DEEPSEEK_DSML_MARKER_PATTERN}(${DSML_ELEMENT_NAMES.join("|")})((?:${ATTRIBUTE})*)\\s*>`,
  "g",
);
const PARTIAL_ATTRIBUTES_RE = new RegExp(
  `^(?:${ATTRIBUTE})*(?:\\s+(?:[A-Za-z_][\\w-]*(?:=(?:"[^"]*|'[^']*|[^\\s"'<>]*))?)?)?$`,
);
const PARTIAL_CLOSE_RE = /^\s*$/;
const MAX_PENDING_CODE_DECISION = 2_048;

type DsmlTag = { index: number; length: number; closing: boolean; marker: string; name: string };
type CodeDecision = "code" | "text" | "pending";

function findDsmlTag(text: string, matches: (tag: DsmlTag) => boolean = () => true) {
  DSML_TAG_RE.lastIndex = 0;
  for (let match = DSML_TAG_RE.exec(text); match; match = DSML_TAG_RE.exec(text)) {
    const [tag, slash, marker = "", name = "", attributes] = match;
    if (slash && attributes) {
      continue;
    }
    const found = { index: match.index, length: tag.length, closing: Boolean(slash), marker, name };
    if (matches(found)) {
      return found;
    }
  }
  return null;
}

function isPartialDsmlTag(tail: string, final: boolean): boolean {
  const closing = tail.startsWith("</");
  const rest = tail.slice(closing ? 2 : 1);
  return DEEPSEEK_DSML_MARKERS.some((marker) => {
    if (!rest.startsWith(marker)) {
      return !final && marker.startsWith(rest);
    }
    const afterMarker = rest.slice(marker.length);
    if (!afterMarker) {
      return !final;
    }
    return DSML_ELEMENT_NAMES.some((name) => {
      if (name.startsWith(afterMarker)) {
        return true;
      }
      if (!afterMarker.startsWith(name)) {
        return false;
      }
      const afterName = afterMarker.slice(name.length);
      return (closing ? PARTIAL_CLOSE_RE : PARTIAL_ATTRIBUTES_RE).test(afterName);
    });
  });
}

function findPartialDsmlTagStart(text: string, final: boolean): number | undefined {
  for (let start = text.indexOf("<"); start !== -1; start = text.indexOf("<", start + 1)) {
    if (isPartialDsmlTag(text.slice(start), final)) {
      return start;
    }
  }
  return undefined;
}

function classifyCode(text: string, index: number, decide: boolean): CodeDecision {
  const covers = (source: string) =>
    findMarkdownCodeRegions(source).some((region) => region.start <= index && index < region.end);
  if (covers(text)) {
    return "code";
  }
  if (decide) {
    return "text";
  }
  const runs = new Set(
    text
      .slice(0, index)
      .match(/`+/g)
      ?.map((run) => run.length),
  );
  for (const length of runs) {
    if (covers(text + "`".repeat(length))) {
      return "pending";
    }
  }
  return "text";
}

export function createDeepSeekTextFilter() {
  let buffer = "";
  let source = "";
  let open: DsmlTag | undefined;
  let pending = false;

  let bufferedPartCount = 0;
  let lastBufferedPrefix = 0;
  const consume = (final: boolean, settle = false, bufferedPrefixLength = buffer.length) => {
    const output: string[] = [];
    let held = bufferedPrefixLength;
    bufferedPartCount = 0;
    lastBufferedPrefix = 0;
    pending = false;
    const take = (length: number, visible: boolean) => {
      const text = buffer.slice(0, length);
      buffer = buffer.slice(length);
      source += text;
      if (visible && text) {
        output.push(text);
        if (held > 0) {
          bufferedPartCount++;
          lastBufferedPrefix = Math.min(held, text.length);
        }
      }
      held = Math.max(0, held - length);
    };
    const classify = (index: number) =>
      classifyCode(
        source + buffer,
        source.length + index,
        final || settle || buffer.length - index > MAX_PENDING_CODE_DECISION,
      );

    for (;;) {
      if (!buffer) {
        return output;
      }
      if (open) {
        const { marker, name } = open;
        const close = findDsmlTag(
          buffer,
          (tag) => tag.closing && tag.marker === marker && tag.name === name,
        );
        const partialStart = final ? undefined : findPartialDsmlTagStart(buffer, false);
        if (close && (partialStart === undefined || close.index <= partialStart)) {
          take(close.index + close.length, false);
          open = undefined;
          continue;
        }
        take(partialStart ?? buffer.length, false);
        if (final) {
          open = undefined;
        }
        return output;
      }

      const tag = findDsmlTag(buffer);
      const partialStart = findPartialDsmlTagStart(buffer, final);
      if (tag && (partialStart === undefined || tag.index <= partialStart)) {
        const code = classify(tag.index);
        if (code === "code") {
          take(tag.index + tag.length, true);
          continue;
        }
        take(tag.index, true);
        if (code === "pending") {
          pending = true;
          return output;
        }
        take(tag.length, false);
        open = tag.closing ? undefined : tag;
        continue;
      }

      if (partialStart !== undefined && final && classify(partialStart) === "code") {
        take(buffer.length, true);
        return output;
      }
      take(partialStart ?? buffer.length, true);
      if (final) {
        take(buffer.length, false);
      }
      return output;
    }
  };

  return {
    bufferedPrefixLength(index: number, length: number) {
      return index >= bufferedPartCount
        ? 0
        : index === bufferedPartCount - 1
          ? lastBufferedPrefix
          : length;
    },
    push(chunk: string, bufferedPrefixLength = 0) {
      const held = buffer.length + bufferedPrefixLength;
      buffer += chunk;
      if (pending && !/[`\n]/.test(chunk) && buffer.length <= MAX_PENDING_CODE_DECISION) {
        return [];
      }
      return consume(false, false, held);
    },
    settle() {
      return consume(false, true);
    },
    flush() {
      return consume(true);
    },
  };
}
