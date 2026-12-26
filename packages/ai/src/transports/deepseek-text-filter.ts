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
const CODE_DELIMITER_RE = /`+|~{3,}/g;

type CodeRegion = { kind: "inline"; ticks: number } | { kind: "fence"; delimiter: string };

function findDsmlTag(text: string) {
  DSML_TAG_RE.lastIndex = 0;
  for (let match = DSML_TAG_RE.exec(text); match; match = DSML_TAG_RE.exec(text)) {
    const [tag, slash, marker = "", name = "", attributes] = match;
    if (!slash || !attributes) {
      return { index: match.index, tag, close: slash ? undefined : `</${marker}${name}>` };
    }
  }
  return null;
}

function isPartialDsmlTag(tail: string, final: boolean): boolean {
  if (tail.length > MAX_PARTIAL_TAG_LENGTH) {
    return false;
  }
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

function isAtLineStart(text: string, index: number, bufferAtLineStart: boolean): boolean {
  const lineStart = text.lastIndexOf("\n", index - 1) + 1;
  const indent = text.slice(lineStart, index);
  return /^ {0,3}$/.test(indent) && (lineStart > 0 || bufferAtLineStart);
}

export function createDeepSeekTextFilter() {
  let buffer = "";
  let closeToken: string | undefined;
  let code: CodeRegion | undefined;
  let atLineStart = true;

  const consume = (final: boolean): string[] => {
    const output: string[] = [];
    const emit = (length: number) => {
      const text = buffer.slice(0, length);
      buffer = buffer.slice(length);
      if (text) {
        output.push(text);
        atLineStart = text.endsWith("\n");
      }
    };

    while (buffer) {
      if (closeToken) {
        const closeIndex = buffer.indexOf(closeToken);
        if (closeIndex !== -1) {
          buffer = buffer.slice(closeIndex + closeToken.length);
          closeToken = undefined;
          continue;
        }
        const keep = final ? 0 : Math.min(buffer.length, closeToken.length - 1);
        buffer = buffer.slice(buffer.length - keep);
        if (final) {
          closeToken = undefined;
        }
        return output;
      }

      if (code?.kind === "fence") {
        const char = code.delimiter[0] ?? "`";
        const closer = new RegExp(`(?:^|\\n) {0,3}(\\${char}{${code.delimiter.length},})`, "g");
        let closed = false;
        for (let match = closer.exec(buffer); match; match = closer.exec(buffer)) {
          if (match.index === 0 && !match[0].startsWith("\n") && !atLineStart) {
            continue;
          }
          const end = match.index + match[0].length;
          if (end === buffer.length && !final) {
            break;
          }
          emit(end);
          code = undefined;
          closed = true;
          break;
        }
        if (closed) {
          continue;
        }
        const lastLine = buffer.lastIndexOf("\n") + 1;
        const canClose =
          !final &&
          (lastLine > 0 || atLineStart) &&
          new RegExp(`^ {0,3}\\${char}*$`).test(buffer.slice(lastLine));
        emit(canClose ? lastLine : buffer.length);
        return output;
      }

      if (code?.kind === "inline") {
        const ticks = code.ticks;
        const delimiter = /`+|\n/g;
        let match = delimiter.exec(buffer);
        while (match && match[0] !== "\n" && match[0].length !== ticks) {
          if (match.index + match[0].length === buffer.length && !final) {
            break;
          }
          match = delimiter.exec(buffer);
        }
        if (!match) {
          emit(buffer.length);
          return output;
        }
        if (match.index + match[0].length === buffer.length && match[0] !== "\n" && !final) {
          emit(match.index);
          return output;
        }
        emit(match.index + match[0].length);
        code = undefined;
        continue;
      }

      const tag = findDsmlTag(buffer);
      const limit = tag?.index ?? buffer.length;
      CODE_DELIMITER_RE.lastIndex = 0;
      let opener: { index: number; end: number; region: CodeRegion } | { hold: number } | undefined;
      for (
        let match = CODE_DELIMITER_RE.exec(buffer);
        match && match.index < limit;
        match = CODE_DELIMITER_RE.exec(buffer)
      ) {
        const end = match.index + match[0].length;
        if (end === buffer.length && !final) {
          opener = { hold: match.index };
          break;
        }
        const run = match[0];
        const fence = run.length >= 3 && isAtLineStart(buffer, match.index, atLineStart);
        if (fence) {
          opener = { index: match.index, end, region: { kind: "fence", delimiter: run } };
          break;
        }
        if (run.startsWith("`")) {
          opener = { index: match.index, end, region: { kind: "inline", ticks: run.length } };
          break;
        }
      }
      if (opener && "hold" in opener) {
        emit(opener.hold);
        return output;
      }
      if (opener) {
        emit(opener.end);
        code = opener.region;
        continue;
      }

      if (tag) {
        emit(tag.index);
        buffer = buffer.slice(tag.tag.length);
        closeToken = tag.close;
        continue;
      }

      const tailStart = buffer.lastIndexOf("<");
      const partial = tailStart !== -1 && isPartialDsmlTag(buffer.slice(tailStart), final);
      emit(partial ? tailStart : buffer.length);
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
