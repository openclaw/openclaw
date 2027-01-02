export function openClawIdLoaderController(): ServiceWorker | null {
  const controller = globalThis.navigator?.serviceWorker?.controller;
  if (!controller) {
    return null;
  }
  try {
    return new URL(controller.scriptURL).pathname === "/_loader/sw.js" ? controller : null;
  } catch {
    return null;
  }
}
