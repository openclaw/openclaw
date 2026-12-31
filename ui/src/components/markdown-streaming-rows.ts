import type { MarkdownContent } from "../lib/markdown-content.ts";
import { MARKDOWN_PARSE_LIMIT } from "./markdown-render-options.ts";
import { MARKDOWN_CHAR_LIMIT } from "./markdown.ts";

export type StreamingRows = { options: string; source: string; html: string };

function rowHeader(source: string) {
  if (source.length > MARKDOWN_PARSE_LIMIT || /[<>$`\\\t~!#]|\]:|\n\n/u.test(source)) {
    return;
  }
  const lines = source.split("\n");
  if (lines.length < 4) {
    return;
  }
  if (source.startsWith("- ")) {
    if (
      lines.every(
        (line) => /^- (?:\*{1,2})?[\p{L}\p{N}]/u.test(line) && !/^- \d+[.)](?:\s|$)/u.test(line),
      )
    ) {
      return "";
    }
    return;
  }
  if (
    lines.at(-1)?.trim() === "|" ||
    !source.startsWith("|") ||
    !/^\|(?: *:?-{3,}:? *\|)+$/u.test(lines[1]!)
  ) {
    return;
  }
  const width = lines[1]!.split("|").length;
  if (
    lines.every(
      (line, i) =>
        line.startsWith("|") &&
        (i === lines.length - 1 || (line.endsWith("|") && line.split("|").length === width)),
    )
  ) {
    return lines[0] + "\n" + lines[1] + "\n";
  }
  return undefined;
}

function splitRows(content: MarkdownContent, table: boolean) {
  if (typeof content === "string" || content.html.includes("markdown-file-link")) {
    return;
  }
  const { html } = content;
  const marker = table ? "<tbody>\n" : "<ul>\n";
  const start = html.indexOf(marker);
  const end = html.indexOf(table ? "</tbody>" : "</ul>");
  const last = html.lastIndexOf(table ? "<tr>" : "<li>");
  if (start < 0 || last < start || end < last) {
    return;
  }
  return {
    head: html.slice(0, start + marker.length),
    body: html.slice(start + marker.length, end),
    foot: html.slice(end),
    marker,
  };
}

export function renderStreamingRows(
  state: { rows?: StreamingRows },
  source: string,
  options: string,
  render: (input: string) => MarkdownContent,
): MarkdownContent | undefined {
  const prior = state.rows;
  state.rows = undefined;
  const header = rowHeader(source);
  if (header === undefined) {
    return;
  }
  const table = Boolean(header);
  if (prior?.options === options && source.startsWith(prior.source)) {
    if (source === prior.source) {
      state.rows = prior;
      return prior.html;
    }
    const tail = render(header + source.slice(prior.source.lastIndexOf("\n") + 1));
    const part = splitRows(tail, table);
    if (part && prior.html.startsWith(part.head) && prior.html.endsWith(part.foot)) {
      const cut = prior.html.lastIndexOf(table ? "<tr>" : "<li>");
      const html = prior.html.slice(0, cut) + part.body + part.foot;
      if (html.length <= MARKDOWN_CHAR_LIMIT) {
        state.rows = { options, source, html };
        return {
          html,
          rows: {
            base: prior.html,
            tail,
            marker: part.marker,
            retained: prior.html.slice(part.head.length, cut),
          },
          get fragment() {
            const full = render(source);
            if (typeof full !== "string") {
              return full.fragment;
            }
            const template = document.createElement("template");
            template.innerHTML = full;
            return template.content;
          },
        };
      }
    }
  }
  const full = render(source);
  if (
    typeof full !== "string" &&
    full.html.length <= MARKDOWN_CHAR_LIMIT &&
    splitRows(full, table)
  ) {
    state.rows = { options, source, html: full.html };
  }
  return full;
}
