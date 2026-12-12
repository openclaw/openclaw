import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  inferBasePathFromPathname,
  normalizeBasePath,
  pluginSlugCandidate,
} from "../app-route-paths.ts";
import { uiDevGatewayResourceBasePath } from "../dev-gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isNativeEmbedHost } from "./native-web-chrome.ts";

type WindowWithControlUiBasePath = Window &
  typeof globalThis & {
    [key: string]: unknown;
  };

export function resolveControlUiPaths(pathname: string) {
  const windowValue =
    typeof window === "undefined"
      ? undefined
      : (window as WindowWithControlUiBasePath)["__OPENCLAW_CONTROL_UI_BASE_PATH__"];
  const value =
    typeof windowValue === "string"
      ? windowValue
      : typeof document === "undefined"
        ? null
        : document.documentElement.getAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE);
  const resourceBasePath = value === null ? null : normalizeBasePath(value);
  // Cold slug links use the declared root; known route namespaces can still use root resources.
  const basePath =
    resourceBasePath === "" && pluginSlugCandidate(pathname)
      ? ""
      : resourceBasePath || inferBasePathFromPathname(pathname);
  return [basePath, uiDevGatewayResourceBasePath() ?? resourceBasePath ?? basePath] as const;
}

function readLocation(): RouteLocation {
  return {
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
  };
}

function writeLocation(location: RouteLocation) {
  return `${location.pathname}${location.search}${location.hash}`;
}

function nativeEmbedHistoryDepth(state: unknown): number {
  const depth = asOptionalObjectRecord(state)?.openclawNativeEmbedDepth;
  return typeof depth === "number" && Number.isSafeInteger(depth) && depth >= 0 ? depth : 0;
}

export function canGoBackInNativeEmbed(): boolean {
  return nativeEmbedHistoryDepth(window.history.state) > 0;
}

type HistoryEntryChange = {
  departingKey: string | null;
  arrivingKey: string | null;
  kind: "push" | "pop";
};

export type HistoryEntryLifecycle = {
  currentKey(): string | null;
  subscribeBeforeNavigation(listener: (change: HistoryEntryChange) => void): () => void;
};

export type BrowserHistory = RouterHistory & {
  readonly entries?: HistoryEntryLifecycle;
};

function browserScrollEntry(state: unknown): string | null {
  const entry = asOptionalObjectRecord(state)?.openclawScrollEntry;
  return typeof entry === "string" ? entry : null;
}

export function createBrowserHistory(): BrowserHistory {
  const embedded = isNativeEmbedHost();
  const history = window.history;
  const listeners = new Set<(location: RouteLocation) => void>();
  const entryListeners = new Set<(change: HistoryEntryChange) => void>();
  let stopPopState: (() => void) | undefined;
  let serial = 0;
  const nextEntry = () => `${window.performance.timeOrigin}:${++serial}`;
  let currentEntry: string | null = null;
  let entryTrackingInitialized = false;
  function currentKey() {
    const state: unknown = history.state;
    const entry = browserScrollEntry(state);
    if (entryTrackingInitialized) {
      return entry;
    }
    entryTrackingInitialized = true;
    currentEntry = entry ?? nextEntry();
    if (entry === null) {
      history.replaceState(
        { ...asOptionalObjectRecord(state), openclawScrollEntry: currentEntry },
        "",
      );
    }
    return currentEntry;
  }
  function transition(arriving: string | null, pushLocation?: RouteLocation) {
    const departing = pushLocation ? browserScrollEntry(history.state) : currentEntry;
    if (!pushLocation && departing === arriving) {
      return;
    }
    if (pushLocation) {
      history.pushState({ openclawScrollEntry: arriving }, "", writeLocation(pushLocation));
    }
    currentEntry = arriving;
    for (const listener of entryListeners) {
      try {
        listener({
          kind: pushLocation ? "push" : "pop",
          departingKey: departing,
          arrivingKey: arriving,
        });
      } catch (error) {
        reportError(error);
      }
    }
  }
  function subscribe<T>(subscribers: Set<T>, listener: T) {
    subscribers.add(listener);
    stopPopState ??= listen(window, "popstate", () => {
      const location = readLocation();
      if (!embedded) {
        transition(browserScrollEntry(history.state));
      }
      listeners.forEach((subscriber) => subscriber(location));
    });
    return () => {
      subscribers.delete(listener);
      if (!listeners.size && !entryListeners.size) {
        stopPopState?.();
        stopPopState = undefined;
      }
    };
  }
  const entries: HistoryEntryLifecycle | undefined = embedded
    ? undefined
    : {
        currentKey,
        subscribeBeforeNavigation: (listener) => {
          currentKey();
          return subscribe(entryListeners, listener);
        },
      };

  return {
    location: readLocation,
    entries,
    // Only app-owned pushes establish a usable back target. history.length also
    // counts a WebView's initial blank document and cannot prove that boundary.
    push: (location) => {
      if (embedded) {
        history.pushState(
          { openclawNativeEmbedDepth: nativeEmbedHistoryDepth(history.state) + 1 },
          "",
          writeLocation(location),
        );
        return;
      }
      transition(nextEntry(), location);
    },
    replace: (location) => {
      const state: unknown = history.state;
      history.replaceState(
        embedded ? { openclawNativeEmbedDepth: nativeEmbedHistoryDepth(state) } : state,
        "",
        writeLocation(location),
      );
    },
    listen: (listener) => subscribe(listeners, listener),
  };
}
