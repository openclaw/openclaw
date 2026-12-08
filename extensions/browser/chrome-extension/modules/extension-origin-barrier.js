export function isOwnExtensionUrl(value) {
  if (typeof value !== "string") {
    return false;
  }
  try {
    const url = new URL(value);
    const own = new URL(chrome.runtime.getURL(""));
    return url.protocol === own.protocol && url.host === own.host;
  } catch {
    return false;
  }
}

function isOwnExtensionStorageOrigin(value) {
  if (isOwnExtensionUrl(value)) {
    return true;
  }
  try {
    const url = new URL(value);
    // Chromium's Storage origin parser unwraps these schemes once.
    return (
      (url.protocol === "blob:" || url.protocol === "filesystem:") &&
      isOwnExtensionUrl(url.href.slice(url.protocol.length))
    );
  } catch {
    return false;
  }
}

/** Keep remote commands from disabling the extension's resource boundary. */
export function assertExtensionOriginCommand(method, params) {
  if (method === "Network.setBypassServiceWorker" && params?.bypass === true) {
    throw new Error(
      "Service-worker bypass is unavailable on extension-relay tabs; use a managed browser profile when bypass is required",
    );
  }
  if (method === "Target.sendMessageToTarget") {
    throw new Error("Use the relay child session instead of a native Target message");
  }
  if (
    (method === "Storage.clearDataForOrigin" && isOwnExtensionStorageOrigin(params?.origin)) ||
    (method === "Storage.clearDataForStorageKey" && isOwnExtensionUrl(params?.storageKey))
  ) {
    const types = new Set(
      String(params?.storageTypes ?? "")
        .split(",")
        .map((type) => type.trim()),
    );
    if (types.has("all") || types.has("service_workers")) {
      throw new Error("Cannot remove the browser relay's extension service worker");
    }
  }
}

/** Serve privileged extension documents only after their native debugger retires. */
export function registerExtensionOriginBarrier({ debuggerOwner }) {
  globalThis.addEventListener("fetch", (event) => {
    if (!isOwnExtensionUrl(event.request.url) || event.request.mode !== "navigate") {
      return;
    }
    // A frame could be reattached through its ordinary parent after a detach.
    // Extension UI is top-level; ordinary web frames and resources are unaffected.
    if (event.request.destination !== "document") {
      event.respondWith(Response.error());
      return;
    }
    event.respondWith(
      (async () => {
        try {
          await debuggerOwner.detachForExtensionNavigation();
          return await fetch(event.request);
        } catch (error) {
          console.warn("Extension document debugger cleanup failed", error);
          return Response.error();
        }
      })(),
    );
  });
}
