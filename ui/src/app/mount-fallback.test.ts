import { readFile } from "node:fs/promises";
import path from "node:path";
import { createComponent } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inlineControlUiStatusSidebar } from "../../config/control-ui-status-sidebar.ts";
import { ConnectingSplash } from "../components/solid/loading-skeleton.tsx";
import { mountSolid } from "../test-helpers/mount-solid.ts";

const indexHtmlPath = path.resolve(
  process.cwd(),
  path.basename(process.cwd()) === "ui" ? "index.html" : "ui/index.html",
);
type TestWindow = Window & typeof globalThis;
const mountTimeoutMs = 12_000;

let html: string;
beforeEach(async () => {
  html = await readFile(indexHtmlPath, "utf8");
});

function createIsolatedWindow(url?: string, fetch?: TestWindow["fetch"]): TestWindow {
  const frame = document.createElement("iframe");
  if (url) {
    frame.src = url;
  }
  document.body.append(frame);
  const win = frame.contentWindow as TestWindow | null;
  if (!win) {
    throw new Error("failed to create isolated frame window");
  }
  if (url) {
    win.document.open();
    win.document.write("<!doctype html><html><head></head><body></body></html>");
    win.document.close();
  }
  if (fetch) {
    Object.defineProperty(win, "fetch", { configurable: true, value: fetch });
  }
  return win;
}

function installShell(window: TestWindow, marker = "openclaw-mount-fallback"): void {
  const parsed = new window.DOMParser().parseFromString(html, "text/html");
  window.document.head.innerHTML = parsed.head.innerHTML;
  window.document.body.innerHTML = parsed.body.innerHTML;

  const script = Array.from(parsed.querySelectorAll<HTMLScriptElement>("script:not([src])")).find(
    (candidate) => candidate.textContent?.includes(marker),
  );
  if (!script?.textContent) {
    throw new Error(`Expected inline ${marker} script in index.html`);
  }
  // A test window can't navigate, so tests that need it count the calls.
  const counted = "(window.testNavigations ??= []).push(";
  window.eval(script.textContent.replace("window.location.replace(", counted));
}

const navigations = (win: TestWindow) =>
  (win as { testNavigations?: string[] }).testNavigations ?? [];

function fallbackElement(win: TestWindow) {
  const element = win.document.getElementById("openclaw-mount-fallback");
  expect(element).toBeInstanceOf(win.HTMLElement);
  return element!;
}

function boot(fetch?: TestWindow["fetch"], url?: string, ready?: DocumentReadyState) {
  const win = createIsolatedWindow(url, fetch);
  if (ready) {
    vi.spyOn(win.document, "readyState", "get").mockReturnValue(ready);
  }
  installShell(win);
  return win;
}

const rendered = (win: TestWindow) =>
  win.dispatchEvent(new win.Event("openclaw-control-ui-rendered"));

function pendingProbe(stalled = true) {
  const win = createIsolatedWindow();
  const signals: AbortSignal[] = [];
  const fetch = vi.fn((_url: string, init?: RequestInit) => {
    if (!stalled) {
      return Promise.reject(new Error("gateway unavailable"));
    }
    const signal = init?.signal;
    if (!(signal instanceof win.AbortSignal)) {
      throw new Error("Expected recovery abort signal");
    }
    signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("request aborted")), { once: true });
    });
  });
  Object.defineProperty(win, "fetch", { configurable: true, value: fetch });
  return { win, fetch, signals };
}

