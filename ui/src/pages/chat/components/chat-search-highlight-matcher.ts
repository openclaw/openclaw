import {
  getRenderedMarkdownMathSource,
  isTransparentMarkdownMathColor,
  joinsMathDigits,
} from "../../../components/markdown-math-element.ts";
import type { InlineScrollTarget } from "../../../components/scroll-state.ts";
import { phraseQueryPattern } from "../../../lib/text-match.ts";

type SearchTarget = Text | HTMLElement;
type BlockText = {
  text: string;
  nodes: SearchTarget[];
  starts: number[];
  ends: number[];
  cells?: (HTMLElement | undefined)[];
  rendered?: BlockText;
};
export type HighlightViewport = Pick<DOMRect, "top" | "right" | "bottom" | "left">;
type Match = { from: number; to: number; range?: Range };
type EquationPart = { text: string; prefix: boolean; suffix: boolean };
type NodeMatches = {
  node: SearchTarget;
  matches: Match[];
  clip: Element | null;
  cell?: HTMLElement;
  equationParts?: EquationPart[];
};
export type HighlightBlockMatches = { content: BlockText; nodes: NodeMatches[] };

const BLOCK_SELECTOR =
  "address, blockquote, dd, details, div, dl, dt, h1, h2, h3, h4, h5, h6, li, ol, p, pre, summary, table, td, th, tr, ul";
const IMAGE_SELECTOR = "img.markdown-inline-image, .markdown-inline-image-button";
const IMAGE_BARRIER = "￼";
const MATH_SCROLL_REGION =
  ".markdown-math-inline-group, openclaw-markdown-math[data-display='true']";
const MATCH_CLIP = `${MATH_SCROLL_REGION}, .code-block-viewport, .code-block-json-tree, .markdown-table__viewport`;
const ROOT_BODY = ".mord.sqrt > .vlist-t";
const ROOT_ROW = `${ROOT_BODY} > .vlist-r`;
const ROOT_LIST = `${ROOT_ROW} > .vlist`;

function readableNode(node: Node): number {
  if (getRenderedMarkdownMathSource(node.parentNode)) {
    return NodeFilter.FILTER_REJECT;
  }
  if (!(node instanceof Element)) {
    return NodeFilter.FILTER_ACCEPT;
  }
  if (node.matches(IMAGE_SELECTOR)) {
    return NodeFilter.FILTER_ACCEPT;
  }
  if (
    node.matches(".code-block-header, button:not(.markdown-person-reference), [aria-hidden='true']")
  ) {
    return NodeFilter.FILTER_REJECT;
  }
  return node.localName === "br" || getRenderedMarkdownMathSource(node)
    ? NodeFilter.FILTER_ACCEPT
    : NodeFilter.FILTER_SKIP;
}

function matrixRows(matrix: HTMLElement): HTMLElement[][] {
  const columns: HTMLElement[][] = [];
  for (const column of matrix.children) {
    const table = column.firstElementChild;
    const list = table?.firstElementChild?.firstElementChild;
    if (table?.classList.contains("vlist-t") && list?.classList.contains("vlist")) {
      columns.push(Array.from(list.children).filter((layer) => layer instanceof HTMLElement));
    }
  }
  const firstColumn = columns[0] ?? [];
  const rows = firstColumn.map((): HTMLElement[] => []);
  if (columns.every((column) => column.length === rows.length)) {
    for (const column of columns) {
      column.forEach((layer, row) => rows[row]!.push(layer));
    }
    return rows;
  }

  // KaTeX serializes top and pstrut height in units of 0.0001em, each with its own rounding.
  const baseline = (layer: HTMLElement) => {
    const strut = layer.firstElementChild;
    return strut instanceof HTMLElement
      ? Math.round(Number.parseFloat(layer.style.top) * 10_000) +
          Math.round(Number.parseFloat(strut.style.height) * 10_000)
      : Number.NaN;
  };
  const baselines = firstColumn.map(baseline);
  for (const column of columns) {
    let row = 0;
    for (const layer of column) {
      const position = baseline(layer);
      while (baselines[row]! < position - 2) {
        row++;
      }
      if (!(Math.abs(baselines[row]! - position) <= 2) || baselines[row + 1]! <= position + 2) {
        return columns.flatMap((layers) => layers.map((cell) => [cell]));
      }
      rows[row++]!.push(layer);
    }
  }
  return rows;
}

