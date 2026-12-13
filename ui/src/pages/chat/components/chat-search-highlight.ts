import type {
  HighlightBlockMatches,
  SearchHighlightMatcher,
} from "./chat-search-highlight-matcher.ts";

export type BlockHighlight = { ranges: Set<Range>; result?: HighlightBlockMatches };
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

export const panes = new Map<HTMLElement, PaneHighlight>();
export const textBlocks = new Set<HTMLElement>();

export function registerChatSearchTextBlock(element: HTMLElement): () => void {
  textBlocks.add(element);
  for (const pane of panes.values()) {
    pane.attach(element);
  }
  return () => {
    textBlocks.delete(element);
    for (const pane of panes.values()) {
      pane.detach(element);
    }
  };
}

export function watchChatSearchHighlight(
  root: HTMLElement,
  search: {
    readonly snapshot: { open: boolean; watchHighlights?: (root: HTMLElement) => void };
    subscribe: (listener: () => void) => () => void;
  },
): () => void {
  const sync = () => {
    const { open, watchHighlights } = search.snapshot;
    if (open && watchHighlights) {
      watchHighlights(root);
    } else {
      panes.get(root)?.release();
    }
  };
  sync();
  const unsubscribe = search.subscribe(sync);
  return () => {
    unsubscribe();
    panes.get(root)?.release();
  };
}
