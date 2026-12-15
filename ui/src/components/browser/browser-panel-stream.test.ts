import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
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

  it.each(["accepted", "lost reply"])(
    "sends one handback without taking control (%s)",
    async (outcome) => {
      const handback = createDeferred<{ ok: true }>();
      const login = {
        id: "request",
        tab: { target: "host", profile: "openclaw", targetId: "raw-tab-a" },
      };
      const { controller, host, calls } = setup(async (request) => {
        if (request.path === "/control") {
          return { available: true, controlled: false, byYou: false, login };
        }
        return request.path === "/login" ? handback.promise : undefined;
      });
      host.sessionKey = "agent:main:chat";
      controller.checkLogin();
      await vi.advanceTimersByTimeAsync(0);
      await receive(sockets.at(-1)!, screencastFrame());
      expect(controller.login).toMatchObject(login);
      expect(controller.controlling).toBe(false);
      const sending = controller.finishLogin(false);
      await controller.finishLogin(false);
      expect(calls("/login").map(([, request]) => request)).toMatchObject([
        { method: "POST", body: { id: login.id } },
      ]);
      controller.handleGatewayEvent({
        type: "event",
        event: "plugin.browser.login_ended",
        payload: login.id,
      });
      expect(controller.login).toBeNull();
      if (outcome === "lost reply") {
        handback.reject(new Error("reply lost"));
      } else {
        handback.resolve({ ok: true });
      }
      await sending;
      expect(controller.errorText).toBeNull();
      expect(controller.login).toBeNull();
      expect(controller.view?.targetId).toBe("tab-a");
    },
  );

  it("discovers host sign-in while the selected browser node is offline", async () => {
    const { controller, host } = setup(async (request) => {
      if (request.path === "/login") {
        return { login: { id: "request", tab: otherRoute } };
      }
      if (request.target !== "host") {
        throw new Error("Browser node offline");
      }
      return undefined;
    });
    host.sessionKey = "agent:main:chat";
    await controller.refreshAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.login?.id).toBe("request");
    expect(controller.operations.route).toMatchObject({ target: "host", profile: "other" });
    expect(controller.activeTargetId).toBe("tab-a");
  });

  it("finds a new request on refresh and dismisses it when another window hands back", async () => {
    let pending = false;
    const { controller, host } = setup(async ({ path }) =>
      path === "/control"
        ? {
            available: true,
            controlled: false,
            byYou: false,
            login: pending ? { id: "request", tab: otherRoute } : undefined,
          }
        : undefined,
    );
    host.sessionKey = "agent:main:chat";
    controller.operations.resetRoute(otherRoute);
    await start(controller);
    expect(controller.login).toBeNull();
    pending = true;
    await controller.refreshAll();
    await flush();
    expect(controller.login?.id).toBe("request");
    const notify = controller.handleGatewayEvent;
    notify({ type: "event", event: "plugin.browser.login_ended", payload: "other" });
    expect(controller.login?.id).toBe("request");
    notify({ type: "event", event: "plugin.browser.login_ended", payload: "request" });
    expect(controller.login).toBeNull();
    expect(controller.activeTargetId).toBe("tab-a");
  });

  it("ignores an ended sign-in in the first status reply", async () => {
    const status = createDeferred<unknown>();
    const { controller, host } = setup(async ({ path }) =>
      path === "/control" ? status.promise : undefined,
    );
    host.sessionKey = "agent:main:chat";
    controller.checkLogin();
    controller.handleGatewayEvent({
      type: "event",
      event: "plugin.browser.login_ended",
      payload: "done",
    });
    status.resolve({
      available: true,
      controlled: false,
      byYou: false,
      login: { id: "done", tab: otherRoute },
    });
    await flush();
    expect(controller.controlAvailable).toBe(true);
    expect(controller.login).toBeNull();
  });

  it("clears sign-in on refresh after another window hands back the same open tab", async () => {
    let pending = true;
    const { controller, host } = setup(async (request) =>
      request.path === "/control"
        ? {
            available: true,
            controlled: false,
            byYou: false,
            login: pending ? { id: "request", tab: otherRoute } : undefined,
          }
        : undefined,
    );
    host.sessionKey = "agent:main:chat";
    controller.checkLogin();
    await vi.advanceTimersByTimeAsync(0);
    await receive(sockets.at(-1)!, screencastFrame());
    expect(controller.login?.id).toBe("request");
    pending = false;
    await controller.refreshAll();
    await flush();
    expect(controller.login).toBeNull();
    expect(controller.activeTargetId).toBe("tab-a");
  });

  it("ignores a sign-in ended during a delayed control release check", async () => {
    const status = createDeferred<unknown>();
    const { controller, host } = setup(async ({ path, method }) => {
      if (path === "/control") {
        return method === "POST"
          ? { available: true, controlled: true, byYou: true }
          : status.promise;
      }
      if (path === "/login") {
        return { login: null };
      }
      return undefined;
    });
    host.sessionKey = "agent:main:chat";
    controller.toggleControl();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.controlling).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    controller.handleGatewayEvent({
      type: "event",
      event: "plugin.browser.login_ended",
      payload: "done",
    });
    status.resolve({
      available: true,
      controlled: false,
      byYou: false,
      login: { id: "done", tab: otherRoute },
    });
    await flush();
    expect(controller.controlling).toBe(false);
    expect(controller.login).toBeNull();
  });

  it("ignores a pending cancellation completed before its reply", async () => {
    const status = createDeferred<unknown>();
    const { controller, host, calls } = setup(async ({ path }) =>
      path === "/control" ? status.promise : undefined,
    );
    host.sessionKey = "agent:main:chat";
    controller.checkLogin();
    controller.handleGatewayEvent({
      type: "event",
      event: "plugin.browser.login_ended",
      payload: "closed",
    });
    status.resolve({
      available: true,
      controlled: false,
      byYou: false,
      pendingCancellationId: "closed",
    });
    await flush();
    expect(calls("/login")).toHaveLength(0);
  });

  it("retries pending cancellation when a preferred browser is stopped", async () => {
    const { controller, host, calls } = setup(async ({ path, method }) => {
      if (path === "/tabs") {
        return { running: false, tabs: [], loginPending: true };
      }
      if (path === "/login" && method === "GET") {
        return { pendingCancellationId: "closed" };
      }
      return undefined;
    });
    host.sessionKey = "agent:main:chat";
    await controller.selectTab(otherRoute.targetId, otherRoute, { focusBrowserTab: false });
    await flush();
    expect(calls("/login").map(([, request]) => request)).toMatchObject([
      { method: "GET" },
      { method: "DELETE", body: { id: "closed" } },
    ]);
    expect(calls("/start")).toHaveLength(0);
    expect(calls("/control")).toHaveLength(0);
  });

  it("retries a closed sign-in cancellation without starting Chrome", async () => {
    let attempts = 0;
    const { controller, host, calls } = setup(async (request) => {
      if (request.path === "/tabs") {
        return { running: false, tabs: [] };
      }
      if (request.path === "/control") {
        return {
          available: true,
          controlled: false,
          byYou: false,
          pendingCancellationId: "closed",
        };
      }
      if (request.path === "/login") {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("busy");
        }
      }
      return undefined;
    });
    host.sessionKey = "agent:main:chat";
    await controller.refreshAll();
    await flush();
    expect(controller.noticeText).toContain("notify");
    controller.suspendView();
    await controller.refreshAll();
    await flush();
    const cancel = { method: "DELETE", body: { id: "closed" } };
    expect(calls("/login").map(([, request]) => request)).toMatchObject([cancel, cancel]);
    expect(calls("/start")).toHaveLength(0);
    expect(controller.noticeText).toBeNull();
  });

  it.each([
    { target: "host" as const, profile: "openclaw", targetId: "raw-tab-a" },
    { ...otherRoute, targetId: "other-profile-tab" },
  ])("keeps an address started while the sign-in status was pending on $profile", async (tab) => {
    const { controller, host } = setup();
    host.sessionKey = "agent:main:chat";
    await start(controller);
    const request = { id: "request", tab };
    controller.beginNewTab();
    controller.setState("urlDraft", "https://example.test/new");
    await controller.showLogin(request, true);
    expect(controller.login?.id).toBe("request");
    expect(controller.loginUnavailable).toBe(false);
    expect(controller.pendingNewTab).toBe(true);
    expect(controller.urlDraft).toBe("https://example.test/new");
    controller.setState("pendingNewTab", false);
    await controller.showLogin(request);
    expect(controller.operations.route?.profile).toBe(tab.profile);
  });

  it("leaves inspect mode when sign-in reuses a live tab", async () => {
    const { controller, host } = setup();
    host.sessionKey = "agent:main:chat";
    const opening = controller.selectTab(otherRoute.targetId, otherRoute, {
      focusBrowserTab: false,
    });
    await flush();
    sockets.at(-1)!.receive(ready);
    sockets.at(-1)!.receive(screencastFrame());
    await opening;
    controller.setMode("inspect");
    await controller.showLogin({ id: "request", tab: otherRoute });
    expect(controller.mode).toBe("interact");
  });

  it("forgets the sign-in when the panel closes its tab by alias", async () => {
    let closed = false;
    const { controller, host } = setup(async (request) => {
      if (request.path === "/tabs/tab-a" && request.method === "DELETE") {
        closed = true;
        return { ok: true, targetId: "raw-tab-a" };
      }
      return closed && request.path === "/tabs" ? { running: true, tabs: [] } : undefined;
    });
    host.sessionKey = "agent:main:chat";
    await start(controller);
    await controller.showLogin({
      id: "request",
      tab: { target: "host", profile: "openclaw", targetId: "raw-tab-a" },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.login?.id).toBe("request");
    await controller.closeTab("tab-a");
    expect(controller.login).toBeNull();
  });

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