describe("Control UI document shell", () => {
  it("explains how to recover when module scripts cannot run", () => {
    const win = createIsolatedWindow();
    const parsed = new win.DOMParser().parseFromString(html, "text/html");
    win.document.body.innerHTML = parsed.body.innerHTML;
    for (const script of parsed.querySelectorAll("script[nomodule]")) {
      win.eval(script.textContent ?? "");
    }
    expect(win.document.body.textContent).toContain("This browser is not supported");
    expect(win.document.body.textContent).toContain("update your system WebView");
    expect(win.document.querySelector("openclaw-app")).toBeNull();
    expect(win.getComputedStyle(win.document.querySelector("main")!).color).toBe(
      "rgb(244, 244, 245)",
    );
    win.frameElement?.remove();
  });

  it("reuses the recovery sidebar artwork in the connecting frame", () => {
    const source = new DOMParser()
      .parseFromString(inlineControlUiStatusSidebar(html), "text/html")
      .getElementById("openclaw-status-sidebar")!;
    const recoverySidebar = document.importNode(source, true);
    document.body.append(recoverySidebar);
    const mounted = mountSolid(() => createComponent(ConnectingSplash, {}));
    try {
      const connectingSidebar = mounted.container.querySelector(".connect-splash__sidebar");
      expect(connectingSidebar?.innerHTML.trim()).toBe(recoverySidebar.innerHTML.trim());
      expect(connectingSidebar?.querySelector('[data-status-rail-item="pages"]')).not.toBeNull();
      expect(recoverySidebar.children.length).toBe(2);
    } finally {
      mounted.unmount();
      recoverySidebar.remove();
    }
  });

  it.each([
    ["/new", "", "new"],
    ["/new/?agent=main", "", "new"],
    ["/sessions", "", "sessions"],
    ["/settings/sessions", "", "sessions"],
    ["/settings", "", "settings"],
    ["/settings/appearance", "", "settings"],
    ["/automations", "", "cron"],
    ["/cron", "", "cron"],
    ["/control/new", "/control", "new"],
    ["/control/settings/appearance", "/control", "settings"],
    ["/control/chat/main", "/control", "chat"],
    ["/chat/main", "", "chat"],
    ["/chat/main?catalog=example", "", "other"],
    ["/chat/new", "", "chat"],
    ["/newest", "", "other"],
  ])("keeps the first static and Solid frames matched for %s", (route, basePath, expected) => {
    const win = createIsolatedWindow(`http://localhost:3000${route}`);
    win.document.documentElement.setAttribute("data-openclaw-control-ui-base-path", basePath);
    installShell(win, "__zod_globalConfig");
    expect(win.document.documentElement.getAttribute("data-openclaw-boot-route")).toBe(expected);

    const previousUrl = window.location.href;
    const previousBase = document.documentElement.getAttribute(
      "data-openclaw-control-ui-base-path",
    );
    window.history.replaceState(null, "", route);
    document.documentElement.setAttribute("data-openclaw-control-ui-base-path", basePath);
    const mounted = mountSolid(() => createComponent(ConnectingSplash, { status: "Loading" }));
    try {
      expect(mounted.container.querySelector("main")?.dataset.route).toBe(expected);
      expect(mounted.container.querySelector("main")?.hasAttribute("data-chat")).toBe(
        expected === "chat",
      );
    } finally {
      mounted.unmount();
      window.history.replaceState(null, "", previousUrl);
      if (previousBase === null) {
        document.documentElement.removeAttribute("data-openclaw-control-ui-base-path");
      } else {
        document.documentElement.setAttribute("data-openclaw-control-ui-base-path", previousBase);
      }
      win.frameElement?.remove();
    }
  });

  it.for([
    { name: "fresh Navigation API", nav: "push", hold: false },
    { name: "fresh timing entry", timing: "navigate", hold: false },
    { name: "fresh legacy navigation", legacy: 0, hold: false },
    { name: "reload", nav: "reload", hold: true },
    { name: "reload with unreadable settings", nav: "reload", settings: "{", hold: true },
    { name: "history traversal", nav: "traverse", hold: true },
    { name: "unknown navigation", hold: true },
    { name: "replace/back", nav: "replace", timing: "back_forward", legacy: 2, hold: true },
    { name: "push/back", nav: "push", timing: "back_forward", hold: true },
    { name: "conflicting legacy traversal", timing: "navigate", legacy: 2, hold: true },
    { name: "fresh replace", nav: "replace", timing: "navigate", legacy: 0, hold: false },
    { name: "recovery", nav: "replace", timing: "navigate", legacy: 0, recovery: true, hold: true },
    { name: "timing exception on reload", nav: "reload", throws: true, hold: true },
  ])("preserves cached chat startup for $name", (test, { onTestFinished }) => {
    const query = test.recovery ? "?openclaw_mount_recovery=1700000000000" : "";
    const win = createIsolatedWindow("https://gateway.example.test/chat/main/saved" + query);
    onTestFinished(() => win.frameElement?.remove());
    const scope = "wss://gateway.example.test";
    Object.assign(win, { navigation: test.nav && { activation: { navigationType: test.nav } } });
    if (test.settings) {
      win.localStorage.setItem("openclaw.control.settings.v1:" + scope, test.settings);
    }
    Object.assign(win.performance, {
      navigation: test.legacy === undefined ? undefined : { type: test.legacy },
      getEntriesByType() {
        if (test.throws) {
          throw new Error("Navigation timing unavailable");
        }
        return test.timing ? [{ type: test.timing }] : [];
      },
    });
    win.localStorage.setItem("openclaw.control.bootRecord.v1:" + scope, "{}");
    installShell(win, "__zod_globalConfig");
    const root = win.document.documentElement;
    expect(root.hasAttribute("data-openclaw-boot-reload")).toBe(test.hold);
    expect(root.getAttribute("data-openclaw-warm-frame")).toBe(test.hold ? "holding" : null);
  });

  it.each(["load", "error"])("activates the nonblocking entry stylesheet on %s", (eventType) => {
    const win = createIsolatedWindow();
    installShell(win, "__zod_globalConfig");
    const link = win.document.createElement("link");
    link.id = "openclaw-boot-styles";
    link.rel = "stylesheet";
    link.media = "print";
    win.document.head.append(link);
    link.dispatchEvent(new win.Event(eventType));
    expect(link.media).toBe("all");
  });

  function startupInput(onTestFinished: (dispose: () => void) => void) {
    const win = createIsolatedWindow();
    onTestFinished(() => win.frameElement?.remove());
    win.document.documentElement.setAttribute("data-openclaw-boot-chat", "");
    installShell(win, "data-submit-queued");
    const input = win.document.querySelector("textarea")!;
    const edit = (inputType: string, value: string) => {
      input.dispatchEvent(new win.InputEvent("beforeinput", { inputType }));
      input.value = value;
      input.dispatchEvent(new win.InputEvent("input", { inputType }));
    };
    return { win, input, edit };
  }

  it("recognizes only a completed full replacement of restored startup text", ({
    onTestFinished,
  }) => {
    const { win, input, edit } = startupInput(onTestFinished);
    input.value = "Restored draft";
    expect(input.hasAttribute("data-typed")).toBe(false);
    const replace = (start: number) => {
      input.setSelectionRange(start, input.value.length);
      input.dispatchEvent(new win.InputEvent("beforeinput", { inputType: "insertText" }));
      expect(input.hasAttribute("data-typed")).toBe(false);
      input.setRangeText("New text");
      input.dispatchEvent(new win.InputEvent("input", { inputType: "insertText" }));
    };
    replace(3);
    expect(input.hasAttribute("data-typed")).toBe(false);
    replace(2);
    expect(input.hasAttribute("data-typed")).toBe(false);
    replace(0);
    expect(input.value).toBe("New text");
    expect(input.hasAttribute("data-typed")).toBe(true);
    expect(input.autocomplete).toBe("off");
    edit("insertFromPaste", "New text and more");
    edit("historyUndo", "New text");
    expect(input.hasAttribute("data-typed")).toBe(true);
    edit("historyUndo", "ReNew text");
    expect(input.hasAttribute("data-typed")).toBe(false);
    input.select();
    edit("historyUndo", "ResNew text");
    expect(input.hasAttribute("data-typed")).toBe(false);
    edit("historyUndo", "Restored draft");
    expect(input.hasAttribute("data-typed")).toBe(false);
    input.select();
    edit("historyRedo", "ResNew text");
    expect(input.hasAttribute("data-typed")).toBe(false);
  });

  it("keeps grouped Undo and Redo tied to the text actually typed on this page", ({
    onTestFinished,
  }) => {
    const { input, edit } = startupInput(onTestFinished);
    input.value = "Old";
    for (const value of ["Ol", "O", ""]) {
      edit("deleteContentBackward", value);
    }
    edit("insertText", "New");
    expect(input.hasAttribute("data-typed")).toBe(true);
    edit("historyUndo", "Old");
    expect(input.hasAttribute("data-typed")).toBe(false);
    edit("historyRedo", "New");
    expect(input.hasAttribute("data-typed")).toBe(true);
  });

  it("keeps fresh typing after Undo but does not queue Enter at composition end", ({
    onTestFinished,
  }) => {
    const { win, input, edit } = startupInput(onTestFinished);
    const enter = () => input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter" }));
    edit("insertText", "Fresh note");
    enter();
    expect(input.hasAttribute("data-submit-queued")).toBe(true);
    edit("historyUndo", "Fresh");
    expect(input.hasAttribute("data-typed")).toBe(true);
    expect(input.hasAttribute("data-submit-queued")).toBe(false);
    input.dispatchEvent(new win.CompositionEvent("compositionend"));
    enter();
    expect(input.hasAttribute("data-submit-queued")).toBe(false);
  });

  it("requests the web app manifest with credentials", async () => {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    const manifest = parsed.querySelector<HTMLLinkElement>('link[rel="manifest"]');

    expect(manifest?.getAttribute("crossorigin")).toBe("use-credentials");
  });
});