function readBlock(
  container: HTMLElement,
  acceptGlyph?: (node: Node, append: (text: string) => void) => number,
): BlockText {
  const nodes: SearchTarget[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const parts: string[] = [];
  let length = 0;
  let hasMath = false;
  let previousMath: ReturnType<typeof getRenderedMarkdownMathSource>;
  let afterRoot = false;
  let scriptLayer: HTMLElement | undefined;
  let cells: BlockText["cells"];
  let block: Element | null | undefined;
  const append = (text: string) => {
    parts.push(text);
    length += text.length;
  };
  const walker = container.ownerDocument.createTreeWalker(
    container,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    { acceptNode: acceptGlyph ? (child) => acceptGlyph(child, append) : readableNode },
  );
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (scriptLayer && !scriptLayer.contains(node)) {
      if (scriptLayer.closest(".msupsub")?.contains(node)) {
        continue;
      }
      append(" ");
      scriptLayer = undefined;
    }
    let target: SearchTarget;
    let text: string;
    const math = getRenderedMarkdownMathSource(node);
    if (node instanceof Text) {
      target = node;
      text = node.data;
    } else if (math && node instanceof HTMLElement) {
      target = node;
      text = math.source;
      hasMath = true;
    } else if (node instanceof HTMLElement && node.matches(ROOT_BODY)) {
      target = node;
      text = "√";
    } else if (acceptGlyph && node instanceof HTMLElement && node.classList.contains("mtable")) {
      for (const row of matrixRows(node)) {
        append(IMAGE_BARRIER);
        for (const [index, cell] of row.entries()) {
          if (index) {
            append(" ");
          }
          const content = readBlock(cell, acceptGlyph);
          cells ??= [];
          for (const [part, cellTarget] of content.nodes.entries()) {
            cells[nodes.length] = content.cells?.[part] ?? cell;
            nodes.push(cellTarget);
            starts.push(length + content.starts[part]!);
            ends.push(length + content.ends[part]!);
          }
          append(content.text);
        }
      }
      append(IMAGE_BARRIER);
      continue;
    } else if (node instanceof HTMLElement && node.parentElement?.matches(ROOT_LIST)) {
      afterRoot = true;
      continue;
    } else if (
      node instanceof HTMLElement &&
      node.matches(".msupsub > .vlist-t > .vlist-r:first-child > .vlist > :only-child")
    ) {
      scriptLayer = node;
      append(" ");
      continue;
    } else {
      append(
        node instanceof Element && node.localName === "br"
          ? "\n"
          : node instanceof HTMLElement && node.classList.contains("mspace")
            ? " "
            : IMAGE_BARRIER,
      );
      continue;
    }
    const nodeBlock = node.parentElement?.closest(BLOCK_SELECTOR);
    if (block !== undefined && nodeBlock !== block) {
      append("\n");
    }
    block = nodeBlock;
    if (afterRoot && joinsMathDigits(parts.at(-1), text)) {
      append(" ");
    }
    if (previousMath && joinsMathDigits(parts.at(-1), text)) {
      append(previousMath.literal.slice(-2));
      ends[ends.length - 1] = length;
    }
    previousMath = math;
    afterRoot = false;
    nodes.push(target);
    starts.push(length);
    append(text);
    ends.push(length);
  }
  const content: BlockText = { text: parts.join(""), nodes, starts, ends };
  if (cells) {
    content.cells = cells;
  }
  if (hasMath) {
    const rendered: BlockText = { text: "", nodes, starts: [], ends: [] };
    let following = "";
    for (let index = nodes.length - 1; index >= 0; index--) {
      const end = ends[index]!;
      if (end !== starts[index + 1]) {
        following = content.text.slice(end, starts[index + 1]);
      }
      const text =
        getRenderedMarkdownMathSource(nodes[index]!)?.text(following) ??
        content.text.slice(starts[index], end);
      parts[index] = text;
      following = text || following;
    }
    for (let index = 0; index < nodes.length; index++) {
      rendered.text += content.text.slice(ends[index - 1] ?? 0, starts[index]);
      rendered.starts.push(rendered.text.length);
      rendered.text += parts[index]!;
      rendered.ends.push(rendered.text.length);
    }
    content.rendered = rendered;
  }
  return content;
}

