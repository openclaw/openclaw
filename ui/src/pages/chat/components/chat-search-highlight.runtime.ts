import { revealMarkdownCodeBlockMatches } from "../../../components/markdown-code-blocks.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type {
  HighlightBlockMatches,
  HighlightViewport,
  SearchHighlightMatcher,
} from "./chat-search-highlight-matcher.ts";
import { panes, textBlocks } from "./chat-search-highlight.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";

const CHAT_SEARCH_HIGHLIGHT = "openclaw-chat-search";

type BlockHighlight = { ranges: Set<Range>; result?: HighlightBlockMatches };
export type PaneHighlight = {
  attach: (element: HTMLElement) => void;
  detach: (element: HTMLElement) => void;
  release: () => void;
  matcher: SearchHighlightMatcher;
  blocks: Map<HTMLElement, BlockHighlight>;
  dirty: Set<HTMLElement>;
  queryChanged: boolean;
  geometryDirty: boolean;
  stopGeometry?: () => void;
  observer: MutationObserver;
  probe: Range;
  frame: number | null;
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
  if (panes.get(root) !== pane) {
    return;
  }
  const viewport = root.getBoundingClientRect();
  const clips = new Map<Element, HighlightViewport>();
  const changed =
    pane.queryChanged || pane.geometryDirty ? pane.blocks.keys() : pane.dirty.values();
  for (const element of changed) {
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
          child !== element && child.parentElement;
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

export function watchHighlights(root: HTMLElement, matcher: SearchHighlightMatcher): void {
  let pane = panes.get(root);
  if (!pane) {
    const observer = new MutationObserver((records) => {
      const current = panes.get(root);
      if (!current) {
        return;
      }
      current.geometryDirty = true;
      let membershipChanged = false;
      const moved = new Set<Node>();
      for (const record of records) {
        if (
          record.type === "attributes" &&
          record.attributeName !== "class" &&
          record.attributeName !== "aria-hidden"
        ) {
          continue;
        }
        let parent = record.target instanceof Element ? record.target : record.target.parentElement;
        while (parent && parent !== root) {
          const block = parent instanceof HTMLElement ? current.blocks.get(parent) : undefined;
          if (block) {
            block.result = undefined;
            break;
          }
          parent = parent.parentElement;
        }
        membershipChanged ||= record.type === "childList";
        for (const node of record.removedNodes) {
          if (node instanceof Element && root.contains(node)) {
            moved.add(node);
          }
        }
      }
      if (membershipChanged) {
        for (const [element, block] of current.blocks) {
          if (!root.contains(element) || element.parentElement?.closest(".chat-text")) {
            detach(current, element);
          } else if (moved.size) {
            for (let node: Node | null = element; node && node !== root; node = node.parentNode) {
              if (moved.has(node)) {
                block.result = undefined;
                break;
              }
            }
          }
        }
        for (const element of textBlocks) {
          if (!current.blocks.has(element)) {
            attach(root, current, element);
          }
        }
      }
      if (membershipChanged && current.queryChanged) {
        if (current.frame !== null) {
          cancelAnimationFrame(current.frame);
        }
        refresh(root, current);
        return;
      }
      schedule(root, current);
      publish();
    });
    const created: PaneHighlight = {
      attach: (element) => attach(root, created, element),
      detach: (element) => {
        detach(created, element);
        publish();
      },
      release: () => releaseChatSearchHighlight(root, created),
      matcher,
      blocks: new Map(),
      dirty: new Set(),
      queryChanged: true,
      geometryDirty: true,
      observer,
      probe: root.ownerDocument.createRange(),
      frame: null,
    };
    pane = created;
    panes.set(root, pane);
    const stopScroll = subscribeTranscriptScroll(root, (event) => {
      const current = panes.get(root);
      if (current && (event.type === "offset" || event.type === "resize")) {
        current.geometryDirty = true;
        schedule(root, current);
      }
    });
    const nestedScroll = (event: Event) => {
      const current = panes.get(root);
      if (current && event.target !== root) {
        current.geometryDirty = true;
        schedule(root, current);
      }
    };
    const stopNestedScroll = listen(root, "scroll", nestedScroll, true);
    const fontsChanged = () => {
      const current = panes.get(root);
      if (current) {
        current.geometryDirty = true;
        schedule(root, current);
      }
    };
    const stopFonts = listen(root.ownerDocument.fonts, "loadingdone", fontsChanged);
    pane.stopGeometry = () => {
      stopScroll();
      stopNestedScroll();
      stopFonts();
    };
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
  } else if (pane.matcher === matcher) {
    return;
  } else {
    pane.matcher = matcher;
    pane.queryChanged = true;
  }
  schedule(root, pane);
}

function releaseChatSearchHighlight(root: HTMLElement, pane: PaneHighlight): void {
  pane.observer.disconnect();
  pane.stopGeometry?.();
  if (pane.frame !== null) {
    cancelAnimationFrame(pane.frame);
  }
  for (const block of pane.blocks.values()) {
    clearRanges(block);
  }
  panes.delete(root);
  publish();
}
