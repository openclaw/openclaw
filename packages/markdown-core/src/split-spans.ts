import { fromMarkdown, type CompileContext, type Token } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { findFenceSpanAt, scanFenceSpans, type FenceScanState, type FenceSpan } from "./fences.js";
import { markdownSourceColumn } from "./ir-source-spacing.js";
import { findMarkdownLinkSourceSpans, isMarkdownLinkNode } from "./link-spans.js";

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot["children"][number];
type MarkdownCode = Extract<MarkdownNode, { type: "code" }>;
type SourceSpan = { start: number; end: number };
type ContainerIndent = { itemStart?: number; text: string };
type ContainerLine = SourceSpan & {
  columns: number;
  containers: ContainerIndent[];
  continuesParagraph?: boolean;
  ownIndent: number;
  padding: string;
};

export type MarkdownTextEdit = SourceSpan & { text: string };
export type MarkdownSplitFence = FenceSpan & {
  containers?: ContainerIndent[];
  endsWithContainer?: boolean;
  ownIndent?: string;
};
export type MarkdownSplitSpans = {
  links: Array<[number, number]>;
  fences: MarkdownSplitFence[];
  listItems: SourceSpan[];
  containerLines: ContainerLine[];
};
type NestedMarkdownSplitSpans = MarkdownSplitSpans & { codeBlocks: SourceSpan[] };
type CodeLinePrefix = { end: number; text: string; codeColumn: number };

const BYTE_ORDER_MARK_RE = /^\uFEFF/;
const FENCE_OPENING_RE = /^(`{3,}|~{3,}).*/;
const TAB_BEFORE_CLOSING_LINE_RE = /^ *\t[ \t]*(?=(?:`{3,}|~{3,})[ \t]*(?:\r?\n|$))/;
const INDENTED_OR_NESTED_FENCE_RE =
  /^(?:[ \t>]|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t]))+(?:`{3,}[^`\n]*$|~{3})/m;
const JOINS_PRECEDING_PARAGRAPH_RE =
  /^((?: {0,3}>(?: {0,4}>)* ?)?) {0,3}(?:(?!1[.)])\d+[.)](?=\s|$)|[-=]+\s*$)/;

export function findMarkdownSplitSpans(source: string): MarkdownSplitSpans {
  const markdown = replaceLeadingByteOrderMark(source);
  return (
    findNestedMarkdownSplitSpans(markdown) ?? {
      links: findMarkdownLinkSourceSpans(markdown),
      fences: scanFenceSpans(markdown).spans,
      listItems: [],
      containerLines: [],
    }
  );
}

export function findNestedMarkdownSplitSpans(source: string): NestedMarkdownSplitSpans | undefined {
  const markdown = replaceLeadingByteOrderMark(source);
  if (!INDENTED_OR_NESTED_FENCE_RE.test(markdown)) {
    return undefined;
  }
  const lines = new Map<number, ContainerLine>();
  const fencedCode = new WeakMap<MarkdownCode, boolean>();
  const scanIndent = createIndentScanner(markdown, lines);
  const tree = fromMarkdown(markdown, {
    extensions: [{ disable: { null: ["htmlFlow", "htmlText"] } }, gfmTable()],
    mdastExtensions: [
      gfmTableFromMarkdown(),
      {
        enter: {
          blockQuotePrefix: scanIndent,
          linePrefix: scanIndent,
          listItemIndent: scanIndent,
          listItemPrefix: scanIndent,
          codeFencedFence() {
            const node = this.stack.findLast((entry) => entry.type === "code");
            if (node) {
              fencedCode.set(node, fencedCode.has(node));
            }
          },
        },
      },
    ],
  });
  const links: Array<[number, number]> = [];
  const codeBlocks: SourceSpan[] = [];
  const listItems: SourceSpan[] = [];
  const nestedFences: MarkdownSplitFence[] = [];
  let tableCellsMayCutLinks = false;
  const pending: MarkdownNode[] = [tree];
  for (let node = pending.pop(); node; node = pending.pop()) {
    tableCellsMayCutLinks ||= node.type === "table";
    if (isMarkdownLinkNode(node)) {
      links.push([node.position?.start.offset ?? 0, node.position?.end.offset ?? 0]);
      continue;
    }
    if (node.type === "listItem") {
      const start = node.position?.start.offset ?? 0;
      listItems.push({ start, end: findContentEnd(markdown, node, fencedCode) });
    }
    if (node.type === "code") {
      codeBlocks.push({
        start: node.position?.start.offset ?? 0,
        end: node.position?.end.offset ?? markdown.length,
      });
      const fence = readNestedFence(markdown, node, lines, fencedCode);
      if (fence) {
        nestedFences.push(fence);
      }
    }
    for (const child of "children" in node ? node.children : []) {
      pending.push(child);
    }
  }

  const containerLines = [...lines.values()].filter((line) => line.containers.length > 0);
  return {
    links: tableCellsMayCutLinks
      ? findMarkdownLinkSourceSpans(markdown)
      : links.toSorted((left, right) => left[0] - right[0]),
    codeBlocks,
    fences: scanFencesAround(
      markdown,
      nestedFences.toSorted((left, right) => left.start - right.start),
      containerLines,
    ),
    listItems: listItems.toSorted((left, right) => left.start - right.start),
    containerLines,
  };
}

