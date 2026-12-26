import {
  revealInlineInScrollRegion,
  revealInScrollRegion,
} from "../../../components/scroll-state.ts";

const FOUND_HIGHLIGHT = "openclaw-chat-found";
let foundHighlight: Highlight | undefined;

export function revealClippedSearchMatch(range: Range, clip: Element | null): void {
  let current = clip;
  while (current) {
    revealInlineInScrollRegion(current, range);
    if (current instanceof HTMLElement && current.scrollHeight > current.clientHeight) {
      revealInScrollRegion(current, range);
    }
    current = current.parentElement?.closest(".markdown-table__viewport") ?? null;
  }
}

export function markFoundSearchRange(range: Range): () => void {
  if (typeof Highlight === "undefined" || !CSS.highlights) {
    return () => {};
  }
  foundHighlight ??= new Highlight();
  const owner = foundHighlight;
  owner.add(range);
  CSS.highlights.set(FOUND_HIGHLIGHT, owner);
  return () => {
    owner.delete(range);
    if (!owner.size) {
      if (CSS.highlights.get(FOUND_HIGHLIGHT) === owner) {
        CSS.highlights.delete(FOUND_HIGHLIGHT);
      }
      if (foundHighlight === owner) {
        foundHighlight = undefined;
      }
    }
  };
}
