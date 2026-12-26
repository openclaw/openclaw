import { findMarkdownCodeRegions } from "../../../markdown-core/src/reasoning-tags.js";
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
const MAX_PARTIAL_TAG_LENGTH = 1_024;

type DsmlClose = { prefix: string; pattern: RegExp };

function findDsmlTag(text: string) {
  DSML_TAG_RE.lastIndex = 0;
  for (let match = DSML_TAG_RE.exec(text); match; match = DSML_TAG_RE.exec(text)) {
    const [tag, slash, marker = "", name = "", attributes] = match;
    if (slash && attributes) {
      continue;
    }
    const prefix = `</${marker}${name}`;
    const close: DsmlClose | undefined = slash
      ? undefined
      : { prefix, pattern: new RegExp(`${prefix.replace(/[|\\/]/g, "\\$&")}\\s*>`) };
    return { index: match.index, tag, close };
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
  for (
    let start = text.indexOf("<", Math.max(0, text.length - MAX_PARTIAL_TAG_LENGTH));
    start !== -1;
    start = text.indexOf("<", start + 1)
  ) {
    if (isPartialDsmlTag(text.slice(start), final)) {
      return start;
    }
  }
  return undefined;
}

function isPartialClose(tail: string, close: DsmlClose): boolean {
  return (
    close.prefix.startsWith(tail) ||
    (tail.startsWith(close.prefix) && PARTIAL_CLOSE_RE.test(tail.slice(close.prefix.length)))
  );
}

function classifyCode(text: string, index: number, final: boolean): "code" | "text" | "pending" {
  const covers = (source: string) =>
    findMarkdownCodeRegions(source).some((region) => region.start <= index && index < region.end);
  if (covers(text)) {
    return "code";
  }
  if (final) {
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
  let visible = "";
  let close: DsmlClose | undefined;

  const consume = (final: boolean): string[] => {
    const output: string[] = [];
    const emit = (length: number) => {
      const text = buffer.slice(0, length);
      buffer = buffer.slice(length);
      if (text) {
        output.push(text);
        visible += text;
      }
    };

    while (buffer) {
      if (close) {
        const match = close.pattern.exec(buffer);
        if (match) {
          buffer = buffer.slice(match.index + match[0].length);
          close = undefined;
          continue;
        }
        const tailStart = buffer.lastIndexOf("<");
        const keep =
          !final && tailStart !== -1 && isPartialClose(buffer.slice(tailStart), close)
            ? buffer.slice(tailStart)
            : "";
        buffer = keep;
        if (final) {
          close = undefined;
        }
        return output;
      }

      const tag = findDsmlTag(buffer);
      const partialStart = findPartialDsmlTagStart(buffer, final);
      if (tag && (partialStart === undefined || tag.index <= partialStart)) {
        const code = classifyCode(visible + buffer, visible.length + tag.index, final);
        if (code === "code") {
          emit(tag.index + tag.tag.length);
          continue;
        }
        emit(tag.index);
        if (code === "pending") {
          return output;
        }
        buffer = buffer.slice(tag.tag.length);
        close = tag.close;
        continue;
      }

      emit(partialStart ?? buffer.length);
      if (final) {
        buffer = "";
      }
      return output;
    }
    return output;
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      return consume(false);
    },
    flush() {
      return consume(true);
    },
  };
}