function replaceLeadingByteOrderMark(source: string): string {
  return source.replace(BYTE_ORDER_MARK_RE, "\n");
}

function createIndentScanner(markdown: string, lines: Map<number, ContainerLine>) {
  return function scanIndent(this: CompileContext, token: Token) {
    const { line: number, offset } = token.start;
    const line = lines.get(number) ?? {
      start: offset,
      end: offset,
      columns: 0,
      containers: [],
      ownIndent: 0,
      padding: "",
    };
    lines.set(number, line);
    const text = this.sliceSerialize(token, true);
    line.end = token.end.offset;
    line.columns += text.length;
    const splitTab = markdown[line.end - 1] === "\t" ? " ".repeat(-line.columns & 3) : "";
    if (token.type === "linePrefix") {
      const isLiteral =
        this.tokenStack.at(-1)?.[0].type === "codeIndented" ||
        FENCE_OPENING_RE.test(markdown.slice(line.end, line.end + 3));
      line.continuesParagraph = this.tokenStack.some(([{ type }]) => type === "paragraph");
      line.ownIndent = text.length;
      line.padding = (isLiteral && text.length > 3 ? text : "") + splitTab;
      return;
    }
    const container = this.stack.filter(
      (node) => node.type === "listItem" || node.type === "blockquote",
    )[line.containers.length];
    line.containers.push({
      ...(container?.type === "listItem" ? { itemStart: container.position?.start.offset } : {}),
      text: " ".repeat(line.ownIndent) + text,
    });
    line.ownIndent = 0;
    line.padding = splitTab;
  };
}

function readNestedFence(
  markdown: string,
  node: MarkdownCode,
  lines: Map<number, ContainerLine>,
  fencedCode: WeakMap<MarkdownCode, boolean>,
): MarkdownSplitFence | undefined {
  const hasCloser = fencedCode.get(node);
  const { start, end } = node.position ?? {};
  const line = lines.get(start?.line ?? 0);
  const [opening, marker] = FENCE_OPENING_RE.exec(markdown.slice(start?.offset, end?.offset)) ?? [];
  if (hasCloser === undefined || !line?.containers.length || !opening || !marker) {
    return undefined;
  }
  const contentEnd = findContentEnd(markdown, node, fencedCode);
  const endsWithContainer = !hasCloser;
  const indent = blankMarkers(line.containers) + " ".repeat(line.ownIndent);
  const closingLine = new RegExp(`^ {0,3}${marker}+[ \\t]*$`, "m");
  const closesWithoutIndent = closingLine.test(node.value);
  const ownIndent = closesWithoutIndent ? " ".repeat(line.ownIndent) : "";
  if (ownIndent) {
    for (let number = start?.line ?? 0; number <= (end?.line ?? 0); number += 1) {
      const codeLine = lines.get(number);
      if (codeLine) {
        codeLine.padding = " ".repeat(codeLine.ownIndent) + codeLine.padding;
      }
    }
  }
  return {
    start: line.start,
    end: contentEnd,
    openLine: indent + opening,
    marker,
    indent,
    containers: line.containers,
    endsWithContainer,
    ownIndent,
  };
}