function textViewportBounds(
  node: SearchTarget,
  probe: Range,
  viewport: HighlightViewport,
): [number, number] | null {
  if (viewport.right <= viewport.left || viewport.bottom <= viewport.top) {
    return null;
  }
  const intersects = (rect: DOMRect) =>
    rect.width > 0 &&
    rect.height > 0 &&
    rect.bottom > viewport.top &&
    rect.top < viewport.bottom &&
    rect.right > viewport.left &&
    rect.left < viewport.right;
  probe.selectNodeContents(node);
  const rect = probe.getBoundingClientRect();
  if (!intersects(rect)) {
    return null;
  }
  if (!(node instanceof Text)) {
    return [0, node.childNodes.length];
  }
  if (
    rect.top >= viewport.top &&
    rect.bottom <= viewport.bottom &&
    rect.left >= viewport.left &&
    rect.right <= viewport.right
  ) {
    return [0, node.length];
  }
  let lo = 1;
  let hi = node.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    probe.setEnd(node, mid);
    if (intersects(probe.getBoundingClientRect())) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  const from = lo - 1;
  probe.setEnd(node, node.length);
  lo = 0;
  hi = node.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    probe.setStart(node, mid);
    if (intersects(probe.getBoundingClientRect())) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return [from, lo];
}

function matchText(
  content: BlockText,
  pattern: RegExp,
  reveal?: Range,
  matched = new Map<SearchTarget, NodeMatches>(),
  rendered = false,
): NodeMatches[] {
  const { text, nodes, starts, ends } = content;
  const normalized = text.normalize("NFC");
  const segments =
    normalized === text
      ? null
      : new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)[Symbol.iterator]();
  let segment = segments?.next().value;
  let normalizedStart = 0;
  let normalizedPart = segment?.segment.normalize("NFC") ?? "";
  const sourceOffset = (position: number, end: boolean): number => {
    if (!segments) {
      return position;
    }
    while (segment && position > normalizedStart + normalizedPart.length) {
      normalizedStart += normalizedPart.length;
      segment = segments.next().value;
      normalizedPart = segment?.segment.normalize("NFC") ?? "";
    }
    if (!segment) {
      return text.length;
    }
    const offset = position - normalizedStart;
    if (offset === 0 || normalizedPart === segment.segment) {
      return segment.index + offset;
    }
    return segment.index + (offset === normalizedPart.length || end ? segment.segment.length : 0);
  };
  const previous = matched.size
    ? new Map(
        [...matched].map(([node, entry]) => [
          node,
          new Set(entry.matches.map(({ from, to }) => `${from}:${to}`)),
        ]),
      )
    : undefined;
  let first = 0;
  for (const match of normalized.matchAll(pattern)) {
    const start = sourceOffset(match.index, false);
    const end = sourceOffset(match.index + match[0].length, true);
    while (first < nodes.length && ends[first]! <= start) {
      first++;
    }
    for (let index = first; index < nodes.length && starts[index]! < end; index++) {
      const node = nodes[index]!;
      const from = Math.max(start - starts[index]!, 0);
      const to = Math.min(end, ends[index]!) - starts[index]!;
      if (from >= to) {
        continue;
      }
      let entry = matched.get(node);
      if (!entry) {
        entry = {
          node,
          matches: [],
          clip: (node instanceof Text ? node.parentElement : node)?.closest(MATCH_CLIP) ?? null,
        };
        if (content.cells?.[index]) {
          entry.cell = content.cells[index];
        }
        matched.set(node, entry);
      }
      if (node instanceof Text) {
        if (!previous?.get(node)?.has(`${from}:${to}`)) {
          entry.matches.push({ from, to });
        }
      } else {
        if (!entry.matches.length) {
          entry.matches.push({ from: 0, to: node.childNodes.length });
        }
        if (rendered && (start < starts[index]! || end > ends[index]!)) {
          (entry.equationParts ??= []).push({
            text: text.slice(starts[index]! + from, starts[index]! + to),
            prefix: start < starts[index]!,
            suffix: end > ends[index]!,
          });
        }
      }
    }
    if (reveal && matched.size) {
      const occurrence = [...matched.values()];
      const firstPart = occurrence[0]!;
      const lastPart = firstPart.cell
        ? occurrence.findLast(({ cell }) => cell === firstPart.cell)!
        : occurrence.at(-1)!;
      reveal.setStart(firstPart.node, firstPart.matches[0]!.from);
      reveal.setEnd(lastPart.node, lastPart.matches[0]!.to);
      if (reveal.getBoundingClientRect().height) {
        return occurrence;
      }
      matched.clear();
    }
  }
  return [...matched.values()];
}

type MathRevealRange = { range: Range; clip: Element; inlineTarget?: InlineScrollTarget };
type FindMatch = {
  range: Range;
  clip: Element | null;
  mathClips?: MathRevealRange[];
  inlineTarget?: InlineScrollTarget;
};

function radicalVerticalList(node: HTMLElement): Element | undefined {
  const row = node.firstElementChild;
  const list = row?.firstElementChild;
  return row?.classList.contains("vlist-r") && list?.classList.contains("vlist") ? list : undefined;
}

