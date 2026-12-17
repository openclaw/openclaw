import { onTestFinished, vi } from "vitest";

export function installResizeObserverStub() {
  if (typeof ResizeObserver !== "undefined") {
    return;
  }
  stubResizeObserver();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

export function stubResizeObserver() {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

export function stubTargetRetainingObserver(name: "ResizeObserver" | "IntersectionObserver") {
  vi.stubGlobal(
    name,
    class {
      private readonly targets = new Set<Element>();
      observe(target: Element) {
        this.targets.add(target);
      }
      unobserve(target: Element) {
        this.targets.delete(target);
      }
      disconnect() {
        this.targets.clear();
      }
    },
  );
}
