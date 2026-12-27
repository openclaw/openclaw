import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RouteLocation, RouterHistory } from "@openclaw/uirouter";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  inferBasePathFromPathname,
  normalizeBasePath,
  pluginSlugCandidate,
  sameRouteLocation,
} from "../app-route-paths.ts";
import { uiDevGatewayResourceBasePath } from "../dev-gateway.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isMobileNavLayout, usesBrowserDrawer } from "./mobile-nav-layout.ts";
import { isNativeEmbedHost, isNativeMobileHost } from "./native-web-chrome.ts";

type WindowWithControlUiBasePath = Window &
  typeof globalThis & {
    [key: string]: unknown;
  };
type NavDrawerHistoryOwner = { isOpen: () => boolean; dismiss: () => void };
type DrawerEntry = { token: string; location: RouteLocation; closing?: "pop" | "replace" };

const NAV_DRAWER_HISTORY_KEY = "openclawNavDrawer";
let navDrawerSequence = 0;
let navDrawerOwner: NavDrawerHistoryOwner | undefined;
let drawerEntry: DrawerEntry | null = null;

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
const usesDrawerHistory = () => usesBrowserDrawer(isMobileNavLayout()) && !isNativeMobileHost();
const drawerToken = (state: unknown) =>
  isRecord(state) && typeof state[NAV_DRAWER_HISTORY_KEY] === "string"
    ? state[NAV_DRAWER_HISTORY_KEY]
    : null;
const currentDrawerEntry = () =>
  drawerEntry && drawerToken(window.history.state) === drawerEntry.token ? drawerEntry : null;

function pushDrawerEntry(baseState: unknown = window.history.state): void {
  const token = `${globalThis.performance?.timeOrigin ?? Date.now()}:${++navDrawerSequence}`;
  const location = readLocation();
  const state = isRecord(baseState) ? baseState : {};
  window.history.pushState(
    { ...state, [NAV_DRAWER_HISTORY_KEY]: token },
    "",
    writeLocation(location),
  );
  drawerEntry = { token, location };
}

export function bindNavDrawerHistory(owner: NavDrawerHistoryOwner): () => void {
  navDrawerOwner = owner;
  return () => {
    if (navDrawerOwner === owner) {
      navDrawerOwner = undefined;
    }
  };
}

export function openNavDrawerHistory(): void {
  if (!usesDrawerHistory()) {
    return;
  }
  const entry = currentDrawerEntry();
  if (entry) {
    delete entry.closing;
  } else {
    pushDrawerEntry();
  }
}

export function closeNavDrawerHistory(mode: "pop" | "replace" = "pop"): void {
  const entry = currentDrawerEntry();
  if (!entry) {
    drawerEntry = null;
    return;
  }
  if (mode === "replace") {
    entry.closing = "replace";
  } else if (entry.closing !== "pop") {
    entry.closing = "pop";
    window.history.back();
  }
}

export function clearNavDrawerHistory(): void {
  const entry = currentDrawerEntry();
  drawerEntry = null;
  if (entry && isRecord(window.history.state)) {
    const { [NAV_DRAWER_HISTORY_KEY]: _removed, ...rest } = window.history.state;
    window.history.replaceState(rest, "", window.location.href);
  }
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

export function createBrowserHistory(): RouterHistory {
  const embedded = isNativeEmbedHost();
  const listeners = new Set<(location: RouteLocation) => void>();
  let stopPopState: (() => void) | undefined;
  const baseState = (depth: number) => (embedded ? { openclawNativeEmbedDepth: depth } : {});

  return {
    location: readLocation,
    push: (location) => {
      const state = baseState(nativeEmbedHistoryDepth() + 1);
      const entry = currentDrawerEntry();
      drawerEntry = null;
      if (!entry) {
        window.history.pushState(state, "", writeLocation(location));
        return;
      }
      window.history.replaceState(state, "", writeLocation(location));
      if (!entry.closing && navDrawerOwner?.isOpen() && usesDrawerHistory()) {
        pushDrawerEntry(state);
      }
    },
    replace: (location) => {
      const state = baseState(nativeEmbedHistoryDepth());
      const entry = currentDrawerEntry();
      if (!entry) {
        drawerEntry = null;
        window.history.replaceState(state, "", writeLocation(location));
        return;
      }
      if (entry.closing === "replace") {
        if (sameRouteLocation(location, entry.location)) {
          entry.closing = "pop";
          window.history.back();
        } else {
          drawerEntry = null;
          window.history.replaceState(state, "", writeLocation(location));
        }
        return;
      }
      const existing = isRecord(window.history.state) ? window.history.state : {};
      window.history.replaceState(
        { ...existing, [NAV_DRAWER_HISTORY_KEY]: entry.token },
        "",
        writeLocation(location),
      );
      entry.location = { ...location };
    },
    listen: (listener) => {
      listeners.add(listener);
      if (!stopPopState) {
        stopPopState = listen(window, "popstate", () => {
          const location = readLocation();
          if (drawerEntry && drawerToken(window.history.state) !== drawerEntry.token) {
            const entry = drawerEntry;
            drawerEntry = null;
            if (entry.closing !== "pop") {
              navDrawerOwner?.dismiss();
            }
            if (sameRouteLocation(location, entry.location)) {
              return;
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
