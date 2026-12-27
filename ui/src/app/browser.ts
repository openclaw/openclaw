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

type NavigationEntrySnapshot = {
  key: string;
  index: number;
};

type PendingReturn = {
  key: string;
  location: RouteLocation;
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

function currentNavigationEntry(): NavigationEntrySnapshot | null {
  const entry = window.navigation?.currentEntry;
  return entry &&
    typeof entry.key === "string" &&
    entry.key.length > 0 &&
    typeof entry.index === "number" &&
    entry.index >= 0
    ? { key: entry.key, index: entry.index }
    : null;
}

function historyStepsOutsidePage(): number {
  return Math.max(0, window.history.length - (window.navigation?.entries().length ?? 0));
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
  let lastEntry = currentNavigationEntry();
  let lastLocation = readLocation();
  const stepsAtStart = historyStepsOutsidePage();
  const stepsAtEntry = new Map<string, number>();
  let pendingReturn: PendingReturn | null = null;
  let pendingAction: QueuedHistoryAction | null = null;

  const closesDrawerInPlace = (entry: NavigationEntrySnapshot) =>
    lastEntry !== null &&
    entry.index < lastEntry.index &&
    navDrawerOwner?.isOpen() === true &&
    usesDrawerHistory() &&
    (window.length === 0 ||
      historyStepsOutsidePage() <= (stepsAtEntry.get(entry.key) ?? stepsAtStart));

  const commitWrite = (mode: "push" | "replace", location: RouteLocation) => {
    window.history[mode === "push" ? "pushState" : "replaceState"](
      embedded
        ? { openclawNativeEmbedDepth: nativeEmbedHistoryDepth() + (mode === "push" ? 1 : 0) }
        : {},
      "",
      writeLocation(location),
    );
    lastEntry = currentNavigationEntry();
    lastLocation = { ...location };
    if (mode === "push" && lastEntry) {
      stepsAtEntry.set(lastEntry.key, historyStepsOutsidePage());
    }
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

  const settleFailedReturn = (pending: PendingReturn) => {
    if (pendingReturn !== pending) {
      return;
    }
    const action = pendingAction;
    pendingReturn = null;
    pendingAction = null;
    const location = readLocation();
    lastEntry = currentNavigationEntry();
    lastLocation = location;
    if (action?.mode === "push") {
      commitWrite("push", action.location);
      return;
    }
    listeners.forEach((subscriber) => subscriber(location));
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
            const entry = currentNavigationEntry();
            if (!entry || !lastEntry) {
              return;
            }
            if (pendingReturn ? entry.key === pendingReturn.key : closesDrawerInPlace(entry)) {
              event.stopImmediatePropagation();
            }
          });
        }
        stopPopState = listen(window, "popstate", (event) => {
          const location = readLocation();
          const entry = currentNavigationEntry();
          if (pendingReturn) {
            if (entry && entry.key === pendingReturn.key) {
              event.stopImmediatePropagation();
              const action = pendingAction;
              pendingReturn = null;
              pendingAction = null;
              lastEntry = entry;
              lastLocation = location;
              if (action) {
                commitWrite(action.mode, action.location);
              }
              return;
            }
            pendingReturn = null;
            pendingAction = null;
          } else if (
            navigation &&
            entry &&
            lastEntry &&
            navDrawerOwner?.isOpen() &&
            usesDrawerHistory()
          ) {
            if (closesDrawerInPlace(entry)) {
              event.stopImmediatePropagation();
              const pending: PendingReturn = {
                key: lastEntry.key,
                location: lastLocation,
              };
              pendingReturn = pending;
              navDrawerOwner.dismiss(true);
              const result = navigation.traverseTo(pending.key);
              const onReject = () => settleFailedReturn(pending);
              void result.committed?.catch(onReject);
              void result.finished?.catch(onReject);
              return;
            }
            navDrawerOwner.dismiss(false);
          }
          lastEntry = entry;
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
