import { insert, type JSX } from "@solidjs/web";
import { createRoot, createSignal, runWithOwner, type Signal, type SignalOptions } from "solid-js";

function withDetachedOwner<T>(initialize: () => T): T {
  return runWithOwner(null, initialize);
}

export function createDetachedRoot<T>(initialize: (dispose: () => void) => T): T {
  return withDetachedOwner(() => createRoot(initialize));
}

/** Host signals outlive transient readers without retaining their reactive owners. */
export function createDetachedSignal<T>(
  value: Exclude<T, Function>,
  options?: SignalOptions<T>,
): Signal<T> {
  return withDetachedOwner(() => createSignal<T>(value, options));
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
