import { revealMarkdownCodeBlockMatches } from "../../../components/markdown-code-blocks.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type {
  HighlightBlockMatches,
  HighlightViewport,
  HighlightPaneMatcher,
} from "./chat-search-highlight.types.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

const CHAT_SEARCH_HIGHLIGHT = "openclaw-chat-search";

type BlockHighlight = { ranges: Set<Range>; result?: HighlightBlockMatches };
type PaneHighlight = {
  matcher: HighlightPaneMatcher;
  blocks: Map<HTMLElement, BlockHighlight>;
  dirty: Set<HTMLElement>;
  queryChanged: boolean;
  geometryDirty: boolean;
  probe: Range;
  frame: number | null;
  disposed?: boolean;
};

let highlight: Highlight | undefined;

function publish(): void {
  const registry = CSS.highlights;
  if (highlight?.size) {
    if (registry.get(CHAT_SEARCH_HIGHLIGHT) !== highlight) {
      registry.set(CHAT_SEARCH_HIGHLIGHT, highlight);
    }
  } else {
    registry.delete(CHAT_SEARCH_HIGHLIGHT);
    highlight = undefined;
  }
}

function clearRanges(block: BlockHighlight): void {
  for (const range of block.ranges) {
    highlight?.delete(range);
  }
  block.ranges.clear();
}

function refresh(root: HTMLElement, pane: PaneHighlight): void {
  pane.frame = null;
  if (pane.disposed) {
    return;
  }
  const changed =
    pane.queryChanged || pane.geometryDirty ? pane.blocks.keys() : pane.dirty.values();
  const targets = Array.from(changed);
  for (const element of targets) {
    const block = pane.blocks.get(element);
    if (!block) {
      continue;
    }
    if (pane.queryChanged || !block.result) {
      clearRanges(block);
      block.result = pane.matcher.matchBlock(element, block.result);
      for (const entry of block.result.nodes) {
        for (
          let child: Node = entry.node;
          child !== root && child.parentElement;
          child = child.parentElement
        ) {
          const parent = child.parentElement;
          if (
            parent instanceof HTMLDetailsElement &&
            !parent.open &&
            child.nodeName !== "SUMMARY"
          ) {
            parent.open = true;
          }
        }
      }
      revealMarkdownCodeBlockMatches(new Set(block.result.nodes.map((entry) => entry.clip)));
    }
  }
  const viewport = root.getBoundingClientRect();
  const clips = new Map<Element, HighlightViewport>();
  for (const element of targets) {
    const block = pane.blocks.get(element);
    if (!block?.result?.nodes.length) {
      continue;
    }
    if (!block.ranges.size) {
      const box = element.getBoundingClientRect();
      if (box.height > 0 && (box.bottom <= viewport.top || box.top >= viewport.bottom)) {
        continue;
      }
    }
    for (const entry of block.result.nodes) {
      let visibleViewport: HighlightViewport = viewport;
      if (entry.clip) {
        let clip = clips.get(entry.clip);
        if (!clip) {
          const rect = entry.clip.getBoundingClientRect();
          clip = {
            left: Math.max(viewport.left, rect.left),
            top: Math.max(viewport.top, rect.top),
            right: Math.min(viewport.right, rect.right),
            bottom: Math.min(viewport.bottom, rect.bottom),
          };
          clips.set(entry.clip, clip);
        }
        visibleViewport = clip;
      }
      const visible = pane.matcher.visibleBounds(entry.node, pane.probe, visibleViewport);
      for (const match of entry.matches) {
        if (visible && match.to > visible[0] && match.from < visible[1]) {
          if (!match.range) {
            match.range = entry.node.ownerDocument.createRange();
            match.range.setStart(entry.node, match.from);
            match.range.setEnd(entry.node, match.to);
            block.ranges.add(match.range);
            highlight ??= new Highlight();
            highlight.add(match.range);
          }
        } else if (match.range) {
          highlight?.delete(match.range);
          block.ranges.delete(match.range);
          match.range = undefined;
        }
      }
    }
  }
  pane.queryChanged = false;
  pane.geometryDirty = false;
  pane.dirty.clear();
  publish();
}