function radicalSign(node: HTMLElement): HTMLElement | undefined {
  const list = radicalVerticalList(node);
  if (list) {
    for (const layer of list.children) {
      for (const child of layer.children) {
        if (child instanceof HTMLElement && child.classList.contains("hide-tail")) {
          return child;
        }
      }
    }
  }
  return undefined;
}

function radicalInlineBounds(node: HTMLElement): Pick<DOMRect, "left" | "right"> | undefined {
  const wrapper = radicalVerticalList(node)?.firstElementChild;
  const radicand = wrapper?.lastElementChild;
  if (
    !wrapper?.classList.contains("svg-align") ||
    !(radicand instanceof HTMLElement) ||
    !radicand.style.paddingLeft
  ) {
    return undefined;
  }
  const advance = Number.parseFloat(getComputedStyle(radicand).paddingLeft);
  if (advance > 0) {
    const { left } = radicand.getBoundingClientRect();
    return { left, right: left + advance };
  }
  return undefined;
}

function mathInlineTarget(matches: NodeMatches[], range: Range): InlineScrollTarget | undefined {
  if (
    !matches.some(
      ({ node, cell }) =>
        (cell && cell !== matches[0]?.cell) ||
        (node instanceof HTMLElement && node.matches(ROOT_BODY)),
    )
  ) {
    return undefined;
  }
  return {
    getBoundingClientRect() {
      let probe: Range | undefined;
      let left = Infinity;
      let right = -Infinity;
      for (const {
        node,
        matches: [match],
      } of matches) {
        if (!match) {
          continue;
        }
        let bounds =
          node instanceof HTMLElement && node.matches(ROOT_BODY)
            ? radicalInlineBounds(node)
            : undefined;
        if (!bounds) {
          probe ??= range.cloneRange();
          probe.setStart(node, match.from);
          probe.setEnd(node, match.to);
          bounds = probe.getBoundingClientRect();
        }
        if (bounds.right > bounds.left) {
          left = Math.min(left, bounds.left);
          right = Math.max(right, bounds.right);
        }
      }
      return right > left ? { left, right } : range.getBoundingClientRect();
    },
  };
}

function mathRevealRanges(matches: NodeMatches[]): MathRevealRange[] {
  const ranges: (MathRevealRange & { parts: NodeMatches[] })[] = [];
  for (const part of matches) {
    const { node, clip } = part;
    const [match] = part.matches;
    if (!match || !clip?.matches(MATH_SCROLL_REGION)) {
      continue;
    }
    const previous = ranges.at(-1);
    if (previous?.clip === clip) {
      if (previous.parts[0]?.cell === part.cell) {
        previous.range.setEnd(node, match.to);
      }
      previous.parts.push(part);
    } else {
      const range = node.ownerDocument.createRange();
      range.setStart(node, match.from);
      range.setEnd(node, match.to);
      ranges.push({ range, clip, parts: [part] });
    }
  }
  return ranges.map(({ range, clip, parts }) => ({
    range,
    clip,
    inlineTarget: mathInlineTarget(parts, range),
  }));
}

export type SearchHighlightMatcher = ReturnType<typeof createSearchHighlightMatcher>;

