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

function nativeEmbedHistoryDepth(): number {
  const state: unknown = window.history.state;
  if (state && typeof state === "object" && "openclawNativeEmbedDepth" in state) {
    const depth = state.openclawNativeEmbedDepth;
    if (typeof depth === "number" && Number.isSafeInteger(depth) && depth >= 0) {
      return depth;
    }
  }
  return 0;
}

export function canGoBackInNativeEmbed(): boolean {
  return nativeEmbedHistoryDepth() > 0;
}

type EntryScroll = {
  capture(): number | undefined;
  restore(top?: number): void;
};

export type BrowserHistory = RouterHistory & {
  trackEntryScroll(scroll: EntryScroll): () => void;
};

function browserScrollEntry(): string | undefined {
  const state: unknown = window.history.state;
  if (state && typeof state === "object" && "openclawScrollEntry" in state) {
    const entry = state.openclawScrollEntry;
    return typeof entry === "string" ? entry : undefined;
  }
  return undefined;
}

export function createBrowserHistory(): BrowserHistory {
  const embedded = isNativeEmbedHost();
  const listeners = new Set<(location: RouteLocation) => void>();
  let stopPopState: (() => void) | undefined;
  let scroll: EntryScroll | undefined;
  let serial = 0;
  const nextEntry = () => `${window.performance.timeOrigin}:${++serial}`;
  let currentEntry: string | undefined;
  const offsets = new Map<string, number>();
  function saveScroll(entry: string | undefined) {
    const top = entry === undefined ? undefined : scroll?.capture();
    if (entry !== undefined && top !== undefined) {
      offsets.set(entry, top);
    }
  }

  return {
    location: readLocation,
    // Only app-owned pushes establish a usable back target. history.length also
    // counts a WebView's initial blank document and cannot prove that boundary.
    push: (location) => {
      if (embedded) {
        window.history.pushState(
          { openclawNativeEmbedDepth: nativeEmbedHistoryDepth() + 1 },
          "",
          writeLocation(location),
        );
        return;
      }
      saveScroll(browserScrollEntry());
      const next = nextEntry();
      window.history.pushState({ openclawScrollEntry: next }, "", writeLocation(location));
      currentEntry = next;
      scroll?.restore(0);
    },
    replace: (location) =>
      window.history.replaceState(
        embedded
          ? { openclawNativeEmbedDepth: nativeEmbedHistoryDepth() }
          : { openclawScrollEntry: browserScrollEntry() },
        "",
        writeLocation(location),
      ),
    trackEntryScroll: (owner) => {
      if (embedded) {
        return () => {};
      }
      scroll = owner;
      currentEntry = browserScrollEntry();
      if (currentEntry === undefined) {
        currentEntry = nextEntry();
        const state: unknown = window.history.state;
        window.history.replaceState(
          {
            ...(state && typeof state === "object" ? state : {}),
            openclawScrollEntry: currentEntry,
          },
          "",
        );
      }
      return () => {
        scroll = undefined;
      };
    },
    listen: (listener) => {
      listeners.add(listener);
      if (!stopPopState) {
        stopPopState = listen(window, "popstate", () => {
          const location = readLocation();
          if (!embedded) {
            const entry = browserScrollEntry();
            if (currentEntry !== entry) {
              saveScroll(currentEntry);
              currentEntry = entry;
              scroll?.restore(entry === undefined ? undefined : offsets.get(entry));
            }
          }
          listeners.forEach((subscriber) => subscriber(location));
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopPopState?.();
          stopPopState = undefined;
        }
      };
    },
  };
}
