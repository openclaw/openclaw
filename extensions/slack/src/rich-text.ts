import {
  asOptionalRecord,
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { escapeSlackMrkdwn } from "./monitor/mrkdwn.js";

const RICH_TEXT_CONTAINER_TYPES = new Set<unknown>([
  "rich_text_section",
  "rich_text_preformatted",
  "rich_text_quote",
  "rich_text_list",
]);

export function renderSlackRichText(
  value: unknown,
  mode: "table" | "escaped" | "native-reference",
  separator = "",
): string {
  if (!Array.isArray(value)) {
    return "";
  }
  const table = mode === "table";
  const read = table ? readNonBlankString : normalizeOptionalString;
  const literal = table ? (text: string) => text : escapeSlackMrkdwn;
  const reference = mode === "escaped" ? escapeSlackMrkdwn : (text: string) => text;
  const formatReference = (raw: unknown, prefix: string, suffix: string) => {
    const text = read(raw);
    return text ? reference(`${prefix}${text}${suffix}`) : "";
  };

  return value
    .map((rawElement) => {
      const element = asOptionalRecord(rawElement);
      if (!element) {
        return "";
      }

      if (
        Array.isArray(element.elements) &&
        (table || RICH_TEXT_CONTAINER_TYPES.has(element.type))
      ) {
        return renderSlackRichText(
          element.elements,
          mode,
          element.type === "rich_text_list" ? "\n" : "",
        );
      }

      if (element.type === "text" && typeof element.text === "string") {
        return literal(element.text);
      }
      if (table) {
        const text = readNonBlankString(element.text);
        if (text) {
          return text;
        }
      }

      switch (element.type) {
        case "link":
          return literal(read(element.text) ?? read(element.url) ?? "");
        case "user":
          return formatReference(element.user_id, "<@", ">");
        case "channel":
          return formatReference(element.channel_id, "<#", ">");
        case "usergroup":
          return formatReference(element.usergroup_id, "<!subteam^", ">");
        case "broadcast":
          return formatReference(element.range, "<!", ">");
        case "emoji": {
          const name = read(element.name);
          return name ? `:${name}:` : "";
        }
        case "date": {
          const fallback = read(element.fallback);
          if (fallback) {
            return literal(fallback);
          }
          if (typeof element.timestamp !== "number") {
            return "";
          }
          const date = new Date(element.timestamp * 1000);
          return Number.isNaN(date.getTime()) ? "" : date.toISOString();
        }
        default:
          return "";
      }
    })
    .filter(Boolean)
    .join(separator);
}

const INLINE_STYLES = [
  ["bold", "*"],
  ["italic", "_"],
  ["strike", "~"],
  ["code", "`"],
] as const;

function hasInlineStyle(raw: unknown, style: string): boolean {
  const element = asOptionalRecord(raw);
  return (
    asOptionalRecord(element?.style)?.[style] === true &&
    !(style === "code" && element?.type === "link")
  );
}

function renderSlackInlineElement(raw: unknown): string {
  const element = asOptionalRecord(raw);
  const url = element?.type === "link" && readNonBlankString(element.url);
  if (!url) {
    return renderSlackRichText([raw], "native-reference");
  }
  const label = escapeSlackMrkdwn(readNonBlankString(element.text) ?? "");
  const code = asOptionalRecord(element.style)?.code === true ? "`" : "";
  return `<${escapeSlackMrkdwn(url)}${label ? `|${code}${label}${code}` : ""}>`;
}

function renderSlackInlineMrkdwn(
  elements: readonly unknown[],
  styles: ReadonlyArray<(typeof INLINE_STYLES)[number]> = INLINE_STYLES,
): string {
  let text = "";
  let start = 0;
  while (start < elements.length) {
    let end = start;
    let outer: (typeof INLINE_STYLES)[number] | undefined;
    for (const entry of styles) {
      let runEnd = start;
      while (runEnd < elements.length && hasInlineStyle(elements[runEnd], entry[0])) {
        runEnd += 1;
      }
      if (runEnd > end) {
        end = runEnd;
        outer = entry;
      }
    }
    if (!outer) {
      text += renderSlackInlineElement(elements[start]);
      start += 1;
      continue;
    }
    const run = renderSlackInlineMrkdwn(
      elements.slice(start, end),
      styles.filter((entry) => entry !== outer),
    );
    text += `${outer[1]}${run}${outer[1]}`;
    start = end;
  }
  return text;
}

export function renderSlackRichTextLists(value: unknown): string {
  return (Array.isArray(value) ? value : [])
    .map((raw) => {
      const list = asOptionalRecord(raw);
      if (list?.type !== "rich_text_list" || !Array.isArray(list.elements)) {
        return renderSlackRichText([raw], "native-reference");
      }
      const indent = "  ".repeat(typeof list.indent === "number" ? list.indent : 0);
      const first = typeof list.offset === "number" ? list.offset + 1 : 1;
      return list.elements
        .map((item, index) => {
          const elements = asOptionalRecord(item)?.elements;
          const marker = list.style === "ordered" ? `${first + index}.` : "•";
          const content = Array.isArray(elements) ? renderSlackInlineMrkdwn(elements) : "";
          return `${indent}${marker} ${content}`;
        })
        .join("\n");
    })
    .filter(Boolean)
    .join("\n");
}