export function continueMarkdownFence(
  fence: MarkdownSplitFence,
  start: number,
): MarkdownSplitFence {
  const { containers = [], ownIndent = "" } = fence;
  const open = containers.filter(({ itemStart = start }) => itemStart >= start);
  if (open.length === containers.length) {
    return fence;
  }
  const indent = blankMarkers(open) + ownIndent;
  return { ...fence, indent, openLine: indent + fence.openLine.slice(fence.indent.length) };
}

export function findListContinuationEdits(
  markdown: string,
  { fences, containerLines }: MarkdownSplitSpans,
  openItems: readonly SourceSpan[],
  start: number,
  limit: number,
): MarkdownTextEdit[] {
  const edits: MarkdownTextEdit[] = [];
  let end = start + limit;
  for (let index = findFirstEndAfter(containerLines, start); ; index += 1) {
    const line = containerLines[index];
    if (!line || line.start >= end) {
      break;
    }
    const startsInsideMarker = line.containers.some(
      ({ itemStart = start }) => itemStart >= line.start && itemStart < start,
    );
    if (startsInsideMarker) {
      continue;
    }
    const prefix = detachLinePrefix(markdown, line, start);
    if (prefix) {
      const edit = { start: Math.max(start, line.start), end: prefix.end, text: prefix.text };
      edits.push(edit);
      end += edit.end - edit.start - edit.text.length;
    }
  }
  const itemByNextLine = new Map(
    openItems.map((item) => [markdown.indexOf("\n", item.end) + 1, item]),
  );
  for (const [nextLine, item] of itemByNextLine) {
    const fence = findFenceSpanAt(fences, item.end - 1);
    const closeFence = resolveOpenFenceEnd(fence, start);
    if (fence && closeFence !== undefined && fence.end > start) {
      const lastCodeCharacter = fence.end - 1;
      const indentEdit = edits.find(
        (edit) => edit.start <= lastCodeCharacter && edit.end === fence.end,
      );
      if (indentEdit) {
        indentEdit.text += `\n${closeFence}`;
      } else {
        edits.push({
          start: lastCodeCharacter,
          end: fence.end,
          text: `${markdown.slice(lastCodeCharacter, fence.end)}\n${closeFence}`,
        });
      }
      continue;
    }
    if (nextLine <= start || nextLine >= end) {
      continue;
    }
    const edit = edits.find((candidate) => candidate.start === nextLine) ?? {
      start: nextLine,
      end: nextLine,
      text: "",
    };
    const lineEnd = markdown.indexOf("\n", nextLine);
    const rest = markdown.slice(edit.end, lineEnd < 0 ? undefined : lineEnd);
    const separator = resolveParagraphEnd(`${edit.text}${rest}`);
    if (separator !== undefined) {
      if (!edits.includes(edit)) {
        edits.push(edit);
      }
      edit.text = `${separator}\n${edit.text}`;
    }
  }
  return edits.toSorted((left, right) => left.start - right.start);
}

export function findUnclosedCodeEnd(
  markdown: string,
  spans: MarkdownSplitSpans,
  end: number,
): number | undefined {
  const fence = findFenceSpanAt(spans.fences, end);
  if (!fence?.endsWithContainer) {
    return undefined;
  }
  const lineStart = markdown.lastIndexOf("\n", end - 1) + 1;
  const prefix = findCodeLinePrefix(markdown, spans, lineStart, 0);
  if (!prefix || lineStart === fence.start) {
    return fence.end;
  }
  return closesMarkdownFence(fence.marker, prefix, markdown.slice(prefix.end, end))
    ? undefined
    : fence.end;
}

export function findCodeLinePrefix(
  markdown: string,
  { containerLines }: MarkdownSplitSpans,
  lineStart: number,
  start: number,
): CodeLinePrefix | undefined {
  const line = containerLines[findFirstEndAfter(containerLines, lineStart)];
  if (line?.start !== lineStart) {
    return undefined;
  }
  const { end, columns, ownIndent } = line;
  return (
    detachLinePrefix(markdown, line, start) ?? {
      end,
      text: markdown.slice(lineStart, end),
      codeColumn: columns - ownIndent,
    }
  );
}

