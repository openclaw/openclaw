import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import {
  createBrowserClient,
  createBrowserPanelTestController,
  createBrowserPanelTestMetrics as metrics,
  setupBrowserPanelTestCleanup,
  stubScreenshotMedia,
} from "./browser-panel-controller-test-support.ts";

setupBrowserPanelTestCleanup();
beforeEach(() => vi.useFakeTimers());

const latestUrl = "https://example.test/latest";
const latestCapture = { path: "/latest.png", targetId: "raw-a", url: latestUrl };

function setupFeedback() {
  stubScreenshotMedia();
  const screenshot = vi.fn(async () => latestCapture);
  const { client } = createBrowserClient(async (envelope) =>
    envelope.path === "/screenshot" ? screenshot() : metrics(latestUrl, "Latest"),
  );
  const controller = createBrowserPanelTestController(client, "tab-a");
  async function type(key: string, count = 1, delay = 350) {
    for (let index = 0; index < count; index += 1) {
      controller.input.handleViewportKeydown(new KeyboardEvent("keydown", { key }));
      await vi.advanceTimersByTimeAsync(delay);
    }
  }
  return { controller, screenshot, type };
}

it("refreshes fallback feedback during continuous input instead of waiting for idle", async () => {
  const { controller, screenshot, type } = setupFeedback();
  await type("a", 4, 100);
  expect(screenshot).toHaveBeenCalledTimes(1);
  expect(controller.view?.url).toBe(latestUrl);
  await type("b");
  expect(screenshot).toHaveBeenCalledTimes(2);
  controller.suspendView();
});

it("keeps a slow fallback capture and delivers trailing input feedback", async () => {
  const capture = createDeferred<typeof latestCapture>();
  const { controller, screenshot, type } = setupFeedback();
  screenshot.mockImplementationOnce(() => capture.promise);
  await type("a");
  expect(screenshot).toHaveBeenCalledTimes(1);
  await type("b", 8, 100);
  expect(screenshot).toHaveBeenCalledTimes(1);
  capture.resolve({ path: "/first.png", targetId: "raw-a", url: "https://example.test/first" });
  await vi.advanceTimersByTimeAsync(0);
  expect(controller.view?.url).toBe("https://example.test/first");
  await vi.advanceTimersByTimeAsync(350);
  expect(screenshot).toHaveBeenCalledTimes(2);
  expect(controller.view?.url).toBe(latestUrl);
  controller.suspendView();
});

it.each([true, false])("coalesces wheel bursts at the %s live-stream cadence", async (live) => {
  const { client, request } = createBrowserClient(async () => ({ result: true }));
  const controller = createBrowserPanelTestController(client, "tab-a");
  vi.spyOn(controller.stream, "ownsView").mockReturnValue(live);
  const delay = live ? 50 : 150;
  const wheel = (deltaX: number, deltaY: number) =>
    controller.input.handleWheel(new WheelEvent("wheel", { deltaX, deltaY, cancelable: true }));
  wheel(5, 60);
  wheel(7, 40);
  await vi.advanceTimersByTimeAsync(delay - 1);
  expect(request).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(request).toHaveBeenCalledOnce();
  const action = request.mock.calls[0]?.[1];
  expect(action).toMatchObject({
    path: "/act",
    body: {
      targetId: "tab-a",
      kind: "evaluate",
      fn: expect.stringContaining("window.scrollBy(12, 100)"),
    },
  });
  controller.suspendView();
});

it.each([false, true])(
  "bounds slow live scrolls and cancels stale deltas (suspend: %s)",
  async (suspend) => {
    const first = createDeferred<{ result: boolean }>();
    const { client, request } = createBrowserClient(async () => first.promise);
    const controller = createBrowserPanelTestController(client, "tab-a");
    vi.spyOn(controller.stream, "ownsView").mockReturnValue(true);
    for (let i = 0; i < 5; i++) {
      controller.input.handleWheel(
        new WheelEvent("wheel", { deltaX: 2, deltaY: 40, cancelable: true }),
      );
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(request).toHaveBeenCalledOnce();
    if (suspend) {
      controller.suspendView();
    }
    first.resolve({ result: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(suspend ? 1 : 2);
    if (!suspend) {
      expect(request.mock.calls[1]?.[1]).toMatchObject({
        path: "/act",
        body: { targetId: "tab-a", fn: expect.stringContaining("window.scrollBy(8, 160)") },
      });
      controller.suspendView();
    }
  },
);
