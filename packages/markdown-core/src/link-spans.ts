import { expectDefined } from "@openclaw/normalization-core";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseFenceSpans, type FenceSpan } from "./fences.js";

type PositionedMarkdownNode = {
  type: string;
  url?: string;
  position?: { start?: { offset?: number; column?: number }; end?: { offset?: number } };
  children?: PositionedMarkdownNode[];
};

export type MarkdownListItemSpan = { start: number; end: number; indent: number };

export function findMarkdownLinkSourceSpans(markdown: string): Array<[number, number]> {
  return findMarkdownSplitSpans(markdown).links;
}

export function findMarkdownSplitSpans(markdown: string): {
  links: Array<[number, number]>;
  fences: FenceSpan[];
  listItems: MarkdownListItemSpan[];
} {
  const links: Array<[number, number]> = [];
  const nestedFences: FenceSpan[] = [];
  const listItems: MarkdownListItemSpan[] = [];
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const pending = [tree];

  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) {
      continue;
    }
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;
    if (["link", "image", "linkReference", "imageReference", "definition"].includes(node.type)) {
      if (start !== undefined && end !== undefined) {
        links.push([start, end]);
      }
      continue;
    }
    const [content] = node.children ?? [];
    if (node.type === "listItem" && content && start !== undefined && end !== undefined) {
      listItems.push({ start, end, indent: readContainerIndent(markdown, content).length });
    }
    if (node.type === "code" && start !== undefined && end !== undefined) {
      const [openLine, marker] = /^(`{3,}|~{3,})[^\r\n]*/.exec(markdown.slice(start, end)) ?? [];
      const prefix = readLinePrefix(markdown, node);
      if (openLine && marker && !/^ {0,3}$/.test(prefix)) {
        const indent = readContainerIndent(markdown, node);
        nestedFences.push({
          start: start - prefix.length,
          end,
          openLine: indent + openLine,
          marker,
          indent,
        });
      }
    }
    for (const child of node.children ?? []) {
      pending.push(child);
    }
  }

  return {
    links: links.toSorted((left, right) => left[0] - right[0]),
    fences: parseFenceSpansAround(
      markdown,
      nestedFences.toSorted((left, right) => left.start - right.start),
    ),
    listItems: listItems.toSorted((left, right) => left.start - right.start),
  };
}

function readLinePrefix(markdown: string, node: PositionedMarkdownNode): string {
  const { offset = 0, column = 1 } = node.position?.start ?? {};
  return markdown.slice(offset - column + 1, offset);
}

function readContainerIndent(markdown: string, node: PositionedMarkdownNode): string {
  let indent = "";
  for (const char of readLinePrefix(markdown, node)) {
    indent += char === "\t" ? " ".repeat(4 - (indent.length % 4)) : char === ">" ? ">" : " ";
  }
  return indent;
}

function parseFenceSpansAround(markdown: string, nestedFences: FenceSpan[]): FenceSpan[] {
  const spans: FenceSpan[] = [];
  let scanned = 0;
  for (const nested of [...nestedFences, undefined]) {
    for (const span of parseFenceSpans(markdown.slice(scanned, nested?.start))) {
      spans.push({ ...span, start: span.start + scanned, end: span.end + scanned });
    }
    if (nested) {
      spans.push(nested);
      scanned = nested.end;
    }
  }
  return spans;
}

const SANDBOX_PATH_LINK = /^sandbox:\/(?!\/)/i;

function attachmentDestination(url: string): string | undefined {
  if (/^file:/i.test(url)) {
    return url;
  }
  return SANDBOX_PATH_LINK.test(url) ? `file://${url.slice(8)}` : undefined;
}

export function findMarkdownFileLinkSpans(markdown: string): Array<{
  start: number;
  end: number;
  destination: string;
}> {
  if (!/file:|sandbox:\//i.test(markdown)) {
    return [];
  }
  const tree: PositionedMarkdownNode = fromMarkdown(markdown);
  const links: Array<{ start: number; end: number; destination: string }> = [];
  const pending = [tree];
  while (pending.length > 0) {
    const span = pending.pop();
    if (!span) {
      continue;
    }
    let node = span;
    while ((node.type === "strong" || node.type === "emphasis") && node.children?.length === 1) {
      node = expectDefined(node.children[0], "Sole emphasis child");
    }
    const destination =
      node.type === "link" && node.url ? attachmentDestination(node.url) : undefined;
    if (destination) {
      const start = span.position?.start?.offset;
      const end = span.position?.end?.offset;
      if (start !== undefined && end !== undefined) {
        links.push({ start, end, destination });
      }
    } else {
      pending.push(...(node.children ?? []));
    }
  }
  return links.toSorted((left, right) => left.start - right.start);
}
