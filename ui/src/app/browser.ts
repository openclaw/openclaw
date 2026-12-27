import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  inferBasePathFromPathname,
  normalizeBasePath,
  pluginSlugCandidate,
} from "../app-route-paths.ts";
import { uiDevGatewayResourceBasePath } from "../dev-gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isMobileNavLayout, usesBrowserDrawer } from "./mobile-nav-layout.ts";
import { isNativeEmbedHost, isNativeMobileHost } from "./native-web-chrome.ts";

type WindowWithControlUiBasePath = Window &
  typeof globalThis & {
    [key: string]: unknown;
  };

type NavDrawerHistoryOwner = {
  isOpen: () => boolean;
  dismiss: (restoreFocus: boolean) => void;
};

type QueuedHistoryAction = {
  mode: "push" | "replace";
  location: RouteLocation;
};

const HISTORY_INDEX_KEY = "openclawHistoryIndex";
const NATIVE_EMBED_DEPTH_KEY = "openclawNativeEmbedDepth";
let navDrawerOwner: NavDrawerHistoryOwner | undefined;

export function bindNavDrawerHistory(owner: NavDrawerHistoryOwner): () => void {
  navDrawerOwner = owner;
  return () => {
    if (navDrawerOwner === owner) {
      navDrawerOwner = undefined;
    }
  };
}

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

function readHistoryNumber(key: string): number {
  const state: unknown = window.history.state;
  if (isRecord(state)) {
    const value = state[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      return value;
    }
  }
  return 0;
}

function navigationEntryIndex(): number | null {
  const entry = window.navigation?.currentEntry;
  return entry && typeof entry.index === "number" && entry.index >= 0 ? entry.index : null;
}

function currentHistoryIndex(): number {
  return navigationEntryIndex() ?? readHistoryNumber(HISTORY_INDEX_KEY);
}

function usesDrawerHistory(): boolean {
  return usesBrowserDrawer(isMobileNavLayout()) && !isNativeMobileHost();
}

export function canGoBackInNativeEmbed(): boolean {
  return readHistoryNumber(NATIVE_EMBED_DEPTH_KEY) > 0;
}

export function createBrowserHistory(): RouterHistory {
  const embedded = isNativeEmbedHost();
  const listeners = new Set<(location: RouteLocation) => void>();
  let stopPopState: (() => void) | undefined;
  let lastIndex = currentHistoryIndex();
  let lastLocation = readLocation();
  let pendingReturn: { index: number; location: RouteLocation } | null = null;
  let pendingAction: QueuedHistoryAction | null = null;

  const commitWrite = (mode: "push" | "replace", location: RouteLocation) => {
    const step = mode === "push" ? 1 : 0;
    const state = embedded
      ? { [NATIVE_EMBED_DEPTH_KEY]: readHistoryNumber(NATIVE_EMBED_DEPTH_KEY) + step }
      : navigationEntryIndex() !== null
        ? {}
        : { [HISTORY_INDEX_KEY]: currentHistoryIndex() + step };
    window.history[mode === "push" ? "pushState" : "replaceState"](
      state,
      "",
      writeLocation(location),
    );
    lastIndex = currentHistoryIndex();
    lastLocation = { ...location };
  };

  const write = (mode: "push" | "replace", location: RouteLocation) => {
    if (pendingReturn) {
      pendingAction = {
        mode: pendingAction?.mode === "push" ? "push" : mode,
        location: { ...location },
      };
      return;
    }
    commitWrite(mode, location);
  };

  return {
    location: () => ({ ...(pendingAction?.location ?? pendingReturn?.location ?? readLocation()) }),
    push: (location) => write("push", location),
    replace: (location) => write("replace", location),
    listen: (listener) => {
      listeners.add(listener);
      if (!stopPopState) {
        stopPopState = listen(window, "popstate", (event) => {
          const location = readLocation();
          const index = currentHistoryIndex();
          if (pendingReturn) {
            if (index === pendingReturn.index) {
              event.stopImmediatePropagation();
              const action = pendingAction;
              pendingReturn = null;
              pendingAction = null;
              lastIndex = index;
              lastLocation = location;
              if (action) {
                commitWrite(action.mode, action.location);
              }
              return;
            }
            pendingReturn = null;
            pendingAction = null;
          } else if (navDrawerOwner?.isOpen() && usesDrawerHistory()) {
            const delta = lastIndex - index;
            if (delta > 0) {
              event.stopImmediatePropagation();
              pendingReturn = { index: lastIndex, location: lastLocation };
              navDrawerOwner.dismiss(true);
              window.history.go(delta);
              return;
            }
            navDrawerOwner.dismiss(false);
          }
          lastIndex = index;
          lastLocation = location;
          listeners.forEach((subscriber) => subscriber(location));
        });
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopPopState?.();
          stopPopState = undefined;
          pendingReturn = null;
          pendingAction = null;
        }
      };
    },
  };
}
