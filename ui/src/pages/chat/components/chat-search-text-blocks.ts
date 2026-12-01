const blocks = new Set<HTMLElement>();
type BlockObserver = {
  add: (element: HTMLElement) => void;
  remove: (element: HTMLElement) => void;
};
const observers = new Set<BlockObserver>();

export function isChatSearchTextBlock(element: HTMLElement): boolean {
  return blocks.has(element);
}

/** Refs register even while search is closed. An active pane receives existing and new blocks. */
export function observeChatSearchTextBlocks(observer: BlockObserver): () => void {
  observers.add(observer);
  for (const element of blocks) {
    observer.add(element);
  }
  return () => {
    observers.delete(observer);
  };
}

export function registerChatSearchTextBlock(element: HTMLElement): () => void {
  blocks.add(element);
  for (const observer of observers) {
    observer.add(element);
  }
  return () => {
    blocks.delete(element);
    for (const observer of observers) {
      observer.remove(element);
    }
  };
}