function matchesFor(
  content: BlockText,
  pattern: RegExp,
  reveal?: Range,
  renderedProjection = false,
): NodeMatches[] {
  const matched = new Map<SearchTarget, NodeMatches>();
  let matches = matchText(content, pattern, reveal, matched, renderedProjection);
  if (!reveal && content.rendered) {
    matches = matchText(content.rendered, pattern, undefined, matched, true);
  }
  if (
    reveal &&
    matches.length !== 1 &&
    (!renderedProjection || !matches.some((entry) => entry.equationParts))
  ) {
    return matches;
  }
  let equationReveal: NodeMatches[] | undefined;
  const resolved = matches.flatMap((entry) => {
    const { node } = entry;
    if (!(node instanceof HTMLElement)) {
      return entry;
    }
    const glyphs = readBlock(node, (child, append) => {
      if (
        child.nodeName === "math" ||
        child.parentElement?.classList.contains("mtable") ||
        (child instanceof Element && child.matches(`${ROOT_ROW} > .vlist-s`))
      ) {
        return NodeFilter.FILTER_REJECT;
      }
      if (
        child.parentElement?.classList.contains("vlist") &&
        child.parentElement.matches(ROOT_LIST)
      ) {
        return child.previousSibling ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
      }
      if (child instanceof HTMLElement && child.classList.contains("mtable")) {
        return NodeFilter.FILTER_ACCEPT;
      }
      if (
        child instanceof Text ||
        child.parentElement?.classList.contains("vlist") ||
        (child instanceof HTMLElement &&
          (child.matches(ROOT_BODY) ||
            (child.classList.contains("mspace") && Number.parseFloat(child.style.marginRight) > 0)))
      ) {
        for (
          let parent = child instanceof HTMLElement ? child : child.parentElement;
          parent && parent !== node;
          parent = parent.parentElement
        ) {
          if (parent.style.color) {
            if (isTransparentMarkdownMathColor(parent.style.color)) {
              if (child instanceof Text && !parent.closest(".rlap")) {
                append(" ");
              }
              return NodeFilter.FILTER_SKIP;
            }
            break;
          }
        }
        return NodeFilter.FILTER_ACCEPT;
      }
      return NodeFilter.FILTER_SKIP;
    });
    const mixed = entry.equationParts ? new Map<SearchTarget, NodeMatches>() : undefined;
    const equationRange =
      reveal && entry.equationParts && !equationReveal
        ? node.ownerDocument.createRange()
        : undefined;
    for (const { text, prefix, suffix } of entry.equationParts ?? []) {
      const part = phraseQueryPattern(text);
      if (part) {
        matchText(
          glyphs,
          new RegExp(
            (prefix ? "(?<=^\\s*)" : "") + part.source + (suffix ? "(?=\\s*$)" : ""),
            part.flags,
          ),
          equationRange,
          mixed,
        );
      }
    }
    const rendered =
      reveal && mixed?.size
        ? Array.from(mixed.values())
        : matchText(glyphs, pattern, matches.length === 1 ? reveal : undefined, mixed);
    if (rendered.length) {
      for (const part of rendered) {
        part.clip = part.clip ?? entry.clip;
        if (!reveal && part.node instanceof HTMLElement && part.node.matches(ROOT_BODY)) {
          const sign = radicalSign(part.node);
          if (sign) {
            part.node = sign;
            part.matches[0]!.to = sign.childNodes.length;
          } else {
            part.matches.length = 0;
          }
        }
      }
      if (reveal && mixed?.size) {
        if (equationRange && !equationRange.collapsed) {
          reveal.setStart(equationRange.startContainer, equationRange.startOffset);
          reveal.setEnd(equationRange.endContainer, equationRange.endOffset);
          equationReveal = [];
        }
        equationReveal?.push(...rendered);
      }
      return rendered;
    }
    if (matches.length === 1) {
      reveal?.selectNodeContents(node);
    }
    return entry;
  });
  return equationReveal ?? resolved;
}

export function createSearchHighlightMatcher(pattern: RegExp) {
  let pendingMatch: (() => void) | undefined;
  return {
    onNextMatch(callback: () => void) {
      pendingMatch = callback;
    },
    firstMatch(element: HTMLElement) {
      const content = readBlock(element);
      const projections = content.rendered ? [content, content.rendered] : [content];
      let first: FindMatch | null = null;
      let firstMeasured = false;
      for (const projection of projections) {
        const range = element.ownerDocument.createRange();
        const matches = matchesFor(projection, pattern, range, projection === content.rendered);
        const [match] = matches;
        const measured = match !== undefined;
        const clip = match?.clip ?? null;
        const glyphsWithinSourceMatch =
          projection === content.rendered &&
          clip?.matches(MATH_SCROLL_REGION) &&
          first?.range.isPointInRange(range.startContainer, range.startOffset) &&
          first.range.isPointInRange(range.endContainer, range.endOffset);
        if (
          !range.collapsed &&
          (!first ||
            (measured && !firstMeasured) ||
            (measured === firstMeasured &&
              (glyphsWithinSourceMatch ||
                range.compareBoundaryPoints(Range.START_TO_START, first.range) < 0)))
        ) {
          first = { range, clip };
          if (clip?.matches(MATH_SCROLL_REGION)) {
            if (content.rendered && matches.at(-1)?.clip !== clip) {
              first.mathClips = mathRevealRanges(matches);
            } else {
              first.inlineTarget = mathInlineTarget(matches, range);
            }
          }
          firstMeasured = measured;
        }
      }
      return first;
    },
    matchBlock(element: HTMLElement, previous?: HighlightBlockMatches): HighlightBlockMatches {
      const content = previous?.content ?? readBlock(element);
      const nodes = matchesFor(content, pattern);
      if (nodes.length && pendingMatch) {
        const notify = pendingMatch;
        pendingMatch = undefined;
        notify();
      }
      return { content, nodes };
    },
    visibleBounds: textViewportBounds,
  };
}
