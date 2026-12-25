import type { createHighlightPane } from "./chat-search-highlight-pane.ts";
import type { TranscriptSearchState } from "./chat-transcript-search-state.ts";

type HighlightPane = ReturnType<typeof createHighlightPane>;
const panes = new Set<HighlightPane>();
const textBlocks = new Set<HTMLElement>();

export function registerChatSearchTextBlock(element: HTMLElement): () => void {
  textBlocks.add(element);
  for (const pane of panes) {
    pane.attach(element);
  }
  return () => {
    textBlocks.delete(element);
    for (const pane of panes) {
      pane.detach(element);
    }
  };
}

export function watchChatSearchHighlight(
  root: HTMLElement,
  search: Pick<TranscriptSearchState, "snapshot" | "subscribe">,
): () => void {
  let pane: HighlightPane | undefined;
  const release = () => {
    if (pane) {
      panes.delete(pane);
      pane.dispose();
      pane = undefined;
    }
  };
  const sync = () => {
    const { open, highlightMatcher } = search.snapshot;
    if (!open || !highlightMatcher) {
      release();
    } else if (pane) {
      pane.update(highlightMatcher);
    } else {
      pane = highlightMatcher.createPane(root, textBlocks);
      panes.add(pane);
    }
  };
  sync();
  const unsubscribe = search.subscribe(sync);
  return () => {
    unsubscribe();
    release();
  };
}
