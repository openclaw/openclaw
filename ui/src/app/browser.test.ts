import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-contract.js";
import { bindNavDrawerHistory, createBrowserHistory, resolveControlUiPaths } from "./browser.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";

afterEach(() => {
  setNativeControlHost(false);
  document.documentElement.removeAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE);
  document.documentElement.classList.remove(
    "openclaw-native-desktop",
    "openclaw-native-macos",
    "openclaw-native-nav",
    "openclaw-native-web-chrome",
  );
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
  Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Control UI route and resource bases", () => {
  it("uses a configured Gateway mount for both routes and resources", () => {
    document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, "/openclaw");

    expect(resolveControlUiPaths("/openclaw/new")).toEqual(["/openclaw", "/openclaw"]);
  });

  it("retains pathname inference when no Gateway mount is declared", () => {
    expect(resolveControlUiPaths("/portable/new")).toEqual(["/portable", "/portable"]);
  });

  it("keeps an explicit root mount for a cold trailing-slash plugin link", () => {
    document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, "");

    expect(resolveControlUiPaths("/reports/")).toEqual(["", ""]);
  });

  it.each(["/__openclaw__", "/portable"])(
    "keeps inferred %s routes separate from an explicit root resource mount",
    (basePath) => {
      document.documentElement.setAttribute(CONTROL_UI_BASE_PATH_ATTRIBUTE, "");

      expect(resolveControlUiPaths(`${basePath}/new`)).toEqual([basePath, ""]);
    },
  );
});

