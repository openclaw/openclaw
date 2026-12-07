import { getRenderedMarkdownMathSource } from "../../../components/markdown-math-element.ts";

type SearchTarget = Text | HTMLElement;
type BlockText = {
  text: string;
  nodes: SearchTarget[];
  starts: number[];
  ends: number[];
  source?: BlockText;
};
export type HighlightViewport = Pick<DOMRect, "top" | "right" | "bottom" | "left">;
type Match = { from: number; to: number; range?: Range };
type NodeMatches = { node: SearchTarget; matches: Match[]; clip: Element | null };
export type HighlightBlockMatches = { content: BlockText; nodes: NodeMatches[] };

// Adjacent block elements need the same phrase separator as the Markdown projection.
const BLOCK_SELECTOR =
  "address, blockquote, dd, details, div, dl, dt, h1, h2, h3, h4, h5, h6, li, ol, p, pre, summary, table, td, th, tr, ul";
const IMAGE_SELECTOR = "img.markdown-inline-image, .markdown-inline-image-button";
const IMAGE_BARRIER = "￼";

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

function readBlock(
  container: HTMLElement,
  acceptNode = readableNode,
  mathSource = false,
): BlockText {
  const walker = container.ownerDocument.createTreeWalker(
    container,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    { acceptNode },
  );
  const nodes: SearchTarget[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  const parts: string[] = [];
  let length = 0;
  let hasMath = false;
  let block: Element | null | undefined;
  const append = (text: string) => {
    parts.push(text);
    length += text.length;
  };
  while (walker.nextNode()) {
    const node = walker.currentNode;
    let target: SearchTarget;
    let text: string;
    const math = getRenderedMarkdownMathSource(node);
    if (node instanceof Text) {
      target = node;
      text = node.data;
    } else if (math && node instanceof HTMLElement) {
      hasMath = true;
      target = node;
      text = mathSource ? math.source : readMathGlyphs(node).text;
    } else {
      append(node instanceof Element && node.localName === "br" ? "\n" : IMAGE_BARRIER);
      continue;
    }
    const nodeBlock = node.parentElement?.closest(BLOCK_SELECTOR);
    if (block !== undefined && nodeBlock !== block) {
      append("\n");
    }
    block = nodeBlock;
    nodes.push(target);
    starts.push(length);
    append(text);
    ends.push(length);
  }
  return {
    text: parts.join(""),
    nodes,
    starts,
    ends,
    source: hasMath && !mathSource ? readBlock(container, acceptNode, true) : undefined,
  };
}

function readMathGlyphs(node: HTMLElement): BlockText {
  // Match visible text, not the duplicate accessibility MathML.
  return readBlock(node, (child) => {
    if (child instanceof Text) {
      return NodeFilter.FILTER_ACCEPT;
    }
    return child.nodeName === "math" ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
  });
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

function matchText(content: BlockText, pattern: RegExp, reveal?: Range): NodeMatches[] {
  const { text, nodes, starts, ends } = content;
  const normalized = text.normalize("NFC");
  // Normalize across inline nodes, then translate only matched boundaries back
  // to their original graphemes. Scrolling reuses the resulting node offsets.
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
  const matched = new Map<SearchTarget, NodeMatches>();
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
          clip:
            node.parentElement?.closest(
              ".code-block-viewport, .code-block-json-tree, .markdown-table__viewport, .markdown-math-inline-group",
            ) ?? (node instanceof HTMLElement && node.dataset.display === "true" ? node : null),
        };
        matched.set(node, entry);
      }
      if (node instanceof Text) {
        entry.matches.push({ from, to });
      } else if (!entry.matches.length) {
        entry.matches.push({ from: 0, to: node.childNodes.length });
      }
    }
    if (reveal && matched.size) {
      const occurrence = [...matched.values()];
      const firstPart = occurrence[0]!;
      const lastPart = occurrence.at(-1)!;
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

export type SearchHighlightMatcher = ReturnType<typeof createSearchHighlightMatcher>;

function matchesFor(content: BlockText, pattern: RegExp, reveal?: Range): NodeMatches[] {
  const matches = matchText(content, pattern, reveal);
  // A phrase spanning math and prose already has its outer endpoints.
  if (reveal && matches.length !== 1) {
    return matches;
  }
  return matches.flatMap((entry) => {
    const { node } = entry;
    if (!(node instanceof HTMLElement)) {
      return entry;
    }
    const glyphs = readMathGlyphs(node);
    const rendered = matchText(glyphs, pattern, reveal);
    if (rendered.length) {
      for (const part of rendered) {
        part.clip = entry.clip ?? part.clip;
      }
      return rendered;
    }
    // TeX commands need not have a literal counterpart on screen.
    reveal?.selectNodeContents(node);
    return entry;
  });
}

export function createSearchHighlightMatcher(pattern: RegExp) {
  let pendingMatch: (() => void) | undefined;
  return {
    onNextMatch(callback: () => void) {
      pendingMatch = callback;
    },
    firstMatch(element: HTMLElement) {
      const content = readBlock(element);
      let range = element.ownerDocument.createRange();
      let [first] = matchesFor(content, pattern, range);
      if (content.source) {
        const sourceRange = element.ownerDocument.createRange();
        const [sourceFirst] = matchesFor(content.source, pattern, sourceRange);
        if (
          !sourceRange.collapsed &&
          (range.collapsed || sourceRange.compareBoundaryPoints(Range.START_TO_START, range) < 0)
        ) {
          range = sourceRange;
          first = sourceFirst;
        }
      }
      // Keep an unmeasurable match for the transcript's layout retry.
      return range.collapsed ? null : { range, clip: first?.clip ?? null };
    },
    matchBlock(element: HTMLElement, previous?: HighlightBlockMatches): HighlightBlockMatches {
      const content = previous?.content ?? readBlock(element);
      const nodes = matchesFor(content, pattern);
      if (content.source) {
        const byNode = new Map(nodes.map((entry) => [entry.node, entry]));
        for (const entry of matchesFor(content.source, pattern)) {
          if (
            entry.node instanceof HTMLElement &&
            nodes.some((rendered) => entry.node.contains(rendered.node))
          ) {
            continue;
          }
          const existing = byNode.get(entry.node);
          if (existing) {
            for (const match of entry.matches) {
              if (
                !existing.matches.some((part) => part.from === match.from && part.to === match.to)
              ) {
                existing.matches.push(match);
              }
            }
          } else {
            nodes.push(entry);
          }
        }
      }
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
