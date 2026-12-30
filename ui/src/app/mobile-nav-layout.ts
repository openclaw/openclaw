import { isSessionRouteId } from "../app-route-paths.ts";
import type { RouteId } from "../app-routes.ts";
import { listen } from "../lib/reactive/listener.ts";
import { isNativeEmbedHost, isNativeWebChromeHost } from "./native-web-chrome.ts";
import { shellViewport } from "./shell-viewport.ts";

const MOBILE_NAV_MAX_WIDTH = 900;
const NATIVE_WEB_CHROME_MOBILE_NAV_MAX_WIDTH = 600;
const FLOATING_HEADER_MEDIA_QUERY =
  "(max-width: 640px), (max-width: 932px) and (max-height: 500px) and (orientation: landscape)";
const hasNativeShellClass = (...classNames: string[]) =>
  [
    "openclaw-native-macos",
    "openclaw-native-nav",
    "openclaw-native-web-chrome",
    ...classNames,
  ].some((className) => document.documentElement.classList.contains(className));

export function usesBrowserDrawer(mobileNavLayout: boolean): boolean {
  return (
    mobileNavLayout &&
    !hasNativeShellClass("openclaw-native-desktop") &&
    !isNativeEmbedHost() &&
    !isNativeWebChromeHost()
  );
}

export function mobileNavLayoutMediaQuery(): string {
  if (isNativeWebChromeHost()) {
    return `(max-width: ${NATIVE_WEB_CHROME_MOBILE_NAV_MAX_WIDTH}px)`;
  }
  return [
    "(max-width: 768px)",
    `(max-width: ${MOBILE_NAV_MAX_WIDTH}px) and (orientation: portrait)`,
    `(max-width: ${MOBILE_NAV_MAX_WIDTH}px) and (not (pointer: coarse))`,
    "(max-width: 932px) and (max-height: 500px) and (orientation: landscape)",
  ].join(", ");
}

const TOUCH_DRAWER = `(max-width: ${MOBILE_NAV_MAX_WIDTH}px) and (pointer: coarse)`;

export function isMobileNavLayout(): boolean {
  return (
    globalThis.matchMedia(mobileNavLayoutMediaQuery()).matches ||
    (shellViewport.portraitKeyboard &&
      !isNativeWebChromeHost() &&
      globalThis.matchMedia(TOUCH_DRAWER).matches)
  );
}

export function listenNavigationLayout(update: () => void) {
  let keyboard = shellViewport.portraitKeyboard;
  const stopKeyboard = shellViewport.subscribe(() => {
    if (keyboard !== shellViewport.portraitKeyboard) {
      keyboard = shellViewport.portraitKeyboard;
      update();
    }
  });
  const stopResize = listen(window, "resize", update);
  const stopTouch = listen(matchMedia(TOUCH_DRAWER), "change", update);
  const stopDrawer = listen(matchMedia(mobileNavLayoutMediaQuery()), "change", update);
  return () => {
    stopKeyboard();
    stopResize();
    stopTouch();
    stopDrawer();
  };
}

export function observeNavigationLayout(change: (mobile: boolean) => void) {
  const floating = matchMedia(FLOATING_HEADER_MEDIA_QUERY);
  const read = () => (isMobileNavLayout() ? (floating.matches ? "floating" : "drawer") : "desktop");
  let current = read();
  const update = () => {
    const next = read();
    if (next !== current) {
      current = next;
      change(next !== "desktop");
    }
  };
  const stopNavigation = listenNavigationLayout(update);
  const stopFloating = listen(floating, "change", update);
  return () => {
    stopNavigation();
    stopFloating();
  };
}

function usesChatHeader(routeId: RouteId): boolean {
  return (
    isSessionRouteId(routeId) ||
    (routeId === "new-session" &&
      !isNativeEmbedHost() &&
      globalThis.matchMedia(FLOATING_HEADER_MEDIA_QUERY).matches)
  );
}

export function shouldMergeChatChrome(params: {
  mobileNavLayout: boolean;
  routeId: RouteId;
  onboarding: boolean;
}): boolean {
  return (
    params.mobileNavLayout &&
    usesChatHeader(params.routeId) &&
    !params.onboarding &&
    !hasNativeShellClass()
  );
}

export function shouldFloatShellHeader(params: {
  mobileNavLayout: boolean;
  onboarding: boolean;
}): boolean {
  return (
    params.mobileNavLayout &&
    !params.onboarding &&
    !hasNativeShellClass("openclaw-native-desktop") &&
    globalThis.matchMedia(FLOATING_HEADER_MEDIA_QUERY).matches
  );
}

export function mergeChatPageChrome(mobileNavLayout: boolean, onboarding: boolean): boolean {
  return shouldMergeChatChrome({ mobileNavLayout, routeId: "chat", onboarding });
}

export function mergeNewSessionPageChrome(onboarding: boolean): boolean {
  return shouldMergeChatChrome({
    mobileNavLayout: isMobileNavLayout(),
    routeId: "new-session",
    onboarding,
  });
}
