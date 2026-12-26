import { fromMarkdown, type CompileContext, type Token } from "mdast-util-from-markdown";
import { findFenceSpanAt, scanFenceSpans, type FenceScanState, type FenceSpan } from "./fences.js";
import { findMarkdownLinkSourceSpans } from "./link-spans.js";

type MarkdownRoot = ReturnType<typeof fromMarkdown>;
type MarkdownNode = MarkdownRoot | MarkdownRoot["children"][number];
type MarkdownCode = Extract<MarkdownNode, { type: "code" }>;
type SourceSpan = { start: number; end: number };
type ContainerIndent = { itemStart?: number; text: string };
type ContainerLine = SourceSpan & {
  columns: number;
  containers: ContainerIndent[];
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

const BYTE_ORDER_MARK_RE = /^\uFEFF/;
const FENCE_OPENING_RE = /^(`{3,}|~{3,}).*/;
const TOP_LEVEL_INDENT_RE = /^ {0,3}$/;
const ADJACENT_CLOSER_RE = /^[^\S\r\n]*\r?\n(?:[ \t]*\r?\n)* {0,3}(`{3,}|~{3,})[ \t]*(?=\r?\n|$)/;
const JOINS_PRECEDING_PARAGRAPH_RE =
  /^((?: {0,3}> ?)*) {0,3}(?:(?!1[.)])\d+[.)](?=\s|$)|[-=]+\s*$)/;

export function findMarkdownSplitSpans(markdown: string): MarkdownSplitSpans {
  const lines = new Map<number, ContainerLine>();
  const fencedCode = new WeakMap<MarkdownCode, boolean>();
  const closedFenceStarts = new Set<number>();
  const scanIndent = createIndentScanner(markdown, lines);
  const tree = fromMarkdown(markdown.replace(BYTE_ORDER_MARK_RE, " "), {
    mdastExtensions: [
      {
        enter: {
          blockQuotePrefix: scanIndent,
          linePrefix: scanIndent,
          listItemIndent: scanIndent,
          listItemPrefix: scanIndent,
          codeFencedFence() {
            const node = this.stack.findLast((entry) => entry.type === "code");
            if (node) {
              const hasCloser = fencedCode.has(node);
              fencedCode.set(node, hasCloser);
              const start = node.position?.start.offset;
              if (hasCloser && start !== undefined) {
                closedFenceStarts.add(start);
              }
            }
          },
        },
      },
    ],
  });
  const listItems: SourceSpan[] = [];
  const nestedFences: MarkdownSplitFence[] = [];
  const pending: MarkdownNode[] = [tree];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === "listItem") {
      const start = node.position?.start.offset ?? 0;
      listItems.push({ start, end: findContentEnd(markdown, node) });
    }
    if (node.type === "code") {
      const hasCloser = fencedCode.get(node);
      const fence =
        hasCloser === undefined
          ? undefined
          : readNestedFence(markdown, node, lines, hasCloser, closedFenceStarts);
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
    links: findMarkdownLinkSourceSpans(markdown, tree),
    fences: scanFencesAround(
      markdown,
      nestedFences.toSorted((left, right) => left.start - right.start),
      containerLines,
    ),
    listItems: listItems.toSorted((left, right) => left.start - right.start),
    containerLines,
  };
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
  hasCloser: boolean,
  closedFenceStarts: ReadonlySet<number>,
): MarkdownSplitFence | undefined {
  const { start, end } = node.position ?? {};
  const line = lines.get(start?.line ?? 0);
  const [opening, marker] = FENCE_OPENING_RE.exec(markdown.slice(start?.offset, end?.offset)) ?? [];
  if (!line?.containers.length || !opening || !marker) {
    return undefined;
  }
  const contentEnd = findContentEnd(markdown, node);
  const endsWithContainer = !hasCloser;
  const isTopLevelIndent = TOP_LEVEL_INDENT_RE.test(markdown.slice(line.start, start?.offset));
  const adjacent =
    endsWithContainer && isTopLevelIndent
      ? ADJACENT_CLOSER_RE.exec(markdown.slice(contentEnd))
      : null;
  const adjacentMarker = adjacent?.[1];
  if (
    adjacent &&
    adjacentMarker?.startsWith(marker) &&
    !closedFenceStarts.has(contentEnd + adjacent[0].indexOf(adjacentMarker))
  ) {
    return undefined;
  }
  const trailingCodeSpace = endsWithContainer
    ? (markdown.slice(contentEnd).match(/^[^\r\n]*/)?.[0].length ?? 0)
    : 0;
  const indent = blankMarkers(line.containers) + " ".repeat(line.ownIndent);
  // Moved out of a list, code keeps the indent of its fence if one of its lines
  // would close the fence without it.
  const closingLine = new RegExp(`^ {0,3}${marker}+[ \\t]*$`, "m");
  const ownIndent = closingLine.test(node.value) ? " ".repeat(line.ownIndent) : "";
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
    end: contentEnd + trailingCodeSpace,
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
    const open = line.containers.filter(({ itemStart = start }) => itemStart >= start);
    if (open.length < line.containers.length) {
      const edit = {
        start: Math.max(start, line.start),
        end: line.end,
        text: open.map(({ text }) => text).join("") + line.padding,
      };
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
      edits.push({
        start: lastCodeCharacter,
        end: fence.end,
        text: `${markdown.slice(lastCodeCharacter, fence.end)}\n${closeFence}`,
      });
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

function findContentEnd(markdown: string, node: MarkdownNode): number {
  let last = node;
  while (["blockquote", "list", "listItem"].includes(last.type) && "children" in last) {
    const child = last.children.at(-1);
    if (!child) {
      break;
    }
    last = child;
  }
  return markdown.slice(0, last.position?.end.offset).trimEnd().length;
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
