import { createSharedEventObserver } from "./listener.ts";

export const observeDocumentScroll: (doc: Document, callback: () => void) => () => void =
  createSharedEventObserver("scroll", true);
