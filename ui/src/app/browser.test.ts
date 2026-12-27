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
  type JointEntry = {
    key: string;
    url: string;
    state: unknown;
    childFrame?: boolean;
  };

  type TraverseResult = {
    committed: Promise<unknown>;
    finished: Promise<unknown>;
  };

  function stubMobileLayout(matches: boolean) {
    vi.stubGlobal("matchMedia", () => ({
      matches,
      addEventListener() {},
      removeEventListener() {},
    }));
  }

  function installFakeNavigation(initialUrl: string) {
    let nextKey = 1;
    const makeKey = () => `entry-${nextKey++}`;
    const jointEntries: JointEntry[] = [{ key: makeKey(), url: initialUrl, state: null }];
    let jointIndex = 0;
    const navTarget = new EventTarget();
    const originalNavigation = window.navigation;
    const originalPushState = window.history.pushState.bind(window.history);
    const originalReplaceState = window.history.replaceState.bind(window.history);
    const historyCalls: number[] = [];
    const traverseCalls: string[] = [];
    const seenCurrentEntryChanges: string[] = [];
    let nextTraverseOverride: ((key: string) => TraverseResult) | null = null;
    let lengthLag = 0;

    const toUrlString = (url?: string | URL | null) =>
      url === undefined || url === null
        ? window.location.href
        : new URL(String(url), window.location.href).href;

    const activeTopLevel = () => {
      let topIndex = -1;
      for (let i = 0; i <= jointIndex; i += 1) {
        if (!jointEntries[i]!.childFrame) {
          topIndex += 1;
        }
      }
      for (let i = jointIndex; i >= 0; i -= 1) {
        const entry = jointEntries[i]!;
        if (!entry.childFrame) {
          return { key: entry.key, index: topIndex, url: entry.url, state: entry.state };
        }
      }
      return null;
    };

    const traverseToJointIndex = (targetJointIndex: number) => {
      if (targetJointIndex < 0 || targetJointIndex >= jointEntries.length) {
        return;
      }
      const previousTop = activeTopLevel();
      queueMicrotask(() => {
        jointIndex = targetJointIndex;
        const nextTop = activeTopLevel();
        if (!nextTop || nextTop.key === previousTop?.key) {
          return;
        }
        originalReplaceState(nextTop.state, "", nextTop.url);
        navTarget.dispatchEvent(new Event("currententrychange"));
        window.dispatchEvent(new PopStateEvent("popstate", { state: nextTop.state }));
      });
    };

    const fakeNavigation = Object.defineProperties(navTarget, {
      currentEntry: {
        enumerable: true,
        get() {
          return activeTopLevel();
        },
      },
      entries: {
        enumerable: true,
        value: () => jointEntries.filter((entry) => !entry.childFrame),
      },
      traverseTo: {
        enumerable: true,
        value(key: string): TraverseResult {
          traverseCalls.push(key);
          if (nextTraverseOverride) {
            const override = nextTraverseOverride;
            nextTraverseOverride = null;
            return override(key);
          }
          const targetJointIndex = jointEntries.findIndex(
            (entry) => !entry.childFrame && entry.key === key,
          );
          const committed = new Promise<void>((resolve) => {
            const previousTop = activeTopLevel();
            queueMicrotask(() => {
              jointIndex = targetJointIndex;
              const nextTop = activeTopLevel();
              if (nextTop && nextTop.key !== previousTop?.key) {
                originalReplaceState(nextTop.state, "", nextTop.url);
                navTarget.dispatchEvent(new Event("currententrychange"));
                window.dispatchEvent(new PopStateEvent("popstate", { state: nextTop.state }));
              }
              resolve();
            });
          });
          return { committed, finished: committed };
        },
      },
    });

    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: fakeNavigation,
    });

    Object.defineProperty(window.history, "length", {
      configurable: true,
      get: () => jointEntries.length - lengthLag,
    });

    const pushState = vi
      .spyOn(window.history, "pushState")
      .mockImplementation((state, title, url) => {
        const href = toUrlString(url);
        jointEntries.splice(jointIndex + 1);
        jointIndex += 1;
        jointEntries.push({ key: makeKey(), url: href, state });
        originalPushState(state, title, url);
      });

    const replaceState = vi
      .spyOn(window.history, "replaceState")
      .mockImplementation((state, title, url) => {
        const href = toUrlString(url);
        for (let i = jointIndex; i >= 0; i -= 1) {
          if (!jointEntries[i]!.childFrame) {
            jointEntries[i] = { ...jointEntries[i]!, url: href, state };
            break;
          }
        }
        originalReplaceState(state, title, url);
      });

    vi.spyOn(window.history, "go").mockImplementation((delta = 0) => {
      historyCalls.push(delta);
      if (delta === 0) {
        return;
      }
      traverseToJointIndex(jointIndex + delta);
    });

    vi.spyOn(window.history, "back").mockImplementation(() => {
      traverseToJointIndex(jointIndex - 1);
    });

    vi.spyOn(window.history, "forward").mockImplementation(() => {
      traverseToJointIndex(jointIndex + 1);
    });

    onTestFinished(() => {
      Reflect.deleteProperty(window.history, "length");
      Object.defineProperty(window, "navigation", {
        configurable: true,
        value: originalNavigation,
      });
    });

    return {
      historyCalls,
      traverseCalls,
      pushState,
      replaceState,
      seenCurrentEntryChanges,
      currentKey: () => activeTopLevel()?.key ?? "",
      pushChildFrameStep() {
        const top = activeTopLevel();
        jointEntries.splice(jointIndex + 1);
        jointIndex += 1;
        jointEntries.push({
          key: makeKey(),
          url: top?.url ?? window.location.href,
          state: top?.state ?? null,
          childFrame: true,
        });
      },
      setLengthLag(value: number) {
        lengthLag = value;
      },
      overrideNextTraverseTo(handler: (key: string) => TraverseResult) {
        nextTraverseOverride = handler;
      },
      trackCurrentEntryChange() {
        const onChange = () => {
          seenCurrentEntryChanges.push(window.location.pathname);
        };
        navTarget.addEventListener("currententrychange", onChange);
        onTestFinished(() => navTarget.removeEventListener("currententrychange", onChange));
      },
    };
  }

  function setupDrawerHistory(options?: { withNavigation?: boolean }) {
    stubMobileLayout(true);
    let open = false;
    const dismissCalls: boolean[] = [];
    const seenLocations: string[] = [];
    const initialUrl = window.location.href;
    onTestFinished(() => window.history.replaceState(null, "", initialUrl));
    const nav =
      options?.withNavigation === false
        ? null
        : installFakeNavigation(`${window.location.origin}/sessions`);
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
    nav?.trackCurrentEntryChange();
    onTestFinished(() => {
      unlisten();
      unbind();
    });
    history.push({ pathname: "/chat/main/a", search: "", hash: "" });
    return {
      history,
      dismissCalls,
      seenLocations,
      historyCalls: nav?.historyCalls ?? [],
      traverseCalls: nav?.traverseCalls ?? [],
      pushState: nav?.pushState,
      replaceState: nav?.replaceState,
      seenCurrentEntryChanges: nav?.seenCurrentEntryChanges ?? [],
      currentKey: () => nav?.currentKey() ?? "",
      pushChildFrameStep: () => nav?.pushChildFrameStep(),
      setLengthLag: (value: number) => nav?.setLengthLag(value),
      overrideNextTraverseTo: (handler: (key: string) => TraverseResult) =>
        nav?.overrideNextTraverseTo(handler),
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

  it("closes the drawer and returns to the current entry key on first Back, then leaves on second Back", async () => {
    const controller = setupDrawerHistory();
    const entryAKey = controller.currentKey();
    controller.pushState?.mockClear();
    controller.replaceState?.mockClear();

    controller.setOpen(true);

    const bounced = waitForPopState(2);
    window.history.back();
    await bounced;
    expect(controller.traverseCalls).toEqual([entryAKey]);
    expect(controller.historyCalls).toEqual([]);
    expect(controller.open).toBe(false);
    expect(controller.dismissCalls).toEqual([true]);
    expect(controller.pushState).not.toHaveBeenCalled();
    expect(controller.replaceState).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual([]);
    expect(controller.seenCurrentEntryChanges).toEqual([]);

    const left = waitForPopState();
    window.history.back();
    await left;
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.seenLocations).toEqual(["/sessions"]);
    expect(controller.seenCurrentEntryChanges).toEqual(["/sessions"]);
  });

  it("closes the drawer and finishes going back when a frame on the page has its own history steps", async () => {
    const controller = setupDrawerHistory();
    const frame = document.body.appendChild(document.createElement("iframe"));
    onTestFinished(() => frame.remove());
    controller.pushChildFrameStep();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    controller.setOpen(true);

    const popped = waitForPopState(1);
    window.history.go(-2);
    await popped;
    expect(controller.traverseCalls).toEqual([]);
    expect(controller.dismissCalls).toEqual([false]);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual(["/chat/main/a"]);
    expect(controller.seenCurrentEntryChanges).toEqual(["/chat/main/a"]);

    controller.history.push({ pathname: "/usage", search: "", hash: "" });
    expect(window.location.pathname).toBe("/usage");
  });

  it.each([
    ["the frame with its own history steps is gone", true, false],
    ["a frame on the page has no history steps", false, true],
  ])("returns to the current entry when %s", async (_name, stepped, framed) => {
    const controller = setupDrawerHistory();
    if (framed) {
      const frame = document.body.appendChild(document.createElement("iframe"));
      onTestFinished(() => frame.remove());
    }
    if (stepped) {
      controller.pushChildFrameStep();
    }
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    const entryBKey = controller.currentKey();
    controller.setOpen(true);

    const bounced = waitForPopState(2);
    window.history.go(stepped ? -2 : -1);
    await bounced;
    expect(controller.traverseCalls).toEqual([entryBKey]);
    expect(controller.dismissCalls).toEqual([true]);
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual([]);
    expect(controller.seenCurrentEntryChanges).toEqual([]);
  });

  it.each([
    ["a frame added a history step on an earlier page", 1, 0],
    ["the history length lags behind a push", 0, 1],
  ])("closes only the drawer when %s", async (_name, frameSteps, lag) => {
    const controller = setupDrawerHistory();
    const frame = document.body.appendChild(document.createElement("iframe"));
    onTestFinished(() => frame.remove());
    if (frameSteps) {
      controller.pushChildFrameStep();
    }
    controller.setLengthLag(lag);
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    controller.setLengthLag(0);
    controller.history.push({ pathname: "/chat/main/c", search: "", hash: "" });
    controller.setOpen(true);

    const bounced = waitForPopState(2);
    window.history.back();
    await bounced;
    expect(controller.dismissCalls).toEqual([true]);
    expect(window.location.pathname).toBe("/chat/main/c");
    expect(controller.seenLocations).toEqual([]);
  });

  it("closes the drawer once when history jumps back over several pages", async () => {
    const controller = setupDrawerHistory();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    const entryBKey = controller.currentKey();
    controller.setOpen(true);

    const bounced = waitForPopState(2);
    window.history.go(-2);
    await bounced;
    expect(controller.traverseCalls).toEqual([entryBKey]);
    expect(controller.dismissCalls).toEqual([true]);
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual([]);
  });

  it.each([
    ["shows the page the browser is on", undefined, "/sessions", ["/sessions"]],
    ["opens the page that was waiting", "push", "/usage", []],
    [
      "keeps the earlier page when a replacement was waiting",
      "replace",
      "/sessions",
      ["/sessions"],
    ],
  ] as const)("%s when traverseTo rejects", async (_name, queued, pathname, seen) => {
    const controller = setupDrawerHistory();
    controller.setOpen(true);
    let reject!: (reason?: unknown) => void;
    const failure = new Promise((_resolve, rejectFailure) => {
      reject = rejectFailure;
    });
    controller.overrideNextTraverseTo(() => ({ committed: failure, finished: failure }));

    const firstPop = waitForPopState(1);
    window.history.back();
    await firstPop;
    if (queued) {
      controller.history[queued]({ pathname: "/usage", search: "", hash: "" });
    }
    expect(window.location.pathname).toBe("/sessions");

    reject(new Error("blocked"));
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.seenLocations).toEqual(seen);
    expect(window.location.pathname).toBe(pathname);
    expect(controller.history.location().pathname).toBe(pathname);
  });

  it("ignores a stale traverseTo rejection after a second Back cancels the pending return", async () => {
    const controller = setupDrawerHistory();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    controller.setOpen(true);
    let rejectFirst!: (reason?: unknown) => void;
    controller.overrideNextTraverseTo(() => ({
      committed: new Promise((_resolve, reject) => {
        rejectFirst = reject;
      }),
      finished: new Promise((_resolve, reject) => {
        rejectFirst = reject;
      }),
    }));

    const firstPop = waitForPopState(1);
    window.history.back();
    await firstPop;
    expect(window.location.pathname).toBe("/chat/main/a");

    const secondPop = waitForPopState(1);
    window.history.back();
    await secondPop;
    expect(window.location.pathname).toBe("/sessions");

    controller.history.push({ pathname: "/usage", search: "", hash: "" });
    rejectFirst(new Error("stale"));
    await Promise.resolve();
    await Promise.resolve();

    expect(controller.seenLocations).toEqual(["/sessions"]);
    expect(window.location.pathname).toBe("/usage");
  });

  it("preserves the Forward branch when Back closes the drawer", async () => {
    const controller = setupDrawerHistory();
    controller.history.push({ pathname: "/chat/main/b", search: "", hash: "" });
    const backToA = waitForPopState();
    window.history.back();
    await backToA;
    controller.seenLocations.length = 0;
    controller.seenCurrentEntryChanges.length = 0;

    controller.setOpen(true);
    const bounced = waitForPopState(2);
    window.history.back();
    await bounced;
    expect(controller.open).toBe(false);
    expect(window.location.pathname).toBe("/chat/main/a");
    expect(controller.seenLocations).toEqual([]);
    expect(controller.seenCurrentEntryChanges).toEqual([]);

    const forwardToB = waitForPopState();
    window.history.forward();
    await forwardToB;
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual(["/chat/main/b"]);
    expect(controller.seenCurrentEntryChanges).toEqual(["/chat/main/b"]);
  });

  it("preserves a live replacement query and clears previous history state when Back closes the drawer", async () => {
    const controller = setupDrawerHistory();
    window.history.replaceState({ openclawDashboardReturn: "dash-1" }, "", "/chat/main/a");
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
    controller.seenCurrentEntryChanges.length = 0;

    controller.setOpen(true);
    const forward = waitForPopState();
    window.history.forward();
    await forward;

    expect(controller.open).toBe(false);
    expect(controller.dismissCalls).toEqual([false]);
    expect(window.location.pathname).toBe("/chat/main/b");
    expect(controller.seenLocations).toEqual(["/chat/main/b"]);
    expect(controller.seenCurrentEntryChanges).toEqual(["/chat/main/b"]);
  });

  it("leaves Back untouched when window.navigation is unavailable", async () => {
    const controller = setupDrawerHistory({ withNavigation: false });
    controller.setOpen(true);
    const back = waitForPopState();
    window.history.back();
    await back;
    expect(controller.open).toBe(true);
    expect(controller.dismissCalls).toEqual([]);
    expect(window.location.pathname).toBe("/sessions");
    expect(controller.seenLocations).toEqual(["/sessions"]);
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
      expect(controller.seenCurrentEntryChanges).toEqual(["/sessions"]);
      document.documentElement.classList.remove("openclaw-native-desktop");
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_WEB_CHROME__");
      Reflect.deleteProperty(window, "__OPENCLAW_NATIVE_EMBED__");
      setNativeControlHost(false);
      vi.restoreAllMocks();
    }
  });
});
