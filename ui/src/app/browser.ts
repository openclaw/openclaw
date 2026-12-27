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

function navigationEntryIndex(): number | null {
  const entry = window.navigation?.currentEntry;
  return entry && typeof entry.index === "number" && entry.index >= 0 ? entry.index : null;
}

function usesDrawerHistory(): boolean {
  return usesBrowserDrawer(isMobileNavLayout()) && !isNativeMobileHost();
}

export function canGoBackInNativeEmbed(): boolean {
  return nativeEmbedHistoryDepth() > 0;
}

export function createBrowserHistory(): RouterHistory {
  const embedded = isNativeEmbedHost();
  const listeners = new Set<(location: RouteLocation) => void>();
  let stopCurrentEntryChange: (() => void) | undefined;
  let stopPopState: (() => void) | undefined;
  let lastIndex = navigationEntryIndex();
  let lastLocation = readLocation();
  let pendingReturn: { index: number; location: RouteLocation } | null = null;
  let pendingAction: QueuedHistoryAction | null = null;

  const commitWrite = (mode: "push" | "replace", location: RouteLocation) => {
    window.history[mode === "push" ? "pushState" : "replaceState"](
      embedded
        ? { openclawNativeEmbedDepth: nativeEmbedHistoryDepth() + (mode === "push" ? 1 : 0) }
        : {},
      "",
      writeLocation(location),
    );
    lastIndex = navigationEntryIndex();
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
        const navigation = window.navigation;
        if (navigation) {
          stopCurrentEntryChange = listen(navigation, "currententrychange", (event) => {
            const index = navigationEntryIndex();
            if (index === null || lastIndex === null) {
              return;
            }
            if (
              pendingReturn
                ? index === pendingReturn.index
                : navDrawerOwner?.isOpen() && usesDrawerHistory() && index < lastIndex
            ) {
              event.stopImmediatePropagation();
            }
          });
        }
        stopPopState = listen(window, "popstate", (event) => {
          const location = readLocation();
          const index = navigationEntryIndex();
          if (pendingReturn) {
            if (index !== null && index === pendingReturn.index) {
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
          } else if (
            index !== null &&
            lastIndex !== null &&
            navDrawerOwner?.isOpen() &&
            usesDrawerHistory()
          ) {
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
          stopCurrentEntryChange?.();
          stopCurrentEntryChange = undefined;
          stopPopState?.();
          stopPopState = undefined;
          pendingReturn = null;
          pendingAction = null;
        }
      };
    },
  };
}
