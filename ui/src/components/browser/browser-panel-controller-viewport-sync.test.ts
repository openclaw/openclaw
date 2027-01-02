import { beforeEach, expect, it, vi } from "vitest";
import { resizeBrowserViewport } from "./browser-client.ts";
import {
  setupBrowserPanelTestCleanup,
  stubScreenshotMedia,
  type BrowserRequestEnvelope,
} from "./browser-panel-controller-test-support.ts";
import { panelScenario } from "./browser-panel-stream.test-support.ts";

setupBrowserPanelTestCleanup();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  stubScreenshotMedia();
});

const url = "https://example.test/t";
const targetId = "tab-a";
const tab = { targetId, url };
const metrics = (cssWidth: number, cssHeight: number) => ({ result: { cssWidth, cssHeight, url } });
const screenshot = (id: string) => ({ path: "/fresh.png", targetId: id, url });

function scenario(
  routes: Record<string, (request: BrowserRequestEnvelope) => unknown>,
  activeTargetId?: string,
) {
  const state = panelScenario(activeTargetId, undefined, routes);
  if (activeTargetId) {
    state.controller.canAutoResizeViewport = true;
  }
  return state;
}

it.each([false, true, undefined])(
  "only auto-fits a browser whose owner allows it (canAutoResizeViewport=%s)",
  async (canAutoResizeViewport) => {
    const { client, request, host, controller, actions } = scenario({
      "/tabs": () => ({ running: true, canAutoResizeViewport, tabs: [tab] }),
      "/screenshot": () => screenshot(targetId),
      evaluate: () => metrics(1200, 800),
      resize: () => ({ ok: true }),
      clickCoords: () => ({ ok: true }),
    });
    controller.handleViewportResize(600, 400);
    await controller.refreshAll();
    await vi.advanceTimersByTimeAsync(300);
    expect(controller.view?.metrics).toMatchObject({ cssWidth: 1200, cssHeight: 800 });
    expect(actions("resize")).toHaveLength(canAutoResizeViewport ? 1 : 0);

    controller.handleViewportResize(300, 200);
    await vi.advanceTimersByTimeAsync(300);
    expect(actions("resize")).toHaveLength(canAutoResizeViewport ? 2 : 0);

    const stage = host.renderRoot.querySelector<HTMLElement>(".bp-stage")!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));
    controller.input.handleStageClick(new MouseEvent("click", { clientX: 75, clientY: 50 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(actions("clickCoords")).toEqual([{ kind: "clickCoords", targetId, x: 300, y: 200 }]);

    request.mockClear();
    await resizeBrowserViewport(client, { targetId, width: 900, height: 600 });
    expect(actions("resize")).toEqual([{ kind: "resize", targetId, width: 900, height: 600 }]);
    controller.suspendView();
  },
);

it("drops a debounced resize when the dock closes before it fires", async () => {
  const { host, controller, actions } = scenario({ resize: () => ({ ok: true }) }, targetId);

  controller.handleViewportResize(640, 480);
  host.open = false;
  await vi.advanceTimersByTimeAsync(300);

  expect(actions("resize")).toHaveLength(0);
});

it("re-syncs a revisited tab after its document changed size elsewhere", async () => {
  let revisitedA = false;
  const { controller, actions } = scenario(
    {
      "/screenshot": (request) => screenshot(String(request.body?.targetId)),
      "/tabs/focus": () => ({ ok: true }),
      resize: () => ({ ok: true }),
      evaluate: (request) =>
        request.body?.targetId === targetId && revisitedA ? metrics(900, 600) : metrics(700, 500),
    },
    targetId,
  );

  controller.handleViewportResize(700, 500);
  await vi.advanceTimersByTimeAsync(300);
  expect(actions("resize")).toHaveLength(1);

  async function selectTab(id: string) {
    const pending = controller.selectTab(id);
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    await vi.advanceTimersByTimeAsync(300);
  }
  await selectTab("tab-b");
  revisitedA = true;
  await selectTab(targetId);

  const resizes = actions("resize");
  expect(resizes.at(-1)).toEqual({ kind: "resize", targetId, width: 700, height: 500 });
  expect(resizes.filter((body) => body?.targetId === targetId)).toHaveLength(2);
});

it.each([
  [true, false],
  [false, false],
  [true, true],
])(
  "bounds retries after a lost viewport resize (recovers=%s, newer error=%s)",
  async (recovers, newerError) => {
    let attempts = 0;
    const recoverAt = newerError ? 3 : 2;
    const { controller, actions } = scenario(
      {
        "/screenshot": () => screenshot(targetId),
        evaluate: () =>
          recovers && attempts >= recoverAt ? metrics(640, 800) : metrics(1280, 600),
        resize: () => {
          attempts++;
          if (!recovers || attempts < recoverAt) {
            throw new Error("Resize failed");
          }
          return { ok: true };
        },
      },
      targetId,
    );
    await controller.refreshView(targetId);
    controller.handleViewportResize(640, 800);
    await vi.advanceTimersByTimeAsync(600);
    expect(actions("resize")).toHaveLength(1);
    expect(controller.errorText).toContain("Resize failed");
    if (newerError) {
      await controller.runAction(async () => {
        throw new Error("Navigation failed");
      });
      await vi.advanceTimersByTimeAsync(1200);
      expect(actions("resize")).toHaveLength(2);
      expect(controller.errorText).toContain("Navigation failed");
    }
    await vi.advanceTimersByTimeAsync(15000);
    if (newerError || !recovers) {
      expect(controller.errorText).toContain(newerError ? "Navigation failed" : "Resize failed");
    } else {
      expect(controller.errorText).toBeNull();
    }
    expect(actions("resize")).toHaveLength(recovers ? recoverAt : 3);
    expect(controller.view?.metrics?.cssHeight).toBe(recovers ? 800 : 600);
    controller.suspendView();
  },
);

it("checks changed remote dimensions within 300 ms during resize backoff", async () => {
  let width = 1280;
  const { controller, actions } = scenario(
    {
      "/screenshot": () => screenshot(targetId),
      evaluate: () => metrics(width, 600),
      resize: () => {
        if (width === 1280) {
          throw new Error("Resize failed");
        }
        return { ok: true };
      },
    },
    targetId,
  );
  await controller.refreshView(targetId);
  controller.handleViewportResize(640, 800);
  await vi.advanceTimersByTimeAsync(2100);
  expect(actions("resize")).toHaveLength(2);
  width = 1024;
  for (let frame = 0; frame < 3; frame++) {
    await controller.refreshView(targetId);
    expect(actions("resize")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(actions("resize")).toHaveLength(3);
  expect(controller.errorText).toBeNull();
  await vi.advanceTimersByTimeAsync(5000);
  expect(actions("resize")).toHaveLength(3);
  controller.suspendView();
});