function schedule(root: HTMLElement, pane: PaneHighlight): void {
  if (pane.frame === null) {
    pane.frame = requestAnimationFrame(() => refresh(root, pane));
  }
}

function attach(root: HTMLElement, pane: PaneHighlight, element: HTMLElement): void {
  if (
    !element.classList.contains("chat-text") ||
    !root.contains(element) ||
    element.parentElement?.closest(".chat-text") ||
    pane.blocks.has(element)
  ) {
    return;
  }
  pane.blocks.set(element, { ranges: new Set() });
  pane.dirty.add(element);
  schedule(root, pane);
}

function detach(pane: PaneHighlight, element: HTMLElement): void {
  const block = pane.blocks.get(element);
  if (block) {
    clearRanges(block);
    pane.blocks.delete(element);
    pane.dirty.delete(element);
  }
}

function visitElements(node: Node, visit: (element: HTMLElement) => void): void {
  if (node instanceof HTMLElement) {
    visit(node);
  }
  const walker = node.ownerDocument?.createTreeWalker(node, NodeFilter.SHOW_ELEMENT);
  while (walker?.nextNode()) {
    if (walker.currentNode instanceof HTMLElement) {
      visit(walker.currentNode);
    }
  }
}

export function createHighlightPane(
  root: HTMLElement,
  textBlocks: ReadonlySet<HTMLElement>,
  matcher: HighlightPaneMatcher,
) {
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      pane.geometryDirty = true;
      if (
        record.type === "attributes" &&
        record.attributeName !== "class" &&
        record.attributeName !== "aria-hidden"
      ) {
        continue;
      }
      let parent = record.target instanceof Element ? record.target : record.target.parentElement;
      while (parent && parent !== root) {
        const block = parent instanceof HTMLElement ? pane.blocks.get(parent) : undefined;
        if (block && parent instanceof HTMLElement) {
          block.result = undefined;
          pane.dirty.add(parent);
          break;
        }
        parent = parent.parentElement;
      }
      for (const removed of record.removedNodes) {
        visitElements(removed, (element) => detach(pane, element));
      }
      for (const added of record.addedNodes) {
        visitElements(added, (element) => {
          if (textBlocks.has(element)) {
            attach(root, pane, element);
          }
        });
      }
    }
    if (pane.geometryDirty || pane.dirty.size) {
      schedule(root, pane);
    }
    publish();
  });
  const pane: PaneHighlight = {
    matcher,
    blocks: new Map(),
    dirty: new Set(),
    queryChanged: true,
    geometryDirty: true,
    probe: root.ownerDocument.createRange(),
    frame: null,
  };
  const stopScroll = subscribeTranscriptScroll(root, (event) => {
    if (event.type === "offset" || event.type === "resize") {
      pane.geometryDirty = true;
      schedule(root, pane);
    }
  });
  const nestedScroll = (event: Event) => {
    if (event.target !== root) {
      pane.geometryDirty = true;
      schedule(root, pane);
    }
  };
  const stopNestedScroll = listen(root, "scroll", nestedScroll, true);
  const fontsChanged = () => {
    pane.geometryDirty = true;
    schedule(root, pane);
  };
  const stopFonts = listen(root.ownerDocument.fonts, "loadingdone", fontsChanged);
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "open", "aria-hidden"],
  });
  for (const element of textBlocks) {
    attach(root, pane, element);
  }
  schedule(root, pane);
  return {
    attach(element: HTMLElement) {
      attach(root, pane, element);
    },
    detach(element: HTMLElement) {
      detach(pane, element);
      publish();
    },
    update(next: HighlightPaneMatcher) {
      if (pane.matcher !== next) {
        pane.matcher = next;
        pane.queryChanged = true;
        schedule(root, pane);
      }
    },
    dispose() {
      pane.disposed = true;
      observer.disconnect();
      stopScroll();
      stopNestedScroll();
      stopFonts();
      if (pane.frame !== null) {
        cancelAnimationFrame(pane.frame);
      }
      for (const block of pane.blocks.values()) {
        clearRanges(block);
      }
      publish();
    },
  };
}
