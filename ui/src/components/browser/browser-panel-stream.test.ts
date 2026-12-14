import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import {
  type BrowserRequestEnvelope,
  createBrowserClient,
  createBrowserPanelTestTab,
  createInspectedNode,
  createPointer,
  stubScreenshotMedia,
} from "./browser-panel-controller-test-support.ts";
import type { BrowserPanel } from "./browser-panel-owner.ts";
import {
  decoded,
  deferImages,
  flush,
  PAGE_URL,
  ready,
  minted,
  StartupSocket,
  receive,
  streamFixture,
} from "./browser-panel-stream.test-support.ts";
import { screencastFrame, TestScreencastSocket } from "./browser-screencast-test-support.ts";
import { fakeNativeBrowser, nativeTab } from "./test-helpers/native-browser.ts";

const NEXT_URL = "https://example.test/next";
const otherRoute = { target: "host", profile: "other", targetId: "raw-tab-a" } as const;
const nextPage = { url: NEXT_URL, title: "Next" };
const nextMeta = JSON.stringify({ type: "meta", ...nextPage });
const nextReady = JSON.stringify({ type: "ready", targetId: "raw-a", ...nextPage });
const screenshotAt = (path: string) => ({ path, targetId: "raw-a", url: PAGE_URL });
function expectFrame(panel: BrowserPanel, index: number, url = PAGE_URL, metrics?: object) {
  const expected = { dataUrl: `blob:frame-${index}`, url };
  expect(panel.view).toMatchObject(metrics ? { ...expected, metrics } : expected);
}
type Calls = (path: string) => unknown[];
async function advance(ms: number, calls: Calls, streams: number) {
  await vi.advanceTimersByTimeAsync(ms);
  expect(calls("/screencast")).toHaveLength(streams);
}
describe("Browser panel streaming", () => {
  const { setup, sockets, createdUrls, revokedUrls } = streamFixture(TestScreencastSocket);

  function setupScreenshot() {
    const screenshot = createDeferred<unknown>();
    return {
      screenshot,
      ...setup(async (request) =>
        request.path === "/screenshot" ? screenshot.promise : undefined,
      ),
    };
  }

  async function start(controller: BrowserPanel) {
    const pending = controller.refreshAll();
    await flush();
    const socket = sockets.at(-1)!;
    socket.receive(ready);
    socket.receive(screencastFrame());
    await pending;
    await flush();
    return socket;
  }

  async function live() {
    const state = setup();
    return { ...state, socket: await start(state.controller) };
  }
  type LiveStream = Awaited<ReturnType<typeof live>>;

  it("streams over the remote-access loader's socket when one carries the page", async () => {
    const root = document.documentElement;
    root.setAttribute("data-openclaw-id-enabled", "true");
    root.setAttribute("data-openclaw-control-ui-base-path", "");
    const carried: TestScreencastSocket[] = [];
    const createWebSocket = vi.fn((url: string) => {
      const socket = new TestScreencastSocket(url);
      carried.push(socket);
      return socket as unknown as WebSocket;
    });
    vi.stubGlobal("__openclawTransport", { createWebSocket });
    try {
      const { controller } = setup();
      const pending = controller.refreshAll();
      await flush();
      expect(sockets).toHaveLength(0);
      expect(createWebSocket).toHaveBeenCalledOnce();
      expect(createWebSocket.mock.calls[0]?.[0]).toMatch(/\/browser\/screencast\?token=token$/);
      carried[0]!.receive(ready);
      carried[0]!.receive(screencastFrame());
      await pending;
      await flush();
      expectFrame(controller, 0);
    } finally {
      root.removeAttribute("data-openclaw-id-enabled");
      root.removeAttribute("data-openclaw-control-ui-base-path");
    }
  });

  it("consumes a remote click or Escape while a native passkey request blocks the tab", async () => {
    const { controller, socket, calls } = await live();
    await receive(
      socket,
      JSON.stringify({ type: "meta", url: PAGE_URL, title: "Page", passkeyPending: true }),
    );
    expect(controller.passkeyPending).toBe(true);
    controller.input.handleStageClick(new MouseEvent("click"));
    await flush();
    controller.input.handleViewportKeydown(new KeyboardEvent("keydown", { key: "Escape" }));
    await flush();
    expect(calls("/operator/input").map(([, request]) => request)).toEqual([
      expect.objectContaining({
        body: { targetId: "tab-a", inputs: [{ kind: "dismissPasskey" }] },
      }),
      expect.objectContaining({
        body: { targetId: "tab-a", inputs: [{ kind: "dismissPasskey" }] },
      }),
    ]);
    await receive(socket, JSON.stringify({ type: "meta", url: PAGE_URL, title: "Page" }));
    expect(controller.passkeyPending).toBe(false);
    expect(calls("/navigate")).toHaveLength(0);
  });

  it.each(["frames", "disconnect"])("pins inspection through %s until exit", async (activity) => {
    const { controller, socket, calls } = await live();
    controller.setMode("inspect");
    controller.setState("strokes", [{ points: [{ x: 0.1, y: 0.2 }] }]);
    controller.setState("inspected", createInspectedNode("Original button"));
    const pinnedView = controller.view;
    if (activity === "frames") {
      socket.receive(screencastFrame(NEXT_URL, 200, 100));
      socket.receive(screencastFrame(NEXT_URL, 300, 100));
      socket.receive(nextMeta);
      await flush();
      expect(controller.tabs[0]).toMatchObject({ url: NEXT_URL, title: "Next" });
      expect(controller.urlDraft).toBe(NEXT_URL);
    } else {
      socket.disconnect(1006);
      await advance(20_000, calls, 1);
      expect(calls("/screenshot")).toHaveLength(0);
    }
    expect(controller.view).toBe(pinnedView);
    expectFrame(controller, 0);
    expect(controller.strokes).toHaveLength(1);
    expect(controller.inspected?.name).toBe("Original button");
    controller.exitCaptureModes();
    await vi.advanceTimersByTimeAsync(0);
    if (activity === "disconnect") {
      expect(calls("/screencast")).toHaveLength(2);
      await receive(sockets[1]!, screencastFrame(NEXT_URL, 300, 100));
    }
    expectFrame(controller, 1, NEXT_URL, {
      cssWidth: 300,
      url: NEXT_URL,
      title: activity === "frames" ? "Next" : "Page",
    });
    expect(controller).toMatchObject({ strokes: [], inspected: null });
    expect(revokedUrls).toEqual(["blob:frame-0"]);
  });

  it("retries a failed reconnect while a screenshot is pending", async () => {
    const { screenshot, controller, calls } = setupScreenshot();
    const socket = await start(controller);
    socket.disconnect(1006);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("/screenshot")).toHaveLength(1);
    await advance(10_000, calls, 2);
    sockets[1]!.disconnect(1006);
    await flush();
    expect(calls("/screenshot")).toHaveLength(1);
    screenshot.resolve(screenshotAt("/fresh.png"));
    await flush();
    expect(controller.view?.dataUrl).toMatch(/^data:/);
    expect(controller.loading).toBe(false);
    await advance(10_000, calls, 3);
    sockets[2]!.disconnect(1006);
    await flush();
    expect(calls("/screenshot")).toHaveLength(2);
  });

  it("sizes the first stream from the viewport before any resize notification", async () => {
    const { controller, host, calls } = setup();
    const viewport = document.createElement("div");
    Object.defineProperties(viewport, {
      clientWidth: { value: 620 },
      clientHeight: { value: 940 },
    });
    host.renderRoot.append(viewport);
    controller.input.elements.viewport = viewport;
    await start(controller);

    expect(calls("/screencast")[0]?.[1]).toMatchObject({
      body: { maxWidth: 620, maxHeight: 940 },
    });
  });

  it("defers a resize restart until inspect ends", async () => {
    const { controller, host, calls } = setup();
    let width = 500;
    const stage = host.renderRoot.querySelector<HTMLElement>(".bp-stage")!;
    Object.defineProperty(stage, "clientWidth", { get: () => width });
    controller.handleViewportResize(width, 300);
    const socket = await start(controller);
    controller.setMode("inspect");
    const pinned = controller.view;
    width = 800;
    controller.handleViewportResize(width, 300);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.close).not.toHaveBeenCalled();
    expect(calls("/screencast")).toHaveLength(1);
    expect(controller.view).toBe(pinned);

    controller.exitCaptureModes();
    await vi.advanceTimersByTimeAsync(500);
    expect(socket.close).toHaveBeenCalledOnce();
    expect(calls("/screencast")).toHaveLength(2);
    expect(calls("/screencast")[1]?.[1]).toMatchObject({ body: { maxWidth: 800 } });
    await receive(sockets[1]!, screencastFrame(PAGE_URL, 800, 300));
    expect(controller.view?.dataUrl).toBe("blob:frame-1");
    expect(calls("/screenshot")).toHaveLength(0);
  });

  it("recaptures when a late first frame closes before decoding", async () => {
    const screenshot = createDeferred<unknown>();
    let captures = 0;
    const { controller, calls } = setup(async (envelope) =>
      envelope.path === "/screenshot" && captures++ === 0 ? screenshot.promise : undefined,
    );
    const initial = controller.refreshAll();
    await flush();
    sockets[0]!.disconnect(1006);
    await flush();
    expect(calls("/screenshot")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    const images = deferImages();
    sockets[1]!.receive(screencastFrame());
    sockets[1]!.disconnect(1006);
    screenshot.resolve(screenshotAt("/old.png"));
    await initial;
    stubScreenshotMedia();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls("/screenshot")).toHaveLength(2);
    const fallback = controller.view;
    expect(fallback?.dataUrl).toMatch(/^data:/);
    await decoded(images[0]!);
    expect(controller.view).toBe(fallback);
  });

  it.each(["before", "after"])("pins annotation when metadata arrives %s capture", async (when) => {
    const { controller, socket } = await live();
    const images = deferImages();
    socket.receive(screencastFrame(NEXT_URL));
    if (when === "before") {
      socket.receive(nextMeta);
    }
    controller.setMode("annotate");
    if (when === "after") {
      socket.receive(nextMeta);
    }
    await decoded(images[0]!);
    expect(controller).toMatchObject({ mode: "annotate", urlDraft: NEXT_URL });
    expect(controller.tabs[0]).toMatchObject(nextPage);
    expectFrame(controller, 0, PAGE_URL, { title: "Page", url: PAGE_URL });
    expect(revokedUrls).toEqual(["blob:frame-1"]);

    controller.exitCaptureModes();
    await decoded(images[1]!);
    expectFrame(controller, 2, NEXT_URL);
  });

  it.each([false, true])("ignores overtaken screenshots (closed: %s)", async (closes) => {
    const { screenshot, controller, calls } = setupScreenshot();
    const pending = controller.refreshAll();
    await flush();
    sockets[0]!.disconnect(1006);
    await flush();
    expect(calls("/screenshot")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await receive(sockets[1]!, screencastFrame(NEXT_URL));
    const streamedView = controller.view;
    expectFrame(controller, 0, NEXT_URL);
    expect(controller.loading).toBe(false);
    if (closes) {
      sockets[1]!.disconnect(1006);
    }
    screenshot.resolve(screenshotAt("/old.png"));
    await pending;
    expect(controller.view).toBe(streamedView);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("marks navigation-blocked tabs unavailable and releases the visible frame", async () => {
    const { controller, socket } = await live();
    socket.disconnect(4003, "navigation_blocked");
    expect(controller.tabs[0]).toMatchObject({
      url: "",
      urlUnavailableReason: "navigation_blocked",
    });
    expect(controller.view).toBeNull();
    expect(controller.urlDraft).toBe("");
    expect(revokedUrls).toEqual(["blob:frame-0"]);
    await receive(socket, screencastFrame());
    expect(controller.view).toBeNull();
    expect(createdUrls).toEqual(["blob:frame-0"]);
  });

  it("keeps a close failure when the streamed page disappears before the reply", async () => {
    const closing = createDeferred();
    let closed = false;
    let running = false;
    const { controller, calls } = setup(async (envelope) => {
      if (envelope.path === "/tabs/tab-a") {
        return closing.promise;
      }
      return envelope.path === "/tabs" && closed ? { running, tabs: [] } : undefined;
    });
    const socket = await start(controller);
    const pending = controller.closeTab("tab-a");
    closed = true;
    socket.disconnect(4004, "target_closed");
    await flush();
    expect(controller).toMatchObject({ activeTargetId: null, view: null, running: null });
    closing.reject(new Error("HTTP 503 for raw-a"));
    const result = await pending;
    expect(result).toBe(false);
    const warning = "Couldn’t confirm whether the tab closed.";
    expect(controller.errorText).toBe(warning);
    await controller.retryEmptyError();
    expect(controller.errorText).toBe(warning);
    expect(controller.closeRecovery?.offerStart).toBe(true);
    running = true;
    await controller.retryEmptyError();
    expect(controller.errorText).toBeNull();
    expect(calls("/tabs/tab-a")).toHaveLength(1);
    expect(calls("/start")).toHaveLength(0);
  });

  const sibling = createBrowserPanelTestTab("tab-a", PAGE_URL, "Page");
  const both = {
    running: true,
    tabs: [sibling, createBrowserPanelTestTab("tab-b", NEXT_URL, "Other")],
  };
  const remaining = { running: true, tabs: [sibling] };

  function setupFailedClose(respond: (request: BrowserRequestEnvelope) => unknown) {
    return setup(async (request) => {
      if (request.path === "/tabs/tab-b") {
        throw new Error("Close unconfirmed");
      }
      return respond(request) ?? (request.path === "/tabs" ? both : undefined);
    });
  }

  async function startWithTabLists(...responses: unknown[]) {
    const lists = [both, ...responses];
    const { controller } = setupFailedClose(({ path }) =>
      path === "/tabs" ? lists.shift() : undefined,
    );
    await start(controller);
    return controller;
  }

  it.each(["error", "offline first", "offline second", "both running", "empty first"])(
    "keeps the newest usable list during close recovery (%s)",
    async (order) => {
      const healthy = createDeferred<unknown>();
      const other = createDeferred<unknown>();
      const reverse = order === "offline second";
      const controller = reverse
        ? await startWithTabLists(healthy.promise, other.promise)
        : await startWithTabLists(other.promise, healthy.promise);
      await controller.closeTab("tab-b");
      const first = controller.retryEmptyError();
      const second = controller.retryEmptyError();
      if (order === "error") {
        other.reject(new Error("Offline"));
      } else {
        other.resolve(
          order === "both running" ? both : { running: order === "empty first", tabs: [] },
        );
      }
      await (reverse ? second : first);
      if (order === "error" || order === "offline first") {
        expect(controller.closeRecovery?.offerStart).toBe(false);
      }
      healthy.resolve(remaining);
      if (order === "empty first") {
        await flush();
        const socket = sockets.at(-1)!;
        socket.receive(ready);
        socket.receive(screencastFrame());
      }
      await Promise.all([first, second]);
      expect(controller.errorText).toBeNull();
      expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
    },
  );

  it.each([false, true])(
    "selects the survivor of a disconnect without dropping the warning (other close pending: %s)",
    async (overlap) => {
      const list = createDeferred<unknown>();
      const other = createDeferred();
      const tabs = both.tabs.toReversed();
      if (overlap) {
        tabs.push(createBrowserPanelTestTab("tab-c", NEXT_URL, "Third"));
      }
      const lists = [{ running: true, tabs }, list.promise];
      const { controller } = setupFailedClose(({ path }) =>
        path === "/tabs" ? lists.shift() : path === "/tabs/tab-c" ? other.promise : undefined,
      );
      const socket = await start(controller);
      const closing = controller.closeTab("tab-b");
      const pending = overlap ? controller.closeTab("tab-c") : undefined;
      socket.disconnect(4004, "target_closed");
      await closing;
      list.resolve(remaining);
      await flush();
      if (pending) {
        other.reject(new Error("Close unconfirmed"));
        await pending;
      }
      expect(controller.activeTargetId).toBe("tab-a");
      expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
    },
  );

  it.each(["list", "error"])("ignores a stale pre-close %s after recovery", async (reply) => {
    const prior = createDeferred<unknown>();
    const stale = createDeferred<unknown>();
    const controller = await startWithTabLists(prior.promise, stale.promise, remaining);
    const before = controller.refreshAll();
    const after = controller.refreshAll();
    await controller.closeTab("tab-b");
    prior.resolve(both);
    await before;
    expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
    await controller.retryEmptyError();
    if (reply === "error") {
      stale.reject(new Error("Late failure"));
    } else {
      stale.resolve(both);
    }
    await after;
    expect(controller.errorText).toBeNull();
    expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  });

  it.each(["running", "stopped", "error", "retry"])(
    "does not offer a restart when navigation supersedes a manual tab check (%s)",
    async (result) => {
      const navigation = createDeferred();
      const manual = createDeferred<unknown>();
      const lists = [both, manual.promise, remaining];
      const { controller } = setupFailedClose(({ path }) => {
        if (path === "/tabs") {
          return lists.shift();
        }
        return path === "/navigate" ? navigation.promise : path === "/screencast" ? {} : undefined;
      });
      await controller.refreshAll();
      const navigating = controller.openUrl(NEXT_URL, { newTab: false });
      await flush();
      await controller.closeTab("tab-b");
      if (result === "retry") {
        lists.unshift({ running: false, tabs: [] });
        await controller.retryEmptyError();
        expect(controller.closeRecovery?.offerStart).toBe(true);
      }
      const refresh = controller.retryEmptyError();
      navigation.resolve();
      await navigating;
      expect(controller.closeRecovery?.offerStart).toBe(false);
      if (result === "error") {
        manual.reject(new Error("Late failure"));
      } else {
        manual.resolve(result === "running" ? both : { running: false, tabs: [] });
      }
      await refresh;
      expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
      expect(controller.closeRecovery?.offerStart).toBe(false);
    },
  );

  it("keeps the second close warning when a refresh started between failures", async () => {
    const closing = createDeferred();
    const list = createDeferred<unknown>();
    const lists = [both, list.promise];
    const { controller } = setupFailedClose(({ path }) =>
      path === "/tabs/tab-a" ? closing.promise : path === "/tabs" ? lists.shift() : undefined,
    );
    await start(controller);
    const first = controller.closeTab("tab-b");
    const second = controller.closeTab("tab-a");
    await first;
    const refresh = controller.retryEmptyError();
    closing.reject(new Error("Close unconfirmed"));
    await second;
    list.resolve(both);
    await refresh;
    expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
  });

  it.each([false, true])(
    "selects the survivor after two confirmed closes (overlapping with list failure: %s)",
    async (overlap) => {
      const first = createDeferred<unknown>();
      const second = createDeferred<unknown>();
      const third = createBrowserPanelTestTab("tab-c", NEXT_URL, "Third");
      const survivor = { running: true, tabs: [third] };
      const initial = { running: true, canAutoResizeViewport: true, tabs: [...both.tabs, third] };
      const lists = [initial, first.promise, second.promise];
      const { controller, calls } = setup(async ({ path, body }) => {
        if (body?.kind === "resize" && body.targetId === "tab-a") {
          throw new Error("Tab not found");
        }
        if (path === "/tabs") {
          const list = lists.shift();
          if (!list) {
            throw new Error("Offline");
          }
          return list;
        }
        return path === "/screencast" ? {} : undefined;
      });
      await controller.refreshAll();
      controller.handleViewportResize(640, 480);
      const closeA = controller.closeTab("tab-a");
      if (!overlap) {
        await flush();
      }
      const closeB = controller.closeTab("tab-b");
      await flush();
      first.resolve({ running: true, tabs: [both.tabs[1], third] });
      await closeA;
      await vi.advanceTimersByTimeAsync(400);
      if (overlap) {
        second.reject(new Error("Offline"));
      } else {
        second.resolve(survivor);
      }
      await closeB;
      expect(controller.activeTargetId).toBe("tab-c");
      expect(calls("/tabs")).toHaveLength(3);
      expect(controller.view?.targetId).toBe("tab-c");
      expect(controller.errorText).toBeNull();
    },
  );

  it("allows dismissal after both closes confirm while an older list is pending", async () => {
    const list = createDeferred<unknown>();
    const lists = [both, list.promise];
    const { controller, calls } = setup(async ({ path }) =>
      path === "/tabs" ? (lists.shift() ?? { running: true, tabs: [] }) : undefined,
    );
    await start(controller);
    const first = controller.closeTab("tab-b");
    await flush();
    const dismiss = await controller.closeTab("tab-a");
    list.resolve(remaining);
    await first;
    expect(dismiss).toBe(true);
    expect(controller.tabs).toEqual([]);
    expect(calls("/tabs")).toHaveLength(3);
  });

  it.each([false, true])(
    "accepts a confirmed close of the same tab despite a failed list (overlap: %s)",
    async (overlap) => {
      const first = createDeferred();
      const replies = [first.promise];
      const { controller } = setup(async ({ path }) => {
        if (path === "/tabs" && replies.length === 0) {
          throw new Error("Offline");
        }
        return path === "/tabs/tab-a" ? replies.shift() : undefined;
      });
      await start(controller);
      const closing = controller.closeTab("tab-a");
      if (!overlap) {
        first.reject(new Error("Close unconfirmed"));
        await closing;
      }
      const dismiss = await controller.closeTab("tab-a");
      if (overlap) {
        first.reject(new Error("Late failure"));
        await closing;
      }
      expect(dismiss).toBe(true);
      expect(controller.errorText).toBeNull();
    },
  );

  it("keeps an unconfirmed close when the last sibling closes but its list fails", async () => {
    const lists = [both, remaining];
    const { controller } = setupFailedClose(({ path }) => {
      if (path !== "/tabs") {
        return undefined;
      }
      const tabs = lists.shift();
      if (!tabs) {
        throw new Error("Offline");
      }
      return tabs;
    });
    await start(controller);
    const pending = controller.closeTab("tab-b");
    await controller.refreshAll();
    await pending;
    expect(await controller.closeTab("tab-a")).toBe(false);
    expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
  });

  it.each(["last tab", "successor", "popup"])(
    "keeps a remote close pending through native tab changes (%s)",
    async (change) => {
      const bridge = fakeNativeBrowser([
        nativeTab("mac-one"),
        ...(change === "successor" ? [nativeTab("mac-two")] : []),
      ]);
      bridge.postMessage.mockResolvedValue({ ok: true });
      const closing = createDeferred();
      const lists = [remaining, { running: true, tabs: [] }];
      const { controller } = setup(async ({ path }) =>
        path === "/tabs" ? lists.shift() : path === "/tabs/tab-a" ? closing.promise : undefined,
      );
      const detach = controller.native.mount();
      try {
        await controller.refreshAll();
        const pending = controller.closeTab("tab-a");
        await controller.refreshAll();
        if (change === "popup") {
          vi.spyOn(controller.native.presentation, "presentedTabId", "get").mockReturnValue(
            "mac-one",
          );
          bridge.publish([
            nativeTab("mac-one"),
            { ...nativeTab("popup"), openedBy: "native", openerTabId: "mac-one" },
          ]);
          expect(controller.activeTargetId).toBe("popup");
        } else {
          expect(await controller.closeTab("mac-one")).toBe(false);
        }
        closing.reject(new Error("Unconfirmed"));
        await pending;
        expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
        if (change === "popup") {
          const refresh = controller.retryEmptyError();
          bridge.publish([nativeTab("mac-one")]);
          await refresh;
          expect(controller.activeTargetId).toBe("mac-one");
          expect(controller.closeRecovery?.offerStart).toBe(false);
        }
      } finally {
        detach?.();
      }
    },
  );

  it.each(["survivor", "second pending", "first pending"])(
    "keeps overlapping closes recoverable (%s)",
    async (order) => {
      const empty = order !== "survivor";
      const pending = order === "first pending" ? "tab-a" : "tab-b";
      const closing = createDeferred();
      const lists = [both, { running: true, tabs: empty ? [] : both.tabs.slice(1) }];
      const { controller } = setup(async ({ path }) => {
        if (path === `/tabs/${pending}`) {
          return closing.promise;
        }
        return path === "/tabs" ? lists.shift() : undefined;
      });
      await start(controller);
      const first = controller.closeTab("tab-a");
      const second = controller.closeTab("tab-b");
      await flush();
      if (!empty) {
        const socket = sockets.at(-1)!;
        socket.receive(nextReady);
        socket.receive(screencastFrame(NEXT_URL));
      }
      const dismiss = await (pending === "tab-a" ? second : first);
      closing.reject(new Error("Close unconfirmed"));
      await Promise.all([first, second]);
      expect(dismiss).toBe(false);
      expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
    },
  );

  it.each([false, true])(
    "selects the survivor after a disconnect and a background close (offline first: %s)",
    async (offline) => {
      const close = createDeferred();
      const prior = createDeferred<unknown>();
      const survivor = createBrowserPanelTestTab("tab-c", NEXT_URL, "Next");
      const lists = [
        { running: true, tabs: [...both.tabs, survivor] },
        prior.promise,
        { running: true, tabs: [survivor] },
      ];
      const { controller } = setup(async ({ path }) =>
        path === "/tabs" ? lists.shift() : path === "/tabs/tab-b" ? close.promise : undefined,
      );
      const socket = await start(controller);
      const closing = controller.closeTab("tab-b");
      socket.disconnect(4004, "target_closed");
      await flush();
      if (offline) {
        prior.resolve({ running: false, tabs: [] });
        await flush();
        expect(controller.activeTargetId).toBeNull();
      }
      close.resolve();
      await flush();
      if (!offline) {
        prior.resolve({ running: true, tabs: [both.tabs[1], survivor] });
        await flush();
      }
      const current = sockets.at(-1)!;
      current.receive(nextReady);
      current.receive(screencastFrame(NEXT_URL));
      await closing;
      expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-c"]);
      expect(controller.activeTargetId).toBe("tab-c");
      expect(controller.view?.targetId).toBe("tab-c");
    },
  );

  it.each([false, true])(
    "captures the committed page when a close wins the list race (queued failure: %s)",
    async (queued) => {
      const list = createDeferred<unknown>();
      const lists = [both, list.promise, remaining];
      const commit = createDeferred();
      const { controller } = setup(async ({ path, body }) => {
        if (path === "/navigate") {
          if (body?.url !== NEXT_URL) {
            throw new Error("Navigation rejected");
          }
          return commit.promise;
        }
        return path === "/tabs" ? lists.shift() : undefined;
      });
      await start(controller);
      const navigate = (url: string) => controller.openUrl(url, { newTab: false });
      const first = navigate(NEXT_URL);
      await flush();
      const latest = queued ? navigate(PAGE_URL) : first;
      commit.resolve();
      await flush();
      await controller.closeTab("tab-b");
      list.resolve(both);
      await flush();
      const socket = sockets.at(-1)!;
      socket.receive(nextReady);
      socket.receive(screencastFrame(NEXT_URL));
      await Promise.all([first, latest]);
      expect(controller.view?.url).toBe(NEXT_URL);
    },
  );

  it.each(["new tab", "close recovery"])(
    "keeps failed startup retryable during %s",
    async (mode) => {
      const startup = createDeferred();
      const { controller, calls } = setup(async ({ path }) => {
        if (path === "/start") {
          return startup.promise;
        }
        if (path === "/tabs/tab-a") {
          throw new Error("Close unconfirmed");
        }
        return { running: false, tabs: [] };
      });
      if (mode === "close recovery") {
        await controller.closeTab("tab-a");
        await controller.retryEmptyError();
      }
      const starting = controller.startBrowserNow();
      if (mode === "new tab") {
        controller.beginNewTab();
      }
      startup.reject(new Error("Start failed"));
      await starting;
      expect(controller.loading).toBe(false);
      expect(controller.errorText).toContain("Start failed");
      await controller.retryEmptyError();
      expect(calls("/start")).toHaveLength(2);
    },
  );

  it("can start a stopped browser after a list error", async () => {
    let offline = false;
    const { controller, calls } = setup(async ({ path }) => {
      if (path === "/tabs" && offline) {
        throw new Error("Offline");
      }
      return { running: false, tabs: [] };
    });
    await controller.refreshAll();
    offline = true;
    await controller.refreshAll();
    await controller.retryEmptyError();
    expect(calls("/start")).toHaveLength(1);
  });

  it.each(["download", "inspect", "disabled"])(
    "keeps close recovery as a pending %s request settles",
    async (operation) => {
      const failure = createDeferred();
      let retry = false;
      const { controller } = setupFailedClose(({ path, body }) => {
        if (path === "/download" || (path === "/act" && body?.kind === "evaluate")) {
          return retry ? { result: createInspectedNode("Recovered") } : failure.promise;
        }
        return undefined;
      });
      await start(controller);
      const hover = () => controller.handleOverlayPointerMove(createPointer(30, 40));
      if (operation !== "download") {
        controller.setMode("inspect");
      }
      const pending = operation === "download" ? controller.download.save() : hover();
      await vi.advanceTimersByTimeAsync(120);
      await controller.closeTab("tab-b");
      failure.reject(new Error(operation === "disabled" ? "evaluateEnabled=false" : "Failed"));
      await pending;
      await flush();
      if (operation === "inspect") {
        retry = true;
        hover();
        await vi.advanceTimersByTimeAsync(120);
        expect(controller.inspected?.name).toBe("Recovered");
      }
      expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
    },
  );

  it.each(["failed", "blocked"])(
    "keeps close recovery when an older preview fails (%s)",
    async (outcome) => {
      const shot = createDeferred<unknown>();
      const { controller } = setupFailedClose(({ path }) =>
        path === "/screenshot" ? shot.promise : undefined,
      );
      const refresh = controller.refreshAll();
      await flush();
      sockets[0]!.disconnect(1006);
      await flush();
      await controller.closeTab("tab-b");
      shot.reject(
        outcome === "blocked"
          ? new GatewayRequestError({
              code: "INVALID_REQUEST",
              message: "Blocked",
              details: { reason: "navigation_blocked" },
            })
          : new Error("Preview failed"),
      );
      await refresh;
      expect(controller.loading).toBe(false);
      expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
    },
  );

  it.each(["address", "history"])(
    "settles older %s navigation without replacing close recovery",
    async (source) => {
      const navigation = createDeferred();
      const { controller } = setupFailedClose(({ path, query }) =>
        path === "/navigate" || (path === "/act" && query?.operatorInput)
          ? navigation.promise
          : undefined,
      );
      await start(controller);
      const pending =
        source === "history"
          ? controller.goHistory(-1)
          : controller.openUrl(NEXT_URL, { newTab: false });
      await flush();
      await controller.closeTab("tab-b");
      navigation.reject(new Error("Navigation failed"));
      await pending;
      await flush();
      expect(controller.loading).toBe(false);
      expect(controller.errorText).toBe("Couldn’t confirm whether the tab closed.");
    },
  );

  it("retires a pending close when a newer action uses the same view", async () => {
    const close = createDeferred();
    const { controller } = setup(async () => close.promise);
    const pending = controller.closeTab("tab-a");
    await controller.runAction(async () => {
      throw new Error("Newer failure");
    });
    close.reject(new Error("Late close failure"));
    await pending;
    expect(controller.errorText).toContain("Newer failure");
  });

  it("remembers unsupported streaming until the route or client changes", async () => {
    const { controller, calls, host } = setup(async (envelope) => {
      if (envelope.path === "/screencast") {
        throw new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Unsupported",
          details: { code: "SCREENCAST_UNSUPPORTED", reason: "node" },
        });
      }
    });
    await controller.refreshAll();
    await vi.advanceTimersByTimeAsync(20_000);
    await controller.refreshAll();
    expect(calls("/screencast")).toHaveLength(1);
    expect(calls("/screenshot")).toHaveLength(2);
    controller.operations.resetRoute({ target: "host", profile: "another" });
    controller.resetBrowserState();
    await controller.refreshAll();
    expect(calls("/screencast")).toHaveLength(2);
    const replacement = createBrowserClient(async () => ({
      running: true,
      tabs: [createBrowserPanelTestTab("tab-a", PAGE_URL, "Page")],
    }));
    host.client = replacement.client;
    controller.synchronizeClient();
    await controller.refreshAll();
    expect(replacement.request.mock.calls.map(([, params]) => params)).toContainEqual(
      expect.objectContaining({ path: "/screencast" }),
    );
  });

  it("automatically falls back after socket failure and rate-limits reconnects", async () => {
    const { controller, calls, socket } = await live();
    socket.disconnect(1006);
    expect(controller.view?.dataUrl).toBe("blob:frame-0");
    expect(revokedUrls).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.view?.dataUrl).toMatch(/^data:/);
    expect(revokedUrls).toEqual(["blob:frame-0"]);
    expect(calls("/screencast")).toHaveLength(1);
    await advance(10_000, calls, 2);
    sockets[1]!.disconnect(1006);
    await flush();
    expect(calls("/screenshot")).toHaveLength(2);
    await advance(9999, calls, 2);
    await advance(1, calls, 3);
    await receive(sockets[2]!, screencastFrame(NEXT_URL));
    expect(controller.view?.url).toBe(NEXT_URL);
    await advance(20_000, calls, 3);
  });

  it("does not replace a capture entered while the recovery screenshot is pending", async () => {
    const { screenshot, controller } = setupScreenshot();
    const socket = await start(controller);
    socket.disconnect(1006);
    await vi.advanceTimersByTimeAsync(0);
    controller.setMode("annotate");
    const pinned = controller.view;
    screenshot.resolve(screenshotAt("/fresh.png"));
    await flush();
    expect(controller.view).toBe(pinned);
    expect(revokedUrls).toEqual([]);
    controller.exitCaptureModes();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.view?.dataUrl).toMatch(/^data:/);
  });

  it.each<[string, (state: LiveStream) => void]>([
    ["disconnect", ({ controller }) => controller.suspendView()],
    ["reset", ({ controller }) => controller.resetBrowserState()],
    ["tab", ({ controller }) => controller.setState("activeTargetId", "tab-b")],
    ["client", ({ host }) => Object.assign(host, { client: null })],
    ["route", ({ controller }) => controller.operations.resetRoute(otherRoute)],
    ["hidden", ({ host }) => Object.assign(host, { open: false })],
    ["unavailable", ({ host }) => Object.assign(host, { available: false })],
  ])("invalidates recovery on %s", async (_kind, invalidate) => {
    const state = await live();
    const { socket, calls } = state;
    socket.disconnect(1006);
    await vi.advanceTimersByTimeAsync(0);
    const screenshots = calls("/screenshot").length;
    invalidate(state);
    await advance(20_000, calls, 1);
    expect(calls("/screenshot")).toHaveLength(screenshots);
  });

  it("falls back and backs off malformed mint responses without opening a socket", async () => {
    const { controller, calls } = setup(async (envelope) =>
      envelope.path === "/screencast" ? {} : undefined,
    );
    await controller.refreshAll();
    expect(controller.view?.dataUrl).toMatch(/^data:/);
    await controller.refreshAll();
    expect(calls("/screencast")).toHaveLength(1);
    expect(calls("/screenshot")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(10_000);
    await controller.refreshAll();
    expect(calls("/screencast")).toHaveLength(2);
    expect(sockets).toHaveLength(0);
  });

  it.each([false, true])("restarts on navigation (failed: %s)", async (failed) => {
    const { controller, calls } = setup(async (envelope) =>
      envelope.path === "/navigate" ? { targetId: "raw-a", url: NEXT_URL } : undefined,
    );
    controller.operations.resetRoute(otherRoute);
    const initialSocket = await start(controller);
    void controller.selectTab(otherRoute.targetId, otherRoute, { focusBrowserTab: false });
    expect(initialSocket.close).not.toHaveBeenCalled();
    if (failed) {
      initialSocket.disconnect(1006);
      await vi.advanceTimersByTimeAsync(0);
    }
    const navigation = controller.openUrl(NEXT_URL, { newTab: false });
    await flush();
    const socket = sockets.at(-1)!;
    socket.receive(nextReady);
    socket.receive(screencastFrame(NEXT_URL));
    await navigation;
    await flush();
    expectFrame(controller, 1, NEXT_URL);
    expect(calls("/screenshot")).toHaveLength(failed ? 1 : 0);
  });

  it("coalesces decoding frames and never publishes a frame overtaken by navigation metadata", async () => {
    const { controller, socket } = await live();
    const images = deferImages();
    socket.receive(screencastFrame());
    socket.receive(nextMeta);
    socket.receive(screencastFrame(NEXT_URL, 200, 100));
    socket.receive(screencastFrame(NEXT_URL, 300, 100));
    expect(images).toHaveLength(1);
    await decoded(images[0]!);
    expectFrame(controller, 0, PAGE_URL, { title: "Page", url: PAGE_URL });
    expect(images).toHaveLength(2);
    expect(revokedUrls).toContain("blob:frame-1");
    await decoded(images[1]!);
    expectFrame(controller, 2, NEXT_URL, { cssWidth: 300, title: "Next", url: NEXT_URL });
    expect(revokedUrls).toContain("blob:frame-0");
    expect(createdUrls.filter((url) => !revokedUrls.includes(url))).toEqual(["blob:frame-2"]);
  });

  it.each(["viewport sync", "panel refresh"])(
    "keeps an input's policy error visible through %s while frames stream",
    async (work) => {
      const { controller, resizes } = setup(async (request) => {
        if (request.path === "/operator/input") {
          throw new GatewayRequestError({
            code: "INVALID_REQUEST",
            message: "browser navigation blocked by policy",
            details: { reason: "navigation_blocked" },
          });
        }
        return undefined;
      });
      if (work === "viewport sync") {
        controller.handleViewportResize(640, 480);
      }
      const socket = await start(controller);
      await vi.advanceTimersByTimeAsync(400);
      controller.input.handleViewportKeydown(
        new KeyboardEvent("keydown", { key: "a", cancelable: true }),
      );
      await flush();
      const policyError = controller.errorText;
      expect(policyError).toContain("Browser rules block this address.");
      if (work === "panel refresh") {
        void controller.refreshAll();
      }
      for (let second = 0; second < 10; second += 1) {
        await receive(
          socket,
          work === "viewport sync" ? screencastFrame(PAGE_URL, 1300, 800) : screencastFrame(),
        );
        await vi.advanceTimersByTimeAsync(1000);
      }
      if (work === "viewport sync") {
        expect(resizes().length).toBeGreaterThan(1);
      }
      expect(controller.errorText).toBe(policyError);
    },
  );

  it("lets an explicit refresh replace an action's error", async () => {
    const { controller } = setup();
    await controller.runAction(async () => {
      throw new Error("Synthetic action failure");
    });
    expect(controller.errorText).toContain("Synthetic action failure");
    void controller.retryEmptyError();
    await flush();
    expect(controller.errorText).toBeNull();
  });

  it("refreshes a switched tab's frame after viewport resize without an unsolicited repaint", async () => {
    const { controller, calls, resizes } = setup();
    controller.handleViewportResize(600, 900);
    const first = controller.refreshAll();
    await flush();
    await receive(sockets[0]!, screencastFrame(PAGE_URL, 600, 900));
    await first;
    await vi.advanceTimersByTimeAsync(300);
    expect(resizes()).toHaveLength(0);

    const switching = controller.selectTab("tab-b");
    await flush();
    await receive(sockets[1]!, screencastFrame(NEXT_URL, 1280, 720));
    await switching;
    await vi.advanceTimersByTimeAsync(800);

    expect(resizes().at(-1)?.[1]).toMatchObject({
      body: { targetId: "tab-b", width: 600, height: 900 },
    });
    expect(calls("/screencast")).toHaveLength(3);
    await receive(sockets[2]!, screencastFrame(NEXT_URL, 600, 900));
    expect(controller.view).toMatchObject({
      targetId: "tab-b",
      dataUrl: "blob:frame-2",
      metrics: { cssWidth: 600, cssHeight: 900 },
    });
  });

  it("does not let continuous mismatched frames postpone the debounced viewport sync", async () => {
    const { controller, resizes } = setup();
    controller.handleViewportResize(500, 300);
    const socket = await start(controller);
    for (let elapsed = 100; elapsed <= 600; elapsed += 100) {
      socket.receive(screencastFrame(PAGE_URL, 100, 100));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(resizes()).toHaveLength(1);
    expect(resizes()[0]?.[1]).toMatchObject({ body: { width: 500, height: 300 } });
    socket.receive(screencastFrame(PAGE_URL, 100, 100));
    await vi.advanceTimersByTimeAsync(300);
    expect(resizes()).toHaveLength(1);
  });

  it.each([true, false])("corrects viewport drift once (ack: %s)", async (acknowledged) => {
    const { controller, resizes } = setup();
    controller.handleViewportResize(640, 480);
    const socket = await start(controller);
    await vi.advanceTimersByTimeAsync(300);
    if (acknowledged) {
      await receive(socket, screencastFrame(PAGE_URL, 640, 480));
    }

    await receive(socket, screencastFrame(PAGE_URL, 1300, 800));
    await vi.advanceTimersByTimeAsync(300);
    expect(resizes()).toHaveLength(2);
    expect(resizes()[1]?.[1]).toMatchObject({ body: { width: 640, height: 480 } });

    for (let frame = 0; frame < 4; frame += 1) {
      socket.receive(screencastFrame(PAGE_URL, 1300, 800));
      await vi.advanceTimersByTimeAsync(300);
    }
    expect(resizes()).toHaveLength(2);
  });

  it("negotiates pixel density and restarts only after a large debounced width change", async () => {
    const { controller, host, calls } = setup();
    vi.stubGlobal("devicePixelRatio", 2);
    let width = 500;
    const stage = host.renderRoot.querySelector<HTMLElement>(".bp-stage")!;
    Object.defineProperty(stage, "clientWidth", { get: () => width });
    controller.handleViewportResize(width, 300);
    await start(controller);
    expect(calls("/screencast")[0]?.[1]).toMatchObject({
      body: { maxWidth: 1000, maxHeight: 1000 },
    });
    width = 640;
    controller.handleViewportResize(width, 300);
    await advance(300, calls, 1);
    width = 800;
    controller.handleViewportResize(width, 1200);
    await advance(300, calls, 1);
    await advance(9400, calls, 2);
    expect(calls("/screencast")[1]?.[1]).toMatchObject({
      body: { maxWidth: 1600, maxHeight: 2000 },
    });
    await receive(sockets[1]!, screencastFrame(PAGE_URL, 800, 1200));
  });

  it.each([false, true])("settles resize before new dimensions (%s)", async (reopened) => {
    const firstResize = createDeferred<{ ok: true }>();
    let resizeCount = 0;
    const { controller, host, calls } = setup(async (envelope) => {
      if (envelope.path === "/act" && envelope.body?.kind === "resize") {
        resizeCount += 1;
        return resizeCount === 1 ? firstResize.promise : { ok: true };
      }
      return undefined;
    });
    controller.handleViewportResize(500, 300);
    await start(controller);
    await vi.advanceTimersByTimeAsync(300);
    if (reopened) {
      host.open = false;
      controller.suspendView();
      host.open = true;
      await start(controller);
    }
    controller.handleViewportResize(600, 400);
    controller.handleViewportResize(640, 480);
    await vi.advanceTimersByTimeAsync(300);
    expect(resizeCount).toBe(1);

    firstResize.resolve({ ok: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(resizeCount).toBe(2);
    expect(calls("/act").at(-1)?.[1]).toMatchObject({
      body: { kind: "resize", width: 640, height: 480 },
    });
  });

  it("does not let a retired decoder replace or revoke the new stream's frame", async () => {
    const { controller } = setup();
    await start(controller);
    const images = deferImages();
    sockets[0]!.receive(screencastFrame());
    controller.resetBrowserState();
    await vi.advanceTimersByTimeAsync(10_000);
    const restarted = controller.refreshAll();
    await flush();
    sockets[1]!.receive(screencastFrame(NEXT_URL));
    images[1]!.dispatchEvent(new Event("load"));
    await restarted;
    await decoded(images[0]!);
    expect(controller.view?.dataUrl).toBe("blob:frame-2");
    expect(revokedUrls).toEqual(["blob:frame-0", "blob:frame-1"]);
    sockets[1]!.receive(screencastFrame(NEXT_URL));
    expect(images).toHaveLength(3);
  });
});

describe("Browser panel stream startup", () => {
  const { setup: setupStream, sockets } = streamFixture(StartupSocket, true);
  async function setup(mint: Promise<unknown> = Promise.resolve(minted)) {
    const state = setupStream(async (request) =>
      request.path === "/screencast" ? mint : undefined,
    );
    const pending = state.controller.refreshAll();
    await flush();
    return { ...state, pending };
  }

  it.each(["mint", "connecting", "progressing"] as const)(
    "waits through slow %s, then retires it before one bounded fallback",
    async (phase) => {
      const mint = createDeferred<unknown>();
      const { controller, calls, pending } = await setup(
        phase === "connecting" ? undefined : mint.promise,
      );
      const socket = sockets[0];
      await vi.advanceTimersByTimeAsync(1501);
      expect(calls("/screenshot")).toHaveLength(0);
      expect(controller.loading).toBe(true);
      const signal = calls("/screencast")[0]?.[2]?.signal;
      expect(signal?.aborted).toBe(false);
      if (phase === "progressing") {
        await vi.advanceTimersByTimeAsync(8499);
        expect(calls("/screenshot")).toHaveLength(0);
        mint.resolve(minted);
        await flush();
        await vi.advanceTimersByTimeAsync(10_000);
        sockets[0]!.open();
        await vi.advanceTimersByTimeAsync(9000);
        sockets[0]!.receive(ready);
        expect(calls("/screenshot")).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(1000);
      } else {
        await vi.advanceTimersByTimeAsync(28_499);
      }
      await pending;
      expect(signal?.aborted).toBe(true);
      expect(calls("/screenshot")).toHaveLength(1);
      expect(controller.loading).toBe(false);
      const fallback = controller.view;
      if (phase === "mint") {
        mint.resolve(minted);
        await flush();
        expect(sockets).toHaveLength(0);
      } else {
        const retired = socket ?? sockets[0]!;
        expect(retired.close).toHaveBeenCalledOnce();
        retired.receive(screencastFrame());
        await flush();
        expect(controller.view).toBe(fallback);
      }
      await advance(9999, calls, 1);
      await advance(1, calls, 2);
    },
  );

  it("retires a mint immediately when its panel disconnects and ignores its late response", async () => {
    const mint = createDeferred<unknown>();
    const { controller, calls, pending } = await setup(mint.promise);
    const signal = calls("/screencast")[0]?.[2]?.signal;
    controller.suspendView();
    await pending;
    expect(signal?.aborted).toBe(true);
    mint.resolve(minted);
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(0);
    expect(calls("/screenshot")).toHaveLength(0);
    expect(calls("/screencast")).toHaveLength(1);
  });

  it("retires a first frame whose decode stalls without publishing it over fallback", async () => {
    const { controller, calls, pending } = await setup();
    const images = deferImages();
    sockets[0]!.receive(screencastFrame());
    await vi.advanceTimersByTimeAsync(29_999);
    expect(calls("/screenshot")).toHaveLength(0);
    stubScreenshotMedia();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets[0]!.close).toHaveBeenCalledOnce();
    expect(calls("/screenshot")).toHaveLength(1);
    const fallback = controller.view;
    expect(fallback?.dataUrl).toMatch(/^data:/);
    await decoded(images[0]!);
    expect(controller.view).toBe(fallback);
  });

  it("keeps a usable static frame without a recurring frame watchdog", async () => {
    const { controller, calls, pending } = await setup();
    sockets[0]!.open();
    sockets[0]!.receive(ready);
    sockets[0]!.receive(screencastFrame());
    await pending;
    const view = controller.view;
    await vi.advanceTimersByTimeAsync(120_000);
    await controller.refreshAll();
    expect(controller.view).toBe(view);
    expect(sockets[0]!.close).not.toHaveBeenCalled();
    expect(calls("/screenshot")).toHaveLength(0);
    expect(calls("/screencast")).toHaveLength(1);
  });
});