function detachLinePrefix(
  markdown: string,
  line: ContainerLine,
  start: number,
): CodeLinePrefix | undefined {
  const { end, containers, continuesParagraph, ownIndent, padding } = line;
  const open = containers.filter(({ itemStart = start }) => itemStart >= start);
  if (open.length === containers.length) {
    return undefined;
  }
  const markers = open.map(({ text }) => text).join("");
  const codeColumn = markers.length;
  const text =
    markers + (continuesParagraph && line.start > start ? " ".repeat(ownIndent) : padding);
  const [tabs] = TAB_BEFORE_CLOSING_LINE_RE.exec(markdown.slice(end)) ?? [];
  if (!tabs || markdownSourceColumn(text + tabs) - codeColumn >= 4) {
    return { end, text, codeColumn };
  }
  const tabsEnd = end + tabs.length;
  return {
    end: tabsEnd,
    text: markers + " ".repeat(measureIndent(markdown, line, tabsEnd)),
    codeColumn,
  };
}

export function closesMarkdownFence(
  marker: string,
  { text, codeColumn }: CodeLinePrefix,
  code: string,
): boolean {
  const [, indent] = new RegExp(`^([ \\t]*)${marker}+[ \\t]*(?:\\r?\\n|$)`).exec(code) ?? [];
  return indent !== undefined && markdownSourceColumn(text + indent) - codeColumn < 4;
}

function measureIndent(markdown: string, line: ContainerLine, end: number): number {
  const codeColumn = line.columns - line.ownIndent;
  return markdownSourceColumn(markdown.slice(line.start, end)) - codeColumn;
}

function resolveOpenFenceEnd(
  fence: MarkdownSplitFence | undefined,
  start: number,
): string | undefined {
  const isOpen = fence?.containers?.some(({ itemStart = -1 }) => itemStart >= start);
  return fence?.endsWithContainer && !isOpen
    ? `${continueMarkdownFence(fence, start).indent}${fence.marker}`
    : undefined;
}

function resolveParagraphEnd(nextLine: string): string | undefined {
  return JOINS_PRECEDING_PARAGRAPH_RE.exec(nextLine)?.[1]?.trimEnd();
}

function findContentEnd(
  markdown: string,
  node: MarkdownNode,
  fencedCode: WeakMap<MarkdownCode, boolean>,
): number {
  let last = node;
  while (["blockquote", "list", "listItem"].includes(last.type) && "children" in last) {
    const child = last.children.at(-1);
    if (!child) {
      break;
    }
    last = child;
  }
  const end = last.position?.end.offset ?? markdown.length;
  if (last.type === "code" && fencedCode.get(last) === false) {
    const lineEnding = markdown.slice(Math.max(0, end - 2), end).match(/(?:\r\n?|\n)$/)?.[0];
    return end - (lineEnding?.length ?? 0);
  }
  return markdown.slice(0, end).trimEnd().length;
}

function findFirstEndAfter(spans: readonly SourceSpan[], offset: number): number {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if ((spans[middle]?.end ?? Infinity) > offset) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

function blankMarkers(containers: readonly ContainerIndent[]): string {
  return containers
    .map(({ text }) => text)
    .join("")
    .replace(/[^>]/g, " ");
}

function scanFencesAround(
  markdown: string,
  nestedFences: MarkdownSplitFence[],
  containerLines: readonly ContainerLine[],
): MarkdownSplitFence[] {
  const fences: MarkdownSplitFence[] = [];
  let state: FenceScanState | undefined;
  let scanned = 0;
  for (const nested of [...nestedFences, undefined]) {
    let continued = state?.open ? fences.at(-1) : undefined;
    const scan = scanFenceSpans(markdown.slice(scanned, nested?.start), state);
    for (const span of scan.spans) {
      const start = span.start + scanned;
      const end = span.end + scanned;
      if (continued) {
        continued.end = end;
        continued = undefined;
        continue;
      }
      const line = containerLines[findFirstEndAfter(containerLines, start)];
      const containers = line?.start === start ? line.containers : undefined;
      fences.push({ ...span, start, end, containers });
    }
    state = scan.state;
    scanned = nested?.start ?? markdown.length;
    if (nested && !state.open) {
      fences.push(nested);
      scanned = nested.end;
      state = undefined;
    }
  }
  return fences;
}
