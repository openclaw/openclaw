import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { bindUiTimeouts } from "../../lib/ui-timeouts.ts";
import { gatewayRequestError } from "../../test-helpers/gateway-errors.test-support.ts";
import {
  createBrowserClient,
  createBrowserPanelTestTab,
  createInspectedNode,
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

  it("refreshes a background speaker when playback ends without switching tabs", async () => {
    let audible = true;
    const { controller } = setup(async ({ path }) =>
      path === "/tabs"
        ? {
            running: true,
            tabs: [
              createBrowserPanelTestTab("tab-a", PAGE_URL, "Page"),
              { ...createBrowserPanelTestTab("tab-b", NEXT_URL, "Radio"), muted: false, audible },
            ],
          }
        : undefined,
    );
    const socket = await start(controller);
    expect(controller.tabs[1]?.audible).toBe(true);
    audible = false;
    await receive(socket, JSON.stringify({ type: "audio" }));
    expect(controller.tabs[1]?.audible).toBe(false);
    expect(controller.activeTargetId).toBe("tab-a");
  });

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

  it("reconciles the tab list when the streamed page closes", async () => {
    let closed = false;
    const { controller } = setup(async (envelope) =>
      envelope.path === "/tabs" && closed ? { running: true, tabs: [] } : undefined,
    );
    const socket = await start(controller);
    closed = true;
    socket.disconnect(4004, "target_closed");
    await flush();
    expect(controller).toMatchObject({ activeTargetId: null, view: null });
  });

  const sibling = createBrowserPanelTestTab("tab-a", PAGE_URL, "Page");
  const both = {
    running: true,
    tabs: [sibling, createBrowserPanelTestTab("tab-b", NEXT_URL, "Other")],
  };
  const remaining = { running: true, tabs: [sibling] };
  const stopped = { running: false, tabs: [] };

  it("selects the surviving tab if its mute completes during a close", async () => {
    const list = createDeferred<unknown>();
    const lists = [both, list.promise];
    const { controller } = setup(async ({ path }) => {
      if (path === "/tabs") {
        return lists.shift();
      }
      if (path === "/tabs/mute") {
        return { muted: true };
      }
      return path === "/screencast" ? {} : undefined;
    });
    await controller.refreshAll();
    const close = controller.closeTab("tab-a");
    await flush();
    await controller.muteTab("raw-tab-b", true);
    list.resolve({ running: true, tabs: [{ ...both.tabs[1], muted: true }] });
    await close;
    expect(controller.activeTargetId).toBe("tab-b");
  });

  it.each(["recovered", "overlap", "stopped", "disconnected", "suspended"])(
    "rechecks an unconfirmed close without repeating it (%s)",
    async (outcome) => {
      const overlap = outcome === "overlap";
      const recovers = outcome === "recovered" || overlap;
      let reads = 0;
      const { controller, calls } = setup(async ({ path }) => {
        if (path === "/tabs/tab-b") {
          throw new Error("Close not acknowledged");
        }
        if (path === "/screenshot" && outcome === "disconnected") {
          throw new Error("Preview unavailable");
        }
        if (path !== "/tabs") {
          return undefined;
        }
        reads += 1;
        if (reads === 1) {
          const third = createBrowserPanelTestTab("tab-c", NEXT_URL, "Third");
          return overlap ? { running: true, tabs: [...both.tabs, third] } : both;
        }
        if (reads === 2 || (overlap && reads === 3) || outcome === "disconnected") {
          throw new Error("Connection lost");
        }
        return reads === 4 && recovers ? remaining : stopped;
      });
      const socket = await start(controller);
      const closing = controller.closeTab("tab-b");
      await flush();
      expect(controller.errorText).toBeNull();
      if (outcome === "suspended") {
        controller.suspendView();
      }
      const other = overlap ? controller.closeTab("tab-c") : undefined;
      await vi.advanceTimersByTimeAsync(2_000);
      await other;
      expect(await closing).toBe(outcome === "recovered" ? "verified" : false);
      expect(reads).toBe(outcome === "suspended" ? 2 : 4);
      expect(calls("/tabs/tab-b")).toHaveLength(1);
      expect(calls("/start")).toHaveLength(0);
      if (outcome === "disconnected") {
        socket.disconnect(1006);
        await vi.advanceTimersByTimeAsync(0);
        expect(calls("/screenshot")).toHaveLength(1);
        expect(controller.tabCheckFailed).toBe(true);
      }
      expect(controller.errorText).toBe(
        outcome === "disconnected" ? "Couldn’t check which tabs are open." : null,
      );
      if (recovers) {
        expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
        expect(controller.view?.targetId).toBe("tab-a");
      } else if (outcome === "stopped") {
        expect(controller).toMatchObject({ running: false, activeTargetId: null, view: null });
      }
    },
  );

  function setupUnconfirmedClose(...lists: unknown[]) {
    return setup(async ({ method, path }) => {
      if (method === "DELETE") {
        throw new Error("Close not acknowledged");
      }
      return path === "/tabs" ? lists.shift() : undefined;
    });
  }

  it.each([false, true])(
    "only lets a running list finish recovery after the stream closes (running: %s)",
    async (running) => {
      const survivor = { running: true, tabs: [both.tabs[1]] };
      const { controller, calls } = setupUnconfirmedClose(
        both,
        stopped,
        running ? survivor : stopped,
        survivor,
      );
      const socket = await start(controller);
      const closing = controller.closeTab("tab-a");
      await flush();
      socket.disconnect(4004, "target_closed");
      await flush();
      expect(controller.running).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      const current = sockets.at(-1)!;
      current.receive(nextReady);
      current.receive(screencastFrame(NEXT_URL));
      await closing;
      await flush();
      expect(calls("/tabs")).toHaveLength(running ? 3 : 4);
      expect(controller.activeTargetId).toBe("tab-b");
      expect(controller.view?.targetId).toBe("tab-b");
    },
  );

  it.each([
    [400, 2, false],
    [4_000, 5, "verified"],
  ] as const)(
    "applies the %s post-close recheck window without repeating the close",
    async (windowMs, reads, outcome) => {
      onTestFinished(
        bindUiTimeouts((key) => (key === "ui.browser.close-recheck-window" ? windowMs : undefined)),
      );
      const { controller, calls } = setupUnconfirmedClose(
        both,
        stopped,
        stopped,
        stopped,
        remaining,
      );
      await start(controller);
      const closing = controller.closeTab("tab-b");
      await vi.advanceTimersByTimeAsync(4_000);
      expect(await closing).toBe(outcome);
      expect(calls("/tabs")).toHaveLength(reads);
      expect(calls("/tabs/tab-b")).toHaveLength(1);
    },
  );

  it("does not restore a closed tab from a list requested between retries", async () => {
    const stale = createDeferred<unknown>();
    const { controller } = setupUnconfirmedClose(both, stopped, stale.promise, remaining);
    await start(controller);
    const closing = controller.closeTab("tab-b");
    await flush();
    const passive = controller.refreshAll();
    await vi.advanceTimersByTimeAsync(2_000);
    await closing;
    stale.resolve(both);
    await passive;
    expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  });

  it("clears the tab check warning when a newer list arrives after the last failure", async () => {
    const last = createDeferred<unknown>();
    const newer = createDeferred<unknown>();
    const { controller } = setupUnconfirmedClose(
      both,
      stopped,
      stopped,
      last.promise,
      newer.promise,
    );
    await start(controller);
    const closing = controller.closeTab("tab-b");
    await vi.advanceTimersByTimeAsync(2_000);
    const passive = controller.refreshAll();
    last.reject(new Error("Connection lost"));
    await closing;
    expect(controller.errorText).toBe("Couldn’t check which tabs are open.");
    newer.resolve(remaining);
    await passive;
    expect(controller.errorText).toBeNull();
    expect(controller.errorRetry).toBeNull();
    expect(controller.tabs.map((tab) => tab.id)).toEqual(["tab-a"]);
  });

  it("keeps the tab when the first check confirms the close did not take effect", async () => {
    const { controller, calls } = setupUnconfirmedClose(remaining, remaining);
    await start(controller);
    expect(await controller.closeTab("tab-a")).toBe(false);
    expect(calls("/tabs")).toHaveLength(2);
    expect(controller.errorText).toBeNull();
    expect(controller.activeTargetId).toBe("tab-a");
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

  it("remembers unsupported streaming until the route or client changes", async () => {
    const { controller, calls, host } = setup(async (envelope) => {
      if (envelope.path === "/screencast") {
        throw gatewayRequestError("INVALID_REQUEST", "Unsupported", {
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
          throw gatewayRequestError("INVALID_REQUEST", "browser navigation blocked by policy", {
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

  const signIn = { id: "request", tab: otherRoute };
  const status = { available: true, controlled: false, byYou: false, login: signIn };
  const ended = { type: "event" as const, event: "plugin.browser.login_ended", payload: signIn.id };

  it.each([
    { mode: "interact", sessionKey: "agent:main:chat" },
    { mode: "annotate", sessionKey: "agent:main:chat" },
    { mode: "interact", sessionKey: "agent:main:CHAT" },
  ] as const)(
    "pauses a $mode view for card sign-in ($sessionKey)",
    async ({ mode, sessionKey }) => {
      let pending = false;
      const { controller, host } = setup(async ({ path }) =>
        path === "/tabs"
          ? {
              running: true,
              tabs: [
                {
                  ...createBrowserPanelTestTab("tab-a", pending ? "" : NEXT_URL, "Page"),
                  ...(pending ? { urlUnavailableReason: "private" } : {}),
                },
              ],
            }
          : undefined,
      );
      host.sessionKey = sessionKey;
      const socket = await start(controller);
      controller.setMode(mode);
      pending = true;
      controller.handleGatewayEvent({
        type: "event",
        event: "plugin.browser.login_requested",
        payload: "agent:main:chat",
      });
      socket.disconnect(1000);
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.tabs[0]?.urlUnavailableReason).toBe("private");
      expect(controller.mode).toBe("interact");
      expect(controller.view).toBeNull();
      expect(controller.errorText).toBeNull();

      pending = false;
      controller.handleGatewayEvent(ended);
      await flush();
      await receive(sockets.at(-1)!, screencastFrame(NEXT_URL));
      expect(controller.view?.url).toBe(NEXT_URL);
      expect(controller.unavailableTabText).toBeNull();
      expect(controller.errorText).toBeNull();
    },
  );

  it.each(["tab refresh", "audio refresh", "tab failure"])(
    "reveals a cached private sign-in tab after %s",
    async (refresh) => {
      const tabs = createDeferred<unknown>();
      const manualStatus = createDeferred<unknown>();
      let manualTabRead = false;
      let audible = true;
      const login = {
        id: "manual-request",
        tab: { target: "host", profile: "openclaw", targetId: "raw-tab-b" },
      } as const;
      let pending = false;
      let manual = false;
      const visibleTabs = {
        running: true,
        tabs: [
          createBrowserPanelTestTab("tab-a", PAGE_URL, "Page"),
          { ...createBrowserPanelTestTab("tab-b", NEXT_URL, "Sign in"), muted: false, audible },
        ],
      };
      const { controller, host, calls } = setup(async ({ path, body }) => {
        if (path === "/control") {
          return manual && refresh === "audio refresh"
            ? manualStatus.promise
            : { ...status, login: manual ? login : null };
        }
        if (path === "/tabs") {
          if (manual && !manualTabRead) {
            manualTabRead = true;
            return tabs.promise;
          }
          return {
            ...visibleTabs,
            tabs: visibleTabs.tabs.map((tab) =>
              tab.tabId === "tab-b"
                ? {
                    ...tab,
                    audible,
                    ...(pending && !manual ? { url: "", urlUnavailableReason: "private" } : {}),
                  }
                : tab,
            ),
          };
        }
        if (path === "/operator/input" && refresh === "tab failure") {
          throw gatewayRequestError("INVALID_REQUEST", "browser navigation blocked by policy", {
            details: { reason: "navigation_blocked" },
          });
        }
        if (path === "/screencast" && body?.targetId === "tab-b") {
          return { ...minted, targetId: login.tab.targetId, url: NEXT_URL };
        }
        return undefined;
      });
      host.sessionKey = "agent:main:chat";
      const initialSocket = await start(controller);
      pending = true;
      controller.handleGatewayEvent({
        type: "event",
        event: "plugin.browser.login_requested",
        payload: host.sessionKey,
      });
      await flush();
      expect(controller.activeTargetId).toBe("tab-a");
      expect(controller.tabs[1]?.urlUnavailableReason).toBe("private");
      expect(controller.login).toBeNull();

      if (refresh === "tab failure") {
        await vi.advanceTimersByTimeAsync(400);
        controller.input.handleViewportKeydown(
          new KeyboardEvent("keydown", { key: "a", cancelable: true }),
        );
        await flush();
        expect(controller.errorText).toContain("Browser rules block this address.");
      }
      manual = true;
      controller.handleGatewayEvent({
        type: "event",
        event: "plugin.browser.login_view_changed",
        payload: host.sessionKey,
      });
      await flush();
      if (refresh === "audio refresh") {
        audible = false;
        await receive(initialSocket, JSON.stringify({ type: "audio" }));
        expect(controller.tabs[1]?.audible).toBe(false);
        manualStatus.resolve({ ...status, login });
      }
      if (refresh === "tab failure") {
        tabs.reject(gatewayRequestError("UNAVAILABLE", "Tab list temporarily unavailable"));
      } else {
        tabs.resolve(visibleTabs);
      }
      await flush();
      expect(controller.activeTargetId).toBe("tab-b");
      expect(controller.unavailableTabText).toBeNull();
      expect(controller.login?.id).toBe(login.id);
      expect(controller.view).toBeNull();
      const socket = sockets.at(-1)!;
      await receive(
        socket,
        JSON.stringify({
          type: "ready",
          targetId: login.tab.targetId,
          url: NEXT_URL,
          title: "Sign in",
        }),
      );
      await receive(socket, screencastFrame(NEXT_URL));
      expect(controller.view?.url).toBe(NEXT_URL);
      expect(controller.errorText).toBeNull();
      await controller.finishLogin(false);
      expect(calls("/login").map(([, request]) => request)).toMatchObject([
        { method: "POST", body: { id: login.id } },
      ]);
      expect(controller.login).toBeNull();
    },
  );

  it("defers a sign-in from another profile until control is released", async () => {
    let releases = 0;
    const login = { ...signIn, tab: { ...otherRoute, targetId: "account" } };
    const { controller, host } = setup(async ({ path, method }) => {
      if (path === "/tabs" && releases === 0) {
        return { running: true, tabs: [] };
      }
      if (path === "/control") {
        if (method === "DELETE") {
          releases++;
        }
        return { ...status, login, byYou: releases === 0 };
      }
      return undefined;
    });
    host.sessionKey = "agent:main:chat";
    controller.setState("controlling", true);
    controller.handleGatewayEvent({
      type: "event",
      event: "plugin.browser.login_view_changed",
      payload: host.sessionKey,
    });
    await flush();
    expect(releases).toBe(0);
    expect(controller.login?.id).toBe(login.id);
    expect(controller.controlling).toBe(true);
    controller.toggleControl();
    await flush();
    expect(releases).toBe(1);
    expect(controller.operations.route?.profile).toBe(login.tab.profile);
  });

  it("keeps handback final when the reply is lost after notification", async () => {
    const reply = createDeferred<unknown>();
    const { controller, host, calls } = setup(async ({ path }) => {
      if (path === "/control") {
        return status;
      }
      return path === "/login" ? reply.promise : undefined;
    });
    host.sessionKey = "agent:main:chat";
    controller.checkLogin();
    await vi.advanceTimersByTimeAsync(0);
    await receive(sockets.at(-1)!, screencastFrame());
    expect(controller.login?.id).toBe(signIn.id);
    const sending = controller.finishLogin(false);
    await controller.finishLogin(false);
    expect(calls("/login").map(([, request]) => request)).toMatchObject([
      { method: "POST", body: { id: signIn.id } },
    ]);
    controller.handleGatewayEvent(ended);
    reply.reject(new Error("Reply lost"));
    await sending;
    expect(controller.errorText).toBeNull();
    expect(controller.login).toBeNull();
  });

  it.each([true, false])("dismisses sign-in silently (cancel: %s)", async (cancel) => {
    const { controller, calls } = await live();
    controller.setState("login", signIn);
    await controller.finishLogin(cancel);
    expect(calls("/login").map(([, request]) => request)).toMatchObject([
      { method: cancel ? "DELETE" : "POST", body: { id: signIn.id } },
    ]);
    expect(controller.login).toBeNull();
    expect(controller.noticeText).toBeNull();
  });

  it("does not restore a sign-in ended while status was in flight", async () => {
    const reply = createDeferred<unknown>();
    const { controller, host } = setup(async ({ path }) =>
      path === "/control" ? reply.promise : undefined,
    );
    host.sessionKey = "agent:main:chat";
    controller.checkLogin();
    controller.handleGatewayEvent(ended);
    reply.resolve(status);
    await flush();
    expect(controller.login).toBeNull();
    expect(controller.controlAvailable).toBe(true);
  });

  it.each(["confirmed", "lost reply"])(
    "reconciles the sign-in after an alias close (%s)",
    async (outcome) => {
      let closed = false;
      const { controller, host, calls } = setup(async ({ path }) => {
        if (path === "/tabs/tab-a") {
          closed = true;
          if (outcome === "lost reply") {
            throw new Error("Close reply lost");
          }
          return { ok: true, targetId: signIn.tab.targetId };
        }
        if (path === "/control") {
          return closed ? { ...status, login: null } : status;
        }
        return closed && path === "/tabs" ? { running: true, tabs: [] } : undefined;
      });
      host.sessionKey = "agent:main:chat";
      controller.operations.resetRoute(otherRoute);
      await start(controller);
      expect(controller.login?.id).toBe(signIn.id);
      const result = await controller.closeTab("tab-a");
      await flush();
      expect(result).toBe(outcome === "confirmed" ? true : "verified");
      expect(calls("/tabs/tab-a")).toHaveLength(1);
      expect(controller.login).toBeNull();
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

  it.each([undefined, 1_500, 65_000])(
    "retires a stalled first frame at its %s budget and ignores late decode",
    async (configured) => {
      onTestFinished(
        bindUiTimeouts((key) =>
          key === "ui.browser.screencast-first-frame" ? configured : undefined,
        ),
      );
      const { controller, calls, pending } = await setup();
      if (configured !== undefined) {
        expect(calls("/screencast")[0]?.[1]).toMatchObject({ timeoutMs: configured });
        expect(calls("/screencast")[0]?.[2]).toMatchObject({ timeoutMs: configured });
      }
      const images = deferImages();
      sockets[0]!.receive(screencastFrame());
      await vi.advanceTimersByTimeAsync((configured ?? 30_000) - 1);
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
    },
  );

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
