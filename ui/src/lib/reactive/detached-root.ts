import { insert, type JSX } from "@solidjs/web";
import { createRoot, runWithOwner } from "solid-js";

export function createDetachedRoot<T>(initialize: (dispose: () => void) => T): T {
  return runWithOwner(null, () => createRoot(initialize));
}

export function renderSolidSnapshot(view: () => JSX.Element): DocumentFragment {
  return createDetachedRoot((dispose) => {
    const host = document.createElement("div");
    try {
      insert(host, view());
      const snapshot = document.createDocumentFragment();
      for (const child of host.childNodes) {
        snapshot.append(child.cloneNode(true));
      }
      return snapshot;
    } finally {
      dispose();
    }
  });
}
