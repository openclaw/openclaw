import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { CONTROL_UI_BASE_PATH_ATTRIBUTE } from "../../../src/gateway/control-ui-contract.js";
import {
  bindNavDrawerHistory,
  clearNavDrawerHistory,
  closeNavDrawerHistory,
  createBrowserHistory,
  openNavDrawerHistory,
  resolveControlUiPaths,
} from "./browser.ts";
import { setNativeControlHost } from "./native-web-chrome.ts";

afterEach(() => {
  clearNavDrawerHistory();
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
    const history = createBrowserHistory();
    const seenLocations: string[] = [];
    const unbind = bindNavDrawerHistory({
      isOpen: () => open,
      dismiss: () => {
        open = false;
        closeNavDrawerHistory("pop");
      },
    });
    const unlisten = history.listen((location) => {
      seenLocations.push(`${location.pathname}${location.search}${location.hash}`);
    });
    onTestFinished(() => {
      unlisten();
      unbind();
    });
    const initialUrl = window.location.href;
    onTestFinished(() => window.history.replaceState(null, "", initialUrl));
    window.history.replaceState({}, "", "/sessions");
    history.push({ pathname: "/chat/main/a", search: "", hash: "" });
    return {
      history,
      seenLocations,
      get open() {
        return open;
      },
      openDrawer() {
        open = true;
        openNavDrawerHistory();
      },
      closeDrawer(mode: "pop" | "replace" = "pop") {
        open = false;
        closeNavDrawerHistory(mode);
      },
    };
  }

  function waitForPopState(): Promise<void> {
    return new Promise((resolve) => {
      window.addEventListener("popstate", () => resolve(), { once: true });
    });
  }

  it("closes the drawer on first Back without notifying the router, then leaves on second Back", async () => {
    const controller = setupDrawerHistory();
    const depthBefore = window.history.length;

    controller.openDrawer();
    expect(window.history.length).toBe(depthBefore + 1);
    expect(window.history.state).toMatchObject({ openclawNavDrawer: expect.any(String) });

    const firstPop = waitForPopState();
    window.history.back();
    await firstPop;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual([]);

    const secondPop = waitForPopState();
    window.history.back();
    await secondPop;
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.seenLocations).toEqual(["/sessions"]);
  });

  it("pops the drawer entry on explicit close and ignores a subsequent Forward to the stale marker", async () => {
    const controller = setupDrawerHistory();
    controller.openDrawer();

    const closePop = waitForPopState();
    controller.closeDrawer("pop");
    await closePop;
    expect(controller.seenLocations).toEqual([]);
    expect(window.location.pathname).toBe("/chat/main/a");

    const forwardPop = waitForPopState();
    window.history.forward();
    await forwardPop;
    expect(controller.open).toBe(false);
    expect(controller.seenLocations).toEqual(["/chat/main/a"]);

    const backFromForward = waitForPopState();
    window.history.back();
    await backFromForward;
    expect(window.location.pathname).toBe("/chat/main/a");
  });

  it("replaces the drawer entry when navigating away and re-pushes when the drawer stays open", async () => {
    const controller = setupDrawerHistory();
    controller.openDrawer();
    const depthWithDrawer = window.history.length;

    controller.closeDrawer("replace");
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    expect(window.history.length).toBe(depthWithDrawer);
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(window.history.state).not.toHaveProperty("openclawNavDrawer");

    controller.openDrawer();
    const openToken = window.history.state.openclawNavDrawer as string;
    controller.history.push({ pathname: "/usage", search: "", hash: "" });
    expect(controller.open).toBe(true);
    expect(window.location.pathname).toBe("/usage");
    expect(window.history.state.openclawNavDrawer).not.toBe(openToken);
    expect(typeof window.history.state.openclawNavDrawer).toBe("string");

    const dismissPop = waitForPopState();
    window.history.back();
    await dismissPop;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/usage");

    const leavePop = waitForPopState();
    window.history.back();
    await leavePop;
    expect(window.location.pathname).toBe("/chat/main/b");
  });

  it("pops the drawer entry when closing via navigation to the same route", async () => {
    const controller = setupDrawerHistory();
    controller.openDrawer();

    const pop = waitForPopState();
    controller.closeDrawer("replace");
    controller.history.replace({ pathname: "/chat/main/a", search: "", hash: "" });
    await pop;
    expect(controller.seenLocations).toEqual([]);

    const leavePop = waitForPopState();
    window.history.back();
    await leavePop;
    expect(window.location.pathname).toBe("/sessions");
  });

  it("preserves the drawer entry and existing state fields on in-place replace", async () => {
    const controller = setupDrawerHistory();
    window.history.replaceState({ openclawDashboardReturn: "dash-1" }, "", "/chat/main/a");
    controller.openDrawer();
    const token = window.history.state.openclawNavDrawer;

    controller.history.replace({ pathname: "/chat/main/a", search: "?panel=files", hash: "" });
    expect(window.history.state).toEqual({
      openclawDashboardReturn: "dash-1",
      openclawNavDrawer: token,
    });
    expect(window.location.search).toBe("?panel=files");

    const dismissPop = waitForPopState();
    window.history.back();
    await dismissPop;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(window.location.search).toBe("");
    expect(controller.seenLocations).toEqual(["/chat/main/a"]);
  });

  it("treats a pre-existing marked entry as an ordinary page after reload", async () => {
    const controller = setupDrawerHistory();
    window.history.replaceState({ openclawNavDrawer: "previous-load:1" }, "", "/chat/main/a");

    controller.openDrawer();
    expect(window.history.state.openclawNavDrawer).not.toBe("previous-load:1");

    const dismissPop = waitForPopState();
    window.history.back();
    await dismissPop;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual([]);

    const leavePop = waitForPopState();
    window.history.back();
    await leavePop;
    expect(window.location.pathname).toBe("/sessions");
  });

  it("clears the marker without navigating on resetShellState", () => {
    const controller = setupDrawerHistory();
    const back = vi.spyOn(window.history, "back");
    controller.openDrawer();
    const depth = window.history.length;

    clearNavDrawerHistory();
    expect(back).not.toHaveBeenCalled();
    expect(window.history.length).toBe(depth);
    expect(window.history.state).not.toHaveProperty("openclawNavDrawer");
  });

  it("closes the drawer and forwards navigation when history jumps past the entry", async () => {
    const controller = setupDrawerHistory();
    controller.openDrawer();

    const pop = waitForPopState();
    window.history.go(-2);
    await pop;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.seenLocations).toEqual(["/sessions"]);
  });

  it("skips drawer history entries on desktop, native embed, native web chrome, and native mobile hosts", () => {
    const depthStart = window.history.length;
    stubMobileLayout(false);
    openNavDrawerHistory();
    expect(window.history.length).toBe(depthStart);

    stubMobileLayout(true);
    document.documentElement.classList.add("openclaw-native-desktop");
    openNavDrawerHistory();
    expect(window.history.length).toBe(depthStart);
    document.documentElement.classList.remove("openclaw-native-desktop");

    Object.assign(window, { __OPENCLAW_NATIVE_WEB_CHROME__: true });
    openNavDrawerHistory();
    expect(window.history.length).toBe(depthStart);
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");

    Object.assign(window, {
      __OPENCLAW_NATIVE_EMBED__: { platform: "android", formFactor: "phone" },
    });
    openNavDrawerHistory();
    expect(window.history.length).toBe(depthStart);
    Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");

    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 Android Mobile");
    setNativeControlHost(true);
    openNavDrawerHistory();
    expect(window.history.length).toBe(depthStart);
  });
});
