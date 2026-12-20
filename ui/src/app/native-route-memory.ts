import { isRouteId, type RouteId } from "../app-routes.ts";
import { getSafeLocalStorage } from "../local-storage.ts";
import { isNativeWebChromeHost } from "./native-web-chrome.ts";

const NATIVE_LAST_ROUTE_KEY = "openclaw.native.lastRoute";

type StoredNativeRoute = {
  routeId: RouteId;
  pathname: string;
  search: string;
};

function readStoredRoute(storage?: Storage): StoredNativeRoute | null {
  const store = storage ?? getSafeLocalStorage();
  if (!store) {
    return null;
  }
  try {
    const raw = store.getItem(NATIVE_LAST_ROUTE_KEY);
    if (raw === null) {
      return null;
    }
    const value = JSON.parse(raw) as Partial<StoredNativeRoute>;
    if (
      typeof value.routeId === "string" &&
      isRouteId(value.routeId) &&
      typeof value.pathname === "string" &&
      typeof value.search === "string"
    ) {
      return { routeId: value.routeId, pathname: value.pathname, search: value.search };
    }
    store.removeItem(NATIVE_LAST_ROUTE_KEY);
  } catch {
    try {
      store.removeItem(NATIVE_LAST_ROUTE_KEY);
    } catch {}
  }
  return null;
}

export function persistRoute(
  routeId: RouteId,
  pathname: string,
  search: string,
  storage?: Storage,
  nativeHost = isNativeWebChromeHost(),
): void {
  const store = nativeHost ? (storage ?? getSafeLocalStorage()) : null;
  if (!store) {
    return;
  }
  try {
    const params = new URLSearchParams(search);
    params.delete("draft");
    params.delete("quickChatRun");
    const filtered = params.toString();
    store.setItem(
      NATIVE_LAST_ROUTE_KEY,
      JSON.stringify({ routeId, pathname, search: filtered ? `?${filtered}` : "" }),
    );
  } catch {}
}

export function considerRouteRestore(
  routeId: RouteId,
  pathname: string,
  search: string,
  storage?: Storage,
  nativeHost = isNativeWebChromeHost(),
): StoredNativeRoute | null {
  if (!nativeHost || routeId !== "chat" || !pathname.endsWith("/chat") || search !== "") {
    return null;
  }
  const stored = readStoredRoute(storage);
  if (
    !stored ||
    (stored.routeId === routeId && stored.pathname === pathname && stored.search === search)
  ) {
    return null;
  }
  return stored;
}
