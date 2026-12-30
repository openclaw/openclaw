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

function renderSlackNumberedList(
  list: Record<string, unknown>,
  items: readonly unknown[],
  mode: "escaped" | "native-reference",
): string {
  const first = typeof list.offset === "number" ? list.offset + 1 : 1;
  return items
    .map((item, index) => {
      const text = renderSlackRichText([item], mode);
      return text ? `${first + index}. ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");
}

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
        if (!table && element.type === "rich_text_list" && element.style === "ordered") {
          return renderSlackNumberedList(element, element.elements, mode);
        }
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
