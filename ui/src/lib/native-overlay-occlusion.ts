import type { NativeBrowserCutout } from "../app/native-browser-bridge.ts";
import {
  hasNativeBrowserBridge,
  supportsNativeBrowserCutouts,
} from "../app/native-browser-host.ts";
import { listen } from "./reactive/listener.ts";

type SurfaceElements = () => Iterable<Element>;
export type NativeOverlayOcclusion = "live" | "hidden" | "backdrop" | "hidden-backdrop";
const surfaces = new Set<SurfaceElements>();
const listeners = new Set<() => void>();
const cutoutSurfaces = new Set<SurfaceElements>();
let lastCutouts = "[]";
const CUTOUT_LIMIT = 64;
let activeOverlays = 0;
let activeBackdrops = 0;
let frame: number | null = null;

function notify() {
  listeners.forEach((listener) => listener());
  syncCutouts();
}

function trackSurfaceLayout() {
  if ((surfaces.size === 0 && cutoutSurfaces.size === 0) || listeners.size === 0) {
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    return;
  }
  if (frame === null) {
    frame = requestAnimationFrame(() => {
      frame = null;
      notify();
      trackSurfaceLayout();
    });
  }
}

function syncCutouts() {
  const hasSurfaces = listeners.size > 0 && cutoutSurfaces.size > 0;
  if (!hasSurfaces && lastCutouts === "[]") {
    return;
  }
  const cutouts: NativeBrowserCutout[] = [];
  if (hasSurfaces) {
    collect: for (const elements of cutoutSurfaces) {
      for (const element of elements()) {
        if (!(element instanceof HTMLElement) || !element.isConnected) {
          continue;
        }
        const { x, y, width, height } = element.getBoundingClientRect();
        if (width <= 0 || height <= 0) {
          continue;
        }
        const style = getComputedStyle(element);
        if (style.visibility === "hidden" || style.opacity === "0") {
          continue;
        }
        const scale = Math.min(
          width / Math.max(1, element.offsetWidth),
          height / Math.max(1, element.offsetHeight),
        );
        const radius = (Number.parseFloat(style.borderTopLeftRadius) || 0) * scale;
        cutouts.push({ x, y, width, height, radius: Math.min(radius, width / 2, height / 2) });
        if (cutouts.length === CUTOUT_LIMIT) {
          break collect;
        }
      }
    }
  }
  const key = JSON.stringify(cutouts);
  if (key !== lastCutouts) {
    lastCutouts = key;
    void import("../app/native-browser-bridge.ts").then(({ postNativeBrowserMessage }) => {
      if (lastCutouts === key) {
        void postNativeBrowserMessage({ type: "overlay-cutouts", cutouts });
      }
    });
  }
}

export function acquireNativeOverlayCutouts(elements: SurfaceElements): () => void {
  if (!supportsNativeBrowserCutouts()) {
    return () => {};
  }
  cutoutSurfaces.add(elements);
  syncCutouts();
  trackSurfaceLayout();
  return () => {
    if (cutoutSurfaces.delete(elements)) {
      syncCutouts();
      trackSurfaceLayout();
    }
  };
}

function overlapsSurface(bounds: DOMRectReadOnly): boolean {
  for (const elements of surfaces) {
    for (const element of elements()) {
      if (!element.isConnected) {
        continue;
      }
      const rect = element.getBoundingClientRect();
      if (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.left < bounds.right &&
        rect.right > bounds.left &&
        rect.top < bounds.bottom &&
        rect.bottom > bounds.top
      ) {
        return true;
      }
    }
  }
  return false;
}

export function acquireNativeOverlayOcclusion(preserveBackdrop = false): () => void {
  if (!hasNativeBrowserBridge()) {
    return () => {};
  }
  activeOverlays += 1;
  activeBackdrops += Number(preserveBackdrop);
  notify();
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    activeOverlays -= 1;
    activeBackdrops -= Number(preserveBackdrop);
    notify();
  };
}

export function subscribeNativeOverlayOcclusion(
  listener: (occlusion: NativeOverlayOcclusion) => void,
  getBounds: () => DOMRectReadOnly | null,
): () => void {
  if (!hasNativeBrowserBridge()) {
    listener("live");
    return () => {};
  }
  let previous: NativeOverlayOcclusion | undefined;
  const update = () => {
    const bounds = activeOverlays === 0 ? getBounds() : null;
    const occlusion =
      activeBackdrops > 0
        ? activeOverlays > activeBackdrops
          ? "hidden-backdrop"
          : "backdrop"
        : activeOverlays > 0 ||
            (bounds && bounds.width > 0 && bounds.height > 0 && overlapsSurface(bounds))
          ? "hidden"
          : "live";
    if (occlusion !== previous) {
      previous = occlusion;
      listener(occlusion);
    }
  };
  listeners.add(update);
  update();
  syncCutouts();
  trackSurfaceLayout();
  return () => {
    listeners.delete(update);
    syncCutouts();
    trackSurfaceLayout();
  };
}

const occludingSurfaces = new WeakSet<HTMLElement>();

export function acquireNativeOverlaySurface(element: HTMLElement): () => void {
  if (!hasNativeBrowserBridge()) {
    return () => {};
  }
  const elements = () => [element];
  surfaces.add(elements);
  notify();
  trackSurfaceLayout();
  return () => {
    if (surfaces.delete(elements)) {
      notify();
      trackSurfaceLayout();
    }
  };
}

export function occludeNativeBrowserSurface(element: HTMLElement, elements: SurfaceElements) {
  if (!hasNativeBrowserBridge() || !element.isConnected || occludingSurfaces.has(element)) {
    return;
  }
  surfaces.add(elements);
  trackSurfaceLayout();
  const observer = new MutationObserver(() => {
    if (!element.isConnected) {
      cleanup();
    }
  });
  const onClose = (event: ToggleEvent) => {
    if (event.target === element && event.newState === "closed") {
      cleanup();
    }
  };
  const cleanup = () => {
    observer.disconnect();
    stopClose();
    occludingSurfaces.delete(element);
    surfaces.delete(elements);
    notify();
    trackSurfaceLayout();
  };
  occludingSurfaces.add(element);
  const stopClose = listen(element, "toggle", onClose);
  let root = element.getRootNode();
  observer.observe(root, { childList: true, subtree: true });
  while (root instanceof ShadowRoot) {
    root = root.host.getRootNode();
    observer.observe(root, { childList: true, subtree: true });
  }
}
