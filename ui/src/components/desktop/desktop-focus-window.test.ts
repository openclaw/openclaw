/* @vitest-environment jsdom */
// Control UI tests cover how the standalone desktop focus document opens per client.
import { afterEach, expect, it, vi } from "vitest";
import { openDesktopFocus } from "./desktop-focus-window.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubClient(client: { userAgent: string; platform: string; maxTouchPoints: number }) {
  const assign = vi.fn();
  const open = vi.fn(() => null);
  const location = Object.assign(new URL("http://127.0.0.1:18789/settings/devices"), { assign });
  vi.stubGlobal("navigator", client);
  vi.stubGlobal("location", location);
  vi.stubGlobal("window", { location, open });
  return { assign, open };
}

const FOCUS_URL = "http://127.0.0.1:18789/ui/focus/desktop/source/node-1";

it.each([
  {
    name: "iPhone Safari",
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
  },
  {
    name: "iPad desktop-mode Safari",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
    platform: "MacIntel",
    maxTouchPoints: 5,
  },
  {
    name: "Android Chrome",
    userAgent:
      "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    maxTouchPoints: 5,
  },
])("navigates the current tab on $name instead of requesting a blocked window", (client) => {
  const { assign, open } = stubClient(client);
  openDesktopFocus("/ui", "node-1");
  expect(assign).toHaveBeenCalledExactlyOnceWith(FOCUS_URL);
  expect(open).not.toHaveBeenCalled();
});

it.each([
  {
    name: "desktop Linux Chrome",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0",
    platform: "Linux x86_64",
    maxTouchPoints: 0,
  },
  {
    name: "desktop macOS Safari",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15",
    platform: "MacIntel",
    maxTouchPoints: 0,
  },
])("keeps the opener-isolated window on $name", (client) => {
  const { assign, open } = stubClient(client);
  openDesktopFocus("/ui", "node-1");
  expect(open).toHaveBeenCalledExactlyOnceWith(FOCUS_URL, "_blank", "noopener,noreferrer");
  expect(assign).not.toHaveBeenCalled();
});

it("carries the control flag and percent-encodes the source selector on mobile", () => {
  const { assign } = stubClient({
    userAgent: "iPhone",
    platform: "iPhone",
    maxTouchPoints: 5,
  });
  openDesktopFocus("/ui", "node/a b", true);
  expect(assign).toHaveBeenCalledExactlyOnceWith(
    "http://127.0.0.1:18789/ui/focus/desktop/control/source/node%2Fa%20b",
  );
});

it("opens the bare desktop focus route without a source on mobile", () => {
  const { assign } = stubClient({
    userAgent: "iPhone",
    platform: "iPhone",
    maxTouchPoints: 5,
  });
  openDesktopFocus("", null);
  expect(assign).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:18789/focus/desktop");
});
