import { revealMarkdownCodeBlockMatches } from "../../../components/markdown-code-blocks.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import type {
  HighlightBlockMatches,
  HighlightViewport,
  SearchHighlightMatcher,
} from "./chat-search-highlight-matcher.ts";
import { subscribeTranscriptScroll } from "./chat-transcript-scroll-events.ts";
import type { TranscriptSearchState } from "./chat-transcript-search-state.ts";

/** CSS name shared by the independent pane owners. */
const CHAT_SEARCH_HIGHLIGHT = "openclaw-chat-search";

type BlockHighlight = { ranges: Set<Range>; result?: HighlightBlockMatches };
type PaneHighlight = {
  matcher: SearchHighlightMatcher;
  blocks: Map<HTMLElement, BlockHighlight>;
  dirty: Set<HTMLElement>;
  autoExpanded: Set<HTMLElement>;
  queryChanged: boolean;
  geometryDirty: boolean;
  stopGeometry?: () => void;
  observer: MutationObserver;
  probe: Range;
  frame: number | null;
};

const panes = new Map<HTMLElement, PaneHighlight>();
// Ref ownership outlives search; derived text and ranges exist only in active panes.
const textBlocks = new Set<HTMLElement>();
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

function revealCollapsedCodeBlock(clip: Element, autoExpanded: Set<HTMLElement>): boolean {
  const wrapper = clip.closest<HTMLElement>(".code-block-wrapper.is-collapsible");
  if (!wrapper || wrapper.classList.contains("is-expanded")) {
    return false;
  }
  wrapper.classList.add("is-expanded");
  wrapper
    .querySelector<HTMLButtonElement>(".code-block-expand")
    ?.setAttribute("aria-expanded", "true");
  autoExpanded.add(wrapper);
  return true;
}

function restoreAutoExpandedCodeBlocks(
  autoExpanded: Set<HTMLElement>,
  keep?: ReadonlySet<HTMLElement>,
): void {
  for (const wrapper of autoExpanded) {
    if (keep?.has(wrapper)) {
      continue;
    }
    wrapper.classList.remove("is-expanded");
    wrapper
      .querySelector<HTMLButtonElement>(".code-block-expand")
      ?.setAttribute("aria-expanded", "false");
    autoExpanded.delete(wrapper);
  }
}

function measureClip(
  clipElement: Element,
  viewport: HighlightViewport,
  clips: Map<Element, HighlightViewport>,
): HighlightViewport {
  let clip = clips.get(clipElement);
  if (!clip) {
    const rect = clipElement.getBoundingClientRect();
    clip = {
      left: Math.max(viewport.left, rect.left),
      top: Math.max(viewport.top, rect.top),
      right: Math.min(viewport.right, rect.right),
      bottom: Math.min(viewport.bottom, rect.bottom),
    };
    clips.set(clipElement, clip);
  }
  return clip;
}

function refresh(root: HTMLElement, pane: PaneHighlight): void {
  pane.frame = null;
  if (panes.get(root) !== pane) {
    return;
  }
  const viewport = root.getBoundingClientRect();
  const clips = new Map<Element, HighlightViewport>();
  const matchedWrappers = pane.queryChanged ? new Set<HTMLElement>() : undefined;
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
      let visibleViewport: HighlightViewport = entry.clip
        ? measureClip(entry.clip, viewport, clips)
        : viewport;
      let visible = pane.matcher.visibleBounds(entry.node, pane.probe, visibleViewport);
      if (entry.clip) {
        const hasClippedMatch = entry.matches.some(
          (match) => !(visible && match.to > visible[0] && match.from < visible[1]),
        );
        if (hasClippedMatch && revealCollapsedCodeBlock(entry.clip, pane.autoExpanded)) {
          clips.delete(entry.clip);
          visibleViewport = measureClip(entry.clip, viewport, clips);
          visible = pane.matcher.visibleBounds(entry.node, pane.probe, visibleViewport);
        }
        if (matchedWrappers) {
          const wrapper = entry.clip.closest<HTMLElement>(".code-block-wrapper.is-collapsible");
          if (wrapper) {
            matchedWrappers.add(wrapper);
          }
        }
      }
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
  if (matchedWrappers) {
    restoreAutoExpandedCodeBlocks(pane.autoExpanded, matchedWrappers);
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

/** Adds a rendered transcript text block until its existing ref owner releases it. */
export function registerChatSearchTextBlock(element: HTMLElement): () => void {
  textBlocks.add(element);
  for (const [root, pane] of panes) {
    attach(root, pane, element);
  }
  return () => {
    textBlocks.delete(element);
    if (panes.size) {
      for (const pane of panes.values()) {
        detach(pane, element);
      }
      publish();
    }
  };
}

/** Tracks only mutations to registered text blocks while this pane is searching. */
function syncChatSearchHighlight(
  root: HTMLElement,
  matcher: SearchHighlightMatcher | undefined,
): void {
  if (!matcher) {
    releaseChatSearchHighlight(root);
    return;
  }
  let pane = panes.get(root);
  if (!pane) {
    const observer = new MutationObserver((records) => {
      const current = panes.get(root);
      if (!current) {
        return;
      }
      for (const record of records) {
        current.geometryDirty = true;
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
          if (block && parent instanceof HTMLElement) {
            block.result = undefined;
            current.dirty.add(parent);
            break;
          }
          parent = parent.parentElement;
        }
        for (const removed of record.removedNodes) {
          visitElements(removed, (element) => detach(current, element));
        }
        for (const added of record.addedNodes) {
          visitElements(added, (element) => {
            if (textBlocks.has(element)) {
              attach(root, current, element);
            }
          });
        }
      }
      if (current.geometryDirty || current.dirty.size) {
        schedule(root, current);
      }
      publish();
    });
    pane = {
      matcher,
      blocks: new Map(),
      dirty: new Set(),
      autoExpanded: new Set(),
      queryChanged: true,
      geometryDirty: true,
      observer,
      probe: root.ownerDocument.createRange(),
      frame: null,
    };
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

function releaseChatSearchHighlight(root: HTMLElement): void {
  const pane = panes.get(root);
  if (!pane) {
    return;
  }
  pane.observer.disconnect();
  pane.stopGeometry?.();
  if (pane.frame !== null) {
    cancelAnimationFrame(pane.frame);
  }
  for (const block of pane.blocks.values()) {
    clearRanges(block);
  }
  restoreAutoExpandedCodeBlocks(pane.autoExpanded);
  panes.delete(root);
  publish();
}

export function watchChatSearchHighlight(
  root: HTMLElement,
  search: Pick<TranscriptSearchState, "snapshot" | "subscribe">,
): () => void {
  const sync = () =>
    syncChatSearchHighlight(
      root,
      search.snapshot.open ? search.snapshot.highlightMatcher : undefined,
    );
  sync();
  const unsubscribe = search.subscribe(sync);
  return () => {
    unsubscribe();
    releaseChatSearchHighlight(root);
  };
}
