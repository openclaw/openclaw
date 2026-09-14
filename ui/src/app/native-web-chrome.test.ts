/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import {
  isOwnedControlUiServiceWorkerRegistration,
  isNativeEmbedHost,
  isNativeMobileHost,
  setNativeControlHost,
  nativeEmbedHost,
  isNativeWebChromeHost,
  readNativeHistoryState,
  shouldRegisterControlUiServiceWorker,
} from "./native-web-chrome.ts";
import { inferControlUiPublicAssetPath } from "./public-assets.ts";

type TestNativeWindow = Window & {
  __OPENCLAW_NATIVE_WEB_CHROME__?: boolean;
  __OPENCLAW_NATIVE_HISTORY__?: { canGoBack: boolean; canGoForward: boolean };
};

afterEach(() => {
  setNativeControlHost(false);
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "maxTouchPoints");
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_CONTROL_UI_CACHE_POLICY__");
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_HISTORY__");
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
});

describe("native web chrome capability", () => {
  it.each([
    ["iPhone", "iPhone", 1, true],
    ["Android", "Linux armv8l", 1, true],
    ["Macintosh", "MacIntel", 5, true],
    ["Macintosh", "MacIntel", 0, false],
    ["Windows", "Win32", 1, false],
  ])(
    "requires native provenance for %s (%s, %i touch points)",
    (userAgent, platform, touches, mobile) => {
      vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      Object.defineProperty(navigator, "maxTouchPoints", { value: touches, configurable: true });
      expect(isNativeMobileHost()).toBe(false);
      setNativeControlHost(true);
      expect(isNativeMobileHost()).toBe(mobile);
    },
  );

  it.each(["ios", "android", "macos"])(
    "uses the explicit %s host platform, not window width",
    (platform) => {
      Object.assign(window, { __OPENCLAW_NATIVE_EMBED__: { platform, formFactor: "desktop" } });
      expect(isNativeMobileHost()).toBe(platform !== "macos");
    },
  );

  it.each([
    null,
    true,
    [],
    {},
    { platform: "ios" },
    { platform: "web", formFactor: "phone" },
    { platform: "ios", formFactor: "watch" },
    { platform: "macos", formFactor: "desktop", surface: "unknown" },
  ])("rejects malformed embed hosts: %j", (host) => {
    Object.assign(window, { __OPENCLAW_NATIVE_EMBED__: host });
    expect(isNativeEmbedHost()).toBe(false);
    expect(nativeEmbedHost()).toBeNull();
  });

  it.each(["ios", "macos", "android"] as const)(
    "reads explicit %s embed capabilities without enabling web chrome",
    (platform) => {
      for (const formFactor of ["phone", "pad", "desktop"] as const) {
        const host = { platform, formFactor };
        Object.assign(window, { __OPENCLAW_NATIVE_EMBED__: host });
        expect(nativeEmbedHost()).toEqual(host);
        expect(isNativeEmbedHost()).toBe(true);
        expect(isNativeWebChromeHost()).toBe(false);
      }
    },
  );
  it("accepts the conversation surface", () => {
    const host = { platform: "macos", formFactor: "desktop", surface: "conversation" };
    Object.assign(window, { __OPENCLAW_NATIVE_EMBED__: host });
    expect(nativeEmbedHost()).toEqual(host);
  });

  it("requires the document-start capability flag", () => {
    expect(isNativeWebChromeHost()).toBe(false);
    (window as TestNativeWindow)["__OPENCLAW_NATIVE_WEB_CHROME__"] = true;
    expect(isNativeWebChromeHost()).toBe(true);
  });

  it.each([
    [false, false],
    [true, true],
  ] as const)(
    "registers the service worker only for production browser hosts: %j",
    (isProd, expected) => {
      expect(shouldRegisterControlUiServiceWorker(isProd)).toBe(expected);
      (window as TestNativeWindow)["__OPENCLAW_NATIVE_WEB_CHROME__"] = true;
      expect(shouldRegisterControlUiServiceWorker(isProd)).toBe(expected);
      Object.assign(window, {
        __OPENCLAW_NATIVE_CONTROL_UI_CACHE_POLICY__: "reload",
      });
      expect(shouldRegisterControlUiServiceWorker(isProd)).toBe(false);
      Object.assign(window, {
        __OPENCLAW_NATIVE_CONTROL_UI_CACHE_POLICY__: undefined,
      });
      expect(shouldRegisterControlUiServiceWorker(isProd)).toBe(expected);
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
    },
  );

  it.each([
    ["owned Control UI worker", "http://127.0.0.1:18789/sw.js", "/", true],
    ["worker outside the Control UI scope", "http://127.0.0.1:18789/sw.js", "/other/", false],
    ["unrelated same-origin worker", "http://127.0.0.1:18789/other-sw.js", "/", false],
    ["cross-origin worker", "https://example.test/sw.js", "/", false],
  ] as const)("identifies %s", (_label, scriptUrl, scopePath, expected) => {
    const registration = {
      scope: `http://127.0.0.1:18789${scopePath}`,
      installing: null,
      waiting: null,
      active: { scriptURL: scriptUrl },
    } as unknown as ServiceWorkerRegistration;
    expect(
      isOwnedControlUiServiceWorkerRegistration(
        registration,
        new URL("http://127.0.0.1:18789/sw.js"),
        new URL("http://127.0.0.1:18789/chat"),
      ),
    ).toBe(expected);
  });

  it("identifies the owned worker under an inferred custom base path", () => {
    const originalLocation = window.location.href;
    const originalHistoryState = window.history.state;
    const basePathKey = "__OPENCLAW_CONTROL_UI_BASE_PATH__";
    const originalBasePath = Object.getOwnPropertyDescriptor(window, basePathKey);
    const originalBasePathAttribute = document.documentElement.getAttribute(
      CONTROL_UI_BASE_PATH_ATTRIBUTE,
    );
    const pageUrl = new URL("http://127.0.0.1:18789/apps/openclaw/chat");
    const registration = {
      scope: "http://127.0.0.1:18789/apps/openclaw/",
      installing: null,
      waiting: null,
      active: { scriptURL: "http://127.0.0.1:18789/apps/openclaw/sw.js?v=old-build" },
    } as unknown as ServiceWorkerRegistration;
    try {
      window.history.replaceState(null, "", pageUrl.pathname);
      Reflect.deleteProperty(window, basePathKey);
      document.documentElement.removeAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE);
      const controlUiWorkerUrl = new URL(inferControlUiPublicAssetPath("sw.js"), pageUrl.origin);
      expect(
        isOwnedControlUiServiceWorkerRegistration(registration, controlUiWorkerUrl, pageUrl),
      ).toBe(true);
    } finally {
      window.history.replaceState(originalHistoryState, "", originalLocation);
      if (originalBasePath) {
        Object.defineProperty(window, basePathKey, originalBasePath);
      }
      if (originalBasePathAttribute !== null) {
        document.documentElement.setAttribute(
          CONTROL_UI_BASE_PATH_ATTRIBUTE,
          originalBasePathAttribute,
        );
      }
    }
  });

  it("reads native history state and defaults safely", () => {
    expect(readNativeHistoryState()).toEqual({ canGoBack: false, canGoForward: false });
    (window as TestNativeWindow)["__OPENCLAW_NATIVE_HISTORY__"] = {
      canGoBack: true,
      canGoForward: false,
    };
    expect(readNativeHistoryState()).toEqual({ canGoBack: true, canGoForward: false });
  });
});
