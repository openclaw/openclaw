import type { PaneHighlight } from "./chat-search-highlight.runtime.ts";
import type { TranscriptSearchState } from "./chat-transcript-search-state.ts";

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
  search: Pick<TranscriptSearchState, "snapshot" | "subscribe">,
): () => void {
  const sync = () => {
    const matcher = search.snapshot.open ? search.snapshot.highlightMatcher : undefined;
    if (matcher) {
      matcher.watch(root);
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