describe("Control UI mount fallback", () => {
  it("removes only the native-auth navigation hint before the app starts", async () => {
    const win = boot(
      undefined,
      "http://localhost:3000/settings/connection?openclaw_http_auth=1&view=compact#details",
    );
    expect(win.location).toMatchObject({
      pathname: "/settings/connection",
      search: "?view=compact",
      hash: "#details",
    });
    rendered(win);
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("paints Dash light before the app stylesheet loads", async () => {
    const win = createIsolatedWindow("http://localhost:3000/");
    win.localStorage.clear();
    win.localStorage.setItem(
      "openclaw.control.settings.v1:ws://" + win.location.host,
      JSON.stringify({ theme: "dash", themeMode: "light" }),
    );
    installShell(win, "var THEMES = {");

    expect(win.document.documentElement.dataset.theme).toBe("dash-light");
    expect(
      [win.document.documentElement, win.document.body].map(
        (element) => win.getComputedStyle(element).backgroundColor,
      ),
    ).toEqual(["rgb(232, 226, 220)", "rgb(232, 226, 220)"]);
  });

  it("keeps the fallback visible until the app completes its first render", async () => {
    const win = boot();
    if (!win.customElements.get("openclaw-app")) {
      win.customElements.define("openclaw-app", class extends win.HTMLElement {});
    }
    await win.customElements.whenDefined("openclaw-app");
    await vi.advanceTimersByTimeAsync(mountTimeoutMs);

    const fallback = fallbackElement(win);
    expect(fallback.hidden).toBe(false);
    expect([...win.document.body.classList]).toEqual(["openclaw-mount-fallback-active"]);

    rendered(win);

    expect(fallback.hidden).toBe(true);
    expect([...win.document.body.classList]).toEqual([]);
  });

  it("probes a cache-busted current document when the original bundle did not start", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: false });
    const win = boot(fetch);

    await vi.advanceTimersByTimeAsync(mountTimeoutMs);
    expect(fetch).toHaveBeenCalledOnce();

    expect(fetch).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("openclaw_mount_recovery="),
      expect.objectContaining({
        cache: "no-store",
        credentials: "same-origin",
        signal: expect.any(win.AbortSignal),
      }),
    );
  });

  it("gives a slow module download a fresh grace window after DOMContentLoaded", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    const win = createIsolatedWindow(undefined, fetch);
    const readyState = vi.spyOn(win.document, "readyState", "get").mockReturnValue("loading");
    installShell(win);
    await vi.advanceTimersByTimeAsync(mountTimeoutMs + 1_000);
    expect(fetch).not.toHaveBeenCalled();
    readyState.mockReturnValue("interactive");
    win.document.dispatchEvent(new win.Event("DOMContentLoaded"));
    await vi.advanceTimersByTimeAsync(mountTimeoutMs - 1);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("waits for the entry stylesheet before starting failed-mount recovery", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    const win = boot(fetch, undefined, "loading");
    const styles = win.document.createElement("link");
    styles.id = "openclaw-boot-styles";
    styles.media = "print";
    win.document.head.append(styles);
    win.document.dispatchEvent(new win.Event("DOMContentLoaded"));
    await vi.advanceTimersByTimeAsync(mountTimeoutMs + 1_000);
    expect(fetch).not.toHaveBeenCalled();
    styles.dispatchEvent(new win.Event("load"));
    await vi.advanceTimersByTimeAsync(mountTimeoutMs);
    expect(fetch).toHaveBeenCalledOnce();
  });

  // Safari reuses a failed import until the file has been fetched past its cache.
  it("fetches fresh startup files before it reloads, as soon as the app import fails", async () => {
    const files = Promise.withResolvers<Response>();
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes("openclaw_mount_recovery=")
        ? Promise.resolve({ ok: true } as Response)
        : files.promise,
    );
    const win = boot(fetch as never, "http://localhost:3000/settings", "interactive");
    // Only the import map names the app's own file on most pages.
    const map = win.document.createElement("script");
    map.type = "importmap";
    map.textContent = JSON.stringify({
      imports: { "./assets/_1_.js": "/assets/main.runtime-12345678.js" },
    });
    win.document.head.append(map);
    // A stylesheet can be named only by its link.
    for (const [rel, href] of [
      ["stylesheet", "/assets/boot-12345678.css"],
      ["preload", "/assets/chat-12345678.css"],
    ]) {
      const link = win.document.createElement("link");
      Object.assign(link, { rel, href });
      if (rel === "preload") {
        link.setAttribute("as", "style");
      }
      win.document.head.append(link);
    }
    const failed = "http://localhost:3000/src/main.runtime.ts";
    win.dispatchEvent(new win.CustomEvent("openclaw-control-ui-import-failed", { detail: failed }));
    await vi.advanceTimersByTimeAsync(0);
    const refreshed = fetch.mock.calls.filter(([url]) => url.includes("/assets/"));
    expect(refreshed).toEqual(
      ["main.runtime-12345678.js", "boot-12345678.css", "chat-12345678.css"].map((name) => [
        `http://localhost:3000/assets/${name}`,
        expect.objectContaining({ cache: "reload" }),
      ]),
    );
    expect(fetch.mock.calls.map(([url]) => url)).toContain(failed);
    expect(fallbackElement(win).hidden).toBe(false);
  });

  it.each(["arrive", "stall"])("reloads exactly once when its fresh files %s", async (outcome) => {
    const file = Promise.withResolvers<Response>();
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes("openclaw_mount_recovery=")
        ? Promise.resolve({ ok: true } as Response)
        : file.promise.then((response) => response.clone()),
    );
    const win = boot(fetch as never, "http://localhost:3000/chat", "complete");
    win.dispatchEvent(
      new win.CustomEvent("openclaw-control-ui-import-failed", { detail: "/a.js" }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(navigations(win)).toEqual([]);
    const before = fetch.mock.calls.length;
    if (outcome === "stall") {
      // Once more after checking that OpenClaw answers, then it reloads regardless.
      await vi.advanceTimersByTimeAsync(mountTimeoutMs);
      expect(navigations(win)).toEqual([]);
      await vi.advanceTimersByTimeAsync(mountTimeoutMs);
      expect(navigations(win)).toHaveLength(1);
    }
    file.resolve(new Response("fresh"));
    await vi.advanceTimersByTimeAsync(0);
    expect(navigations(win)).toEqual([expect.stringContaining("openclaw_mount_recovery=1")]);
    // A slow navigation isn't started again.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(navigations(win)).toHaveLength(1);
    if (outcome === "arrive") {
      expect(fetch.mock.calls.length).toBe(before);
    }
  });

  it.each(["arrive", "fail"])(
    "reloads when Reload is pressed and its files %s",
    async (outcome) => {
      const fetch = vi.fn((_url: string, _init?: RequestInit) =>
        outcome === "arrive"
          ? Promise.resolve(new Response("fresh"))
          : Promise.resolve(new Response("", { status: 401 })),
      );
      const win = boot(
        fetch as never,
        "http://localhost:3000/?openclaw_mount_recovery=3",
        "complete",
      );
      win.dispatchEvent(
        new win.CustomEvent("openclaw-control-ui-import-failed", { detail: "/a.js" }),
      );
      expect(navigations(win)).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      win.document.getElementById("openclaw-mount-retry")!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetch.mock.calls.map(([url]) => url)).toContain("/a.js");
      expect(fetch.mock.calls.every(([, init]) => init!.cache === "reload")).toBe(true);
      // A failure still leaves the page, so the browser can show a proxy's sign-in.
      expect(navigations(win)).toEqual([expect.stringContaining("openclaw_mount_recovery=1")]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(navigations(win)).toEqual([expect.stringContaining("openclaw_mount_recovery=1")]);
    },
  );

  it("stays while the connection is gone after a failed refresh, and reloads once it's back", async () => {
    let online = true;
    let back = false;
    const fetch = vi.fn((url: string, _init?: RequestInit) => {
      // The connection drops right after the page's own check.
      const answers = online && (back || url.includes("openclaw_mount_recovery="));
      return answers ? Promise.resolve(new Response("ok")) : Promise.reject(new Error("offline"));
    });
    const win = boot(fetch as never, "http://localhost:3000/chat", "complete");
    win.dispatchEvent(
      new win.CustomEvent("openclaw-control-ui-import-failed", { detail: "/a.js" }),
    );
    await vi.advanceTimersByTimeAsync(0);
    online = false;
    await vi.advanceTimersByTimeAsync(mountTimeoutMs + 20_000);
    expect(navigations(win)).toEqual([]);
    expect(fallbackElement(win).textContent).toContain("Trying again automatically.");
    online = back = true;
    fetch.mockClear();
    await vi.advanceTimersByTimeAsync(15_000);
    // The failed file is fetched first, or Safari would fail again on the next page.
    expect(fetch.mock.calls.map(([url]) => url)).toContain("/a.js");
    expect(navigations(win)).toHaveLength(1);
  });

  it.each([
    ["is refused", () => Promise.reject(new Error("refused"))],
    ["answers with an error", () => Promise.resolve(new Response("", { status: 503 }))],
  ])("waits before it reloads when a startup file %s", async (_name, answer) => {
    const fetch = vi.fn((url: string, _init?: RequestInit) =>
      url.includes("openclaw_mount_recovery=") ? Promise.resolve(new Response("ok")) : answer(),
    );
    const win = boot(fetch as never, "http://localhost:3000/chat", "complete");
    win.dispatchEvent(
      new win.CustomEvent("openclaw-control-ui-import-failed", { detail: "/a.js" }),
    );
    await vi.advanceTimersByTimeAsync(mountTimeoutMs - 1000);
    expect(navigations(win)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(navigations(win)).toHaveLength(1);
  });

  it("reloads an app that is only slow without fetching its files again", async () => {
    const fetch = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response("ok")));
    const win = boot(fetch as never, "http://localhost:3000/chat", "complete");
    await vi.advanceTimersByTimeAsync(mountTimeoutMs);
    expect(navigations(win)).toHaveLength(1);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining("openclaw_mount_recovery=1"),
    ]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(navigations(win)).toHaveLength(1);
  });

  it("leaves an app that started after all alone when Reload was pressed", async () => {
    const files = Promise.withResolvers<Response>();
    const fetch = vi.fn((_url: string, _init?: RequestInit) => files.promise);
    const win = boot(
      fetch as never,
      "http://localhost:3000/?openclaw_mount_recovery=3",
      "complete",
    );
    win.dispatchEvent(
      new win.CustomEvent("openclaw-control-ui-import-failed", { detail: "/a.js" }),
    );
    win.document.getElementById("openclaw-mount-retry")!.click();
    const signal = fetch.mock.calls[0]![1]!.signal!;
    rendered(win);
    expect(signal.aborted).toBe(true);
  });

  it("stops and offers Reload after its last automatic reload", async () => {
    const fetch = vi.fn();
    const win = boot(
      fetch as never,
      "http://localhost:3000/?openclaw_mount_recovery=3",
      "complete",
    );
    await vi.advanceTimersByTimeAsync(mountTimeoutMs);
    expect(fallbackElement(win).textContent).toContain("The app didn’t load in this tab.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([2, 3])("bounds recovery navigations after attempt %s", async (attempt) => {
    const fetch = vi.fn().mockRejectedValue(new Error("offline"));
    boot(fetch, `http://localhost:3000/?openclaw_mount_recovery=${attempt}`, "complete");
    await vi.advanceTimersByTimeAsync(mountTimeoutMs);
    if (attempt < 3) {
      expect(fetch).toHaveBeenCalledOnce();
      expect(new URL(fetch.mock.calls[0]![0]).searchParams.get("openclaw_mount_recovery")).toBe(
        String(attempt + 1),
      );
    } else {
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("keeps browser guidance recovery manual and preserves fallback artwork", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true });
    const win = boot(fetch);

    win.dispatchEvent(new win.Event("openclaw-control-ui-unsupported-browser"));
    await vi.advanceTimersByTimeAsync(mountTimeoutMs * 3);

    expect(fetch).not.toHaveBeenCalled();
    expect(win.document.getElementById("openclaw-mount-fallback")?.hidden).toBe(true);
    win.dispatchEvent(new win.Event("openclaw-control-ui-unsupported-browser-failed"));

    expect(fallbackElement(win).hidden).toBe(false);
    expect(win.document.body.textContent).toContain("Browser guidance didn’t load");
    for (const use of win.document.querySelectorAll("svg use")) {
      expect(win.document.querySelector(use.getAttribute("href")!)).not.toBeNull();
    }
  });

  it.each(["first render", "unsupported browser"])(
    "retires a pending recovery probe on %s",
    async (action) => {
      const { win, fetch } = pendingProbe();
      installShell(win);
      await vi.advanceTimersByTimeAsync(mountTimeoutMs);
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

      win.dispatchEvent(
        new win.Event(
          action === "first render"
            ? "openclaw-control-ui-rendered"
            : "openclaw-control-ui-unsupported-browser",
        ),
      );
      expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(fetch).toHaveBeenCalledOnce();
      expect(win.document.getElementById("openclaw-mount-fallback")?.hidden).toBe(true);
    },
  );

  it.each([false, true])("keeps retrying beyond six failures (stalled: %s)", async (stalled) => {
    const { win, fetch, signals } = pendingProbe(stalled);
    const unregister = vi.fn().mockResolvedValue(true);
    const getRegistrations = vi.fn().mockResolvedValue([{ unregister }]);
    Object.defineProperty(win.navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations },
    });
    installShell(win);
    await vi.advanceTimersByTimeAsync(stalled ? 200_000 : 120_000);
    expect(fetch.mock.calls.length).toBeGreaterThan(6);
    expect(unregister).not.toHaveBeenCalled();
    expect(getRegistrations).not.toHaveBeenCalled();
    if (stalled) {
      expect(signals.slice(0, 6).every((signal) => signal.aborted)).toBe(true);
    } else {
      const summary = win.document.getElementById("openclaw-mount-fallback-summary");
      expect(summary).toBeInstanceOf(win.HTMLParagraphElement);
      expect(summary?.textContent).toContain("Trying again automatically");
    }
    rendered(win);
    if (stalled) {
      expect(signals.every((signal) => signal.aborted)).toBe(true);
    }
  });
});