describe("Mobile drawer browser history", () => {
  function stubMobileLayout(matches: boolean) {
    vi.stubGlobal("matchMedia", () => ({
      matches,
      addEventListener() {},
      removeEventListener() {},
    }));
  }

  function setupDrawerHistory() {
    stubMobileLayout(true);
    let open = false;
    const dismissCalls: boolean[] = [];
    const seenLocations: string[] = [];
    const initialUrl = window.location.href;
    onTestFinished(() => window.history.replaceState(null, "", initialUrl));
    window.history.replaceState({}, "", "/sessions");
    const history = createBrowserHistory();
    const unbind = bindNavDrawerHistory({
      isOpen: () => open,
      dismiss: (restoreFocus) => {
        dismissCalls.push(restoreFocus);
        open = false;
      },
    });
    const unlisten = history.listen((location) => {
      seenLocations.push(`${location.pathname}${location.search}${location.hash}`);
    });
    onTestFinished(() => {
      unlisten();
      unbind();
    });
    history.push({ pathname: "/chat/main/a", search: "", hash: "" });
    return {
      history,
      dismissCalls,
      seenLocations,
      get open() {
        return open;
      },
      setOpen(value: boolean) {
        open = value;
      },
    };
  }

  function waitForPopState(count = 1): Promise<void> {
    return new Promise((resolve) => {
      let remaining = count;
      const onPop = () => {
        remaining -= 1;
        if (remaining === 0) {
          window.removeEventListener("popstate", onPop, true);
          resolve();
        }
      };
      window.addEventListener("popstate", onPop, true);
    });
  }

  it("closes the drawer and steps back to the current entry on first Back, then leaves on second Back", async () => {
    const controller = setupDrawerHistory();
    const go = vi.spyOn(window.history, "go");
    const pushState = vi.spyOn(window.history, "pushState");
    const replaceState = vi.spyOn(window.history, "replaceState");

    controller.setOpen(true);
    expect(pushState).not.toHaveBeenCalled();
    expect(replaceState).not.toHaveBeenCalled();

    const bounced = waitForPopState(2);
    window.history.back();
    await bounced;
    expect(go).toHaveBeenCalledExactlyOnceWith(1);
    expect(controller.open).toBe(false);
    expect(controller.dismissCalls).toEqual([true]);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual([]);

    const left = waitForPopState();
    window.history.back();
    await left;
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.seenLocations).toEqual(["/sessions"]);
  });

  it("steps back by the real distance when history jumps back multiple entries", async () => {
    const controller = setupDrawerHistory();
    const go = vi.spyOn(window.history, "go");
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    controller.setOpen(true);

    const bounced = waitForPopState(2);
    window.history.go(-2);
    await bounced;
    expect(go).toHaveBeenLastCalledWith(2);
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual([]);
  });

  it("preserves the Forward branch when the drawer opens and closes by Back or by hand", async () => {
    const controller = setupDrawerHistory();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    const backToA = waitForPopState();
    window.history.back();
    await backToA;
    controller.seenLocations.length = 0;

    controller.setOpen(true);
    controller.setOpen(false);
    expect(window.location.pathname).toBe("/chat/main/a");

    controller.setOpen(true);
    const bounced = waitForPopState(2);
    window.history.back();
    await bounced;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual([]);

    const forwardToB = waitForPopState();
    window.history.forward();
    await forwardToB;
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual(["/chat/main/b"]);
  });

  it("preserves a live replacement query and resets history state like main when Back closes the drawer", async () => {
    const controller = setupDrawerHistory();
    window.history.replaceState(
      { ...window.history.state, openclawDashboardReturn: "dash-1" },
      "",
      "/chat/main/a",
    );
    controller.setOpen(true);

    controller.history.replace({ pathname: "/chat/main/a", search: "?panel=files", hash: "" });
    expect(window.history.state).not.toHaveProperty("openclawDashboardReturn");
    expect(window.location.search).toBe("?panel=files");

    const bounced = waitForPopState(2);
    window.history.back();
    await bounced;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(window.location.search).toBe("?panel=files");
    expect(window.history.state).not.toHaveProperty("openclawDashboardReturn");
    expect(controller.seenLocations).toEqual([]);
  });

  it("keeps location reads and queued replace/push from hitting the wrong entry during the Back gap", async () => {
    const controller = setupDrawerHistory();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    const backToA = waitForPopState();
    window.history.back();
    await backToA;
    controller.seenLocations.length = 0;

    controller.setOpen(true);
    const firstPop = waitForPopState(1);
    const returnPop = waitForPopState(2);
    window.history.back();
    await firstPop;
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.history.location().pathname).toBe("/chat/main/a");

    controller.history.replace({
      pathname: "/chat/main/a-renamed",
      search: "?panel=files",
      hash: "",
    });
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.history.location()).toEqual({
      pathname: "/chat/main/a-renamed",
      search: "?panel=files",
      hash: "",
    });

    await returnPop;
    expect(window.location.pathname).toBe("/chat/main/a-renamed");
    expect(window.location.search).toBe("?panel=files");
    expect(controller.seenLocations).toEqual([]);

    const forwardToB = waitForPopState();
    window.history.forward();
    await forwardToB;
    expect(window.location.pathname).toBe("/chat/main/b");
  });

  it("applies a queued push onto the restored entry instead of the earlier page", async () => {
    const controller = setupDrawerHistory();
    controller.setOpen(true);
    const firstPop = waitForPopState(1);
    const returnPop = waitForPopState(2);
    window.history.back();
    await firstPop;

    controller.history.push({ pathname: "/usage", search: "", hash: "" });
    expect(controller.history.location().pathname).toBe("/usage");
    await returnPop;

    expect(window.location.pathname).toBe("/usage");
    const backToA = waitForPopState();
    window.history.back();
    await backToA;
    expect(window.location.pathname).toBe("/chat/main/a");
  });

  it("allows Forward while the drawer is open and closes it without restoring focus", async () => {
    const controller = setupDrawerHistory();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    const backToA = waitForPopState();
    window.history.back();
    await backToA;
    controller.seenLocations.length = 0;

    controller.setOpen(true);
    const forward = waitForPopState();
    window.history.forward();
    await forward;

    expect(controller.open).toBe(false);
    expect(controller.dismissCalls).toEqual([false]);
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual(["/chat/main/b"]);
  });

  it("uses Navigation API entry indices without writing fallback keys into history.state", async () => {
    let currentIndex = 1;
    const originalNavigation = window.navigation;
    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: {
        get currentEntry() {
          return { index: currentIndex };
        },
      },
    });
    onTestFinished(() => {
      Object.defineProperty(window, "navigation", {
        configurable: true,
        value: originalNavigation,
      });
    });

    stubMobileLayout(true);
    let open = false;
    const dismissCalls: boolean[] = [];
    const seenLocations: string[] = [];
    const initialUrl = window.location.href;
    onTestFinished(() => window.history.replaceState(null, "", initialUrl));
    window.history.replaceState({}, "", "/sessions");
    const history = createBrowserHistory();
    const unbind = bindNavDrawerHistory({
      isOpen: () => open,
      dismiss: (restoreFocus) => {
        dismissCalls.push(restoreFocus);
        open = false;
      },
    });
    const unlisten = history.listen((location) => {
      seenLocations.push(`${location.pathname}${location.search}${location.hash}`);
    });
    onTestFinished(() => {
      unlisten();
      unbind();
    });

    currentIndex = 2;
    history.push({ pathname: "/chat/main/a", search: "", hash: "" });
    expect(window.history.state).not.toHaveProperty("openclawHistoryIndex");
    history.replace({ pathname: "/chat/main/a", search: "?panel=files", hash: "" });
    expect(window.history.state).not.toHaveProperty("openclawHistoryIndex");

    const go = vi.spyOn(window.history, "go").mockImplementation(() => {});
    open = true;
    currentIndex = 0;
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(open).toBe(false);
    expect(dismissCalls).toEqual([true]);
    expect(go).toHaveBeenCalledExactlyOnceWith(2);
    expect(seenLocations).toEqual([]);
  });

  it("leaves desktop, native embed, native web chrome, and native mobile Back untouched", async () => {
    for (const disable of [
      () => stubMobileLayout(false),
      () => document.documentElement.classList.add("openclaw-native-desktop"),
      () => Object.assign(window, { __OPENCLAW_NATIVE_WEB_CHROME__: true }),
      () =>
        Object.assign(window, {
          __OPENCLAW_NATIVE_EMBED__: { platform: "android", formFactor: "phone" },
        }),
      () => {
        vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 Android Mobile");
        setNativeControlHost(true);
      },
    ]) {
      const controller = setupDrawerHistory();
      disable();
      controller.setOpen(true);
      const back = waitForPopState();
      window.history.back();
      await back;
      expect(controller.open).toBe(true);
      expect(controller.dismissCalls).toEqual([]);
      expect(window.location.pathname).toBe("/sessions");
      expect(controller.seenLocations).toEqual(["/sessions"]);
      document.documentElement.classList.remove("openclaw-native-desktop");
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
      setNativeControlHost(false);
      vi.restoreAllMocks();
    }
  });
});
