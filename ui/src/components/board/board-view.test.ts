import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred as deferred } from "../../../../test/helpers/promise.js";
import { BOARD_GRID_GAP, BOARD_GRID_ROW_HEIGHT } from "../../lib/board/grid.ts";
import "../../lib/toast-host.tsx";
import "../mcp-app-view.tsx";
import "./board-view.tsx";
import {
  createApplicationContextProvider,
  createApplicationGateway,
} from "../../test-helpers/application-context.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  answerDelete,
  expectText,
  mountWidget,
  widgetSnapshot,
  testId,
  boardWidget,
  callbacks,
  gatewayContext,
  mount,
  openBoardMenu,
  settleCells,
  snapshot,
} from "./board-view.test-support.ts";

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function frameMessage(frame: HTMLIFrameElement, data: object, ports: MessagePort[] = []) {
  window.dispatchEvent(
    new MessageEvent("message", {
      source: frame.contentWindow,
      origin: new URL(frame.src).origin,
      data,
      ports,
    }),
  );
}
function keyDown(target: EventTarget | undefined, key: string, altKey = false) {
  target?.dispatchEvent(
    new KeyboardEvent("keydown", { key, altKey, bubbles: true, cancelable: true }),
  );
}

const cellsOf = (root: ParentNode) => [...root.querySelectorAll("openclaw-board-widget-cell")];
const removeButton = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>(".board-widget__menu-danger");
const grantButton = (root: ParentNode, decision: "allow" | "reject") =>
  root.querySelector<HTMLButtonElement>(`[data-test-id="board-grant-${decision}"]`);
const sandboxSnapshot = (widget: Parameters<typeof widgetSnapshot>[0] = {}) =>
  widgetSnapshot({
    sandboxUrl: "/mcp-app-sandbox",
    sandboxPort: 18790,
    viewTicket: "ticket",
    ...widget,
  });
const documentUrl = () => "/__openclaw__/board/session/alpha/index.html?bt=ticket";

const boardPointerId = 7;
function pointer(
  target: EventTarget,
  type: string,
  clientY: number,
  clientX = 100,
  cancelable = false,
) {
  const event = new MouseEvent(type, {
    button: 0,
    clientX,
    clientY,
    bubbles: true,
    cancelable,
  });
  Object.defineProperty(event, "pointerId", { value: boardPointerId });
  target.dispatchEvent(event);
}

function resizeReflowCases() {
  let seed = 0x207112;
  const next = (count: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % count;
  };
  return Array.from({ length: 8 }, (_, index) => {
    const width = 4 + next(4);
    const slack = next(3);
    return {
      index,
      width,
      neighborWidth: 12 - width - slack,
      height: 2 + next(4),
      neighborHeight: 2 + next(4),
      grow: slack + 1 + next(2),
      growRows: 1 + next(3),
      columnStep: 58 + next(25),
    };
  });
}

function stubBoardDocumentFetch(read: () => Promise<Response>): void {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", ((input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    return url.includes("/__openclaw__/board/") ? read() : originalFetch(input, init);
  }) satisfies typeof fetch);
}

describe("openclaw-board-view", () => {
  it("retains one loading surface through snapshot and sandbox document readiness", async () => {
    vi.useFakeTimers();
    const response = deferred<Response>();
    const fetchMock = vi.fn(() => response.promise);
    stubBoardDocumentFetch(fetchMock);
    const view = document.createElement("openclaw-board-view");
    view.activeTabId = "main";
    view.callbacks = callbacks();
    view.widgetFrameUrl = documentUrl;
    const provider = createApplicationContextProvider(gatewayContext(null));
    provider.append(view);
    document.body.append(provider);
    await view.updateComplete;
    const skeleton = view.querySelector("openclaw-panel-loading-skeleton");
    expect(skeleton).not.toBeNull();
    view.snapshot = sandboxSnapshot();
    await settleCells(view);
    const frame = view.querySelector("iframe")!;
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-forms");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-popups");
    expect(frame.getAttribute("loading")).toBe("eager");
    const ready = deferred<{ renderId: string }>();
    vi.spyOn(frame.contentWindow!, "postMessage").mockImplementation((message) => {
      if (message.method === "ui/notifications/sandbox-resource-ready") {
        ready.resolve(message.params);
      }
    });
    const receive = (data: object) => frameMessage(frame, data);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(view.querySelectorAll("openclaw-panel-loading-skeleton")).toHaveLength(1);
    expect(view.querySelector("openclaw-panel-loading-skeleton")).toBe(skeleton);
    expect(view.querySelector(".board-view")?.hasAttribute("inert")).toBe(true);
    receive({ method: "ui/notifications/sandbox-proxy-ready", params: { sandboxUrl: frame.src } });
    response.resolve(new Response("<p>Dashboard</p>"));
    const { renderId } = await ready.promise;
    await settleCells(view);
    expect(view.querySelector("openclaw-panel-loading-skeleton")).toBe(skeleton);
    receive({ method: "ui/notifications/sandbox-resource-loaded", params: { renderId } });
    await vi.advanceTimersByTimeAsync(32);
    await settleCells(view);
    expect(view.querySelector("openclaw-panel-loading-skeleton")).toBeNull();
    expect(view.querySelector(".board-view")?.hasAttribute("inert")).toBe(false);
    expect(view.querySelector("iframe")).toBe(frame);
  });

  it("paces a stalled proxy retry without spending the authorization refresh budget", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response("<!doctype html><p>Ready document</p>"));
    stubBoardDocumentFetch(fetchMock);
    const frameLoadFailed = vi.fn(async () => undefined);
    const view = await mount({
      context: gatewayContext(null),
      callbacks: callbacks({ frameLoadFailed }),
      snapshot: sandboxSnapshot(),
      widgetFrameUrl: documentUrl,
    });
    const frame = view.querySelector("iframe")!;
    const source = frame.src;
    const reload = vi.spyOn(frame, "src", "set").mockImplementation(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await settleCells(view);
    expect(view.querySelector('.board-widget__notice[role="status"]')).not.toBeNull();
    expect(testId(view, "board-widget-error")).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reload).toHaveBeenCalledExactlyOnceWith(source);
    expect(frameLoadFailed).not.toHaveBeenCalled();
    expect(view.querySelector("iframe")).toBe(frame);
    frameMessage(frame, {
      method: "ui/notifications/sandbox-proxy-ready",
      params: { sandboxUrl: source },
    });
    await vi.advanceTimersByTimeAsync(0);
    await settleCells(view);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(view.querySelector('.board-widget__notice[role="status"]')).toBeNull();
    expect(testId(view, "board-widget-error")).toBeNull();
  });

  it("requires a renewed frame ticket before using a reconnected Gateway client", async () => {
    const firstRequest = vi.fn(async () => ({ ok: true }));
    const secondRequest = vi.fn(async () => ({ ok: true }));
    const fetchMock = vi.fn(async () => new Response("<!doctype html><p>weather</p>"));
    stubBoardDocumentFetch(fetchMock);
    let ticket = "ticket";
    const widget = () =>
      boardWidget({
        sandboxUrl: "/mcp-app-sandbox",
        sandboxPort: 18790,
        viewTicket: ticket,
        viewGeneration: "retained-document",
      });
    const context = gatewayContext({ request: firstRequest }, "/control");
    const connection = createApplicationGateway(context.gateway.snapshot);
    connection.gateway.connection.gatewayUrl = context.gateway.connection.gatewayUrl;
    const view = await mount({
      context: { ...context, gateway: connection.gateway },
      snapshot: snapshot({ widgets: [widget()] }),
      widgetFrameUrl: () => "/__openclaw__/board/session/alpha/index.html?bt=" + ticket,
    });
    const cell = view.querySelector("openclaw-board-widget-cell")!;
    const frame = cell.querySelector("iframe")!;
    const send = (data: object, ports: MessagePort[] = []) => frameMessage(frame, data, ports);
    send({ method: "ui/notifications/sandbox-proxy-ready", params: { sandboxUrl: frame.src } });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const bridgeChannel = new MessageChannel();
    onTestFinished(() => bridgeChannel.port2.close());
    const initialized = deferred<{ controlUiBaseUrl?: string }>();
    const renewed = deferred();
    bridgeChannel.port2.addEventListener("message", (event) => {
      if (event.data?.type !== "openclaw:widget-host-init") {
        return;
      }
      bridgeChannel.port2.postMessage(
        { type: "openclaw:widget-host-init-ack", ticket: event.data.ticket },
        [],
      );
      initialized.resolve(event.data);
      if (event.data.ticket === "renewed-ticket") {
        renewed.resolve();
      }
    });
    bridgeChannel.port2.start();
    send({ type: "openclaw:widget-bridge-port-offer" }, [bridgeChannel.port1]);
    expect((await initialized.promise).controlUiBaseUrl).toBe(window.location.origin + "/control");
    const emit = (id: string, requestTicket: string, status: string) =>
      new Promise<unknown>((resolve) => {
        const receive = (event: MessageEvent) => {
          if (event.data?.type === "openclaw:widget-bridge-response" && event.data.id === id) {
            bridgeChannel.port2.removeEventListener("message", receive);
            resolve(event.data);
          }
        };
        bridgeChannel.port2.addEventListener("message", receive);
        bridgeChannel.port2.postMessage(
          {
            type: "openclaw:widget-bridge-request",
            id,
            method: "state.emit",
            params: { payload: { status } },
            ticket: requestTicket,
          },
          [],
        );
      });
    await expect(emit("before-reconnect", ticket, "connecting")).resolves.toMatchObject({
      ok: true,
    });
    expect(firstRequest).toHaveBeenCalledExactlyOnceWith("board.event", {
      ticket,
      payload: { status: "connecting" },
    });
    connection.publish({
      ...connection.gateway.snapshot,
      client: gatewayContext({ request: secondRequest }).gateway.snapshot.client,
    });
    await settleCells(view);
    await expect(emit("retired-ticket", ticket, "online")).resolves.toMatchObject({
      ok: false,
      error: "Gateway unavailable",
    });
    expect(secondRequest).not.toHaveBeenCalled();
    ticket = "renewed-ticket";
    view.snapshot = snapshot({ widgets: [widget()] });
    await settleCells(view);
    await renewed.promise;
    await expect(emit("after-reconnect", ticket, "online")).resolves.toMatchObject({ ok: true });
    expect(secondRequest).toHaveBeenCalledExactlyOnceWith("board.event", {
      ticket,
      payload: { status: "online" },
    });
    expect(firstRequest).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(view.querySelector("iframe")).toBe(frame);
  });
  it("requests a fresh frame ticket after iframe errors or 401 loads", async () => {
    const frameLoadFailed = vi.fn(async () => undefined);
    const fetchMock = vi.fn(async () => new Response("expired", { status: 401 }));
    vi.stubGlobal("fetch", fetchMock);
    const view = await mount({
      callbacks: callbacks({ frameLoadFailed }),
      snapshot: widgetSnapshot(),
      widgetFrameUrl: () => "/__openclaw__/board/session/status/index.html?bt=expired",
    });
    const frame = view.querySelector("iframe");

    frame?.dispatchEvent(new Event("error"));
    await vi.waitFor(() => expect(frameLoadFailed).toHaveBeenCalledTimes(1));
    frame?.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(frameLoadFailed).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenCalledWith(
      "/__openclaw__/board/session/status/index.html?bt=expired",
      { cache: "no-store" },
    );
  });

  it("keeps retrying proactive ticket refresh after the initial outage", async () => {
    vi.useFakeTimers();
    stubBoardDocumentFetch(async () => new Response("<p>Current widget</p>"));
    const frameLoadFailed = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("gateway reconnecting"))
      .mockRejectedValueOnce(new Error("gateway reconnecting"))
      .mockRejectedValueOnce(new Error("gateway reconnecting"))
      .mockRejectedValueOnce(new Error("gateway reconnecting"))
      .mockResolvedValue(undefined);
    const view = await mount({
      context: gatewayContext(null),
      widgetFrameUrl: documentUrl,
      callbacks: callbacks({ frameLoadFailed }),
      snapshot: sandboxSnapshot({ viewTicketTtlMs: 15_000 }),
    });
    const cell = view.querySelector("openclaw-board-widget-cell")!;
    const frame = cell.querySelector("iframe");
    expect(frame).not.toBeNull();

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.advanceTimersByTimeAsync(4_000);

    expect(frameLoadFailed).toHaveBeenCalledTimes(5);
    await settleCells(view);
    expect(cell.querySelector("iframe")).toBe(frame);
    expect(testId(cell, "board-widget-error")).toBeNull();
  });

  it("bounds repeated frame ticket refreshes after persistent 401 responses", async () => {
    const frameLoadFailed = vi.fn(async () => undefined);
    let frameStatus = 401;
    let frameUrl = "/__openclaw__/board/session/status/index.html?bt=expired";
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(frameStatus === 401 ? "expired" : "ok", { status: frameStatus }),
      ),
    );
    const view = await mount({
      callbacks: callbacks({ frameLoadFailed }),
      snapshot: widgetSnapshot(),
      widgetFrameUrl: () => frameUrl,
    });
    const frame = view.querySelector("iframe");

    for (let attempt = 0; attempt < 4; attempt += 1) {
      frame?.dispatchEvent(new Event("load"));
      await Promise.resolve();
    }

    await vi.waitFor(() => expect(frameLoadFailed).toHaveBeenCalledTimes(3));
    await vi.waitFor(() =>
      expect(testId(view, "board-widget-error")?.querySelector("code")?.textContent).toBe(
        "The widget still couldn’t load after OpenClaw tried to renew access.",
      ),
    );

    frameStatus = 200;
    frameUrl = "/__openclaw__/board/session/status/index.html?bt=fresh";
    view.snapshot = snapshot({ revision: 2, widgets: [boardWidget()] });
    await settleCells(view);
    const freshFrame = view.querySelector("iframe");
    expect(freshFrame?.getAttribute("src")).toBe(frameUrl);
    freshFrame?.dispatchEvent(new Event("load"));
    await vi.waitFor(() => expect(view.querySelector("iframe")).toBe(freshFrame));
    expect(frameLoadFailed).toHaveBeenCalledTimes(3);
  });

  it("ignores authorization results from a superseded widget frame", async () => {
    const frameLoadFailed = vi.fn(async () => undefined);
    const probe = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => probe.promise),
    );
    const view = await mount({
      callbacks: callbacks({ frameLoadFailed }),
      snapshot: widgetSnapshot(),
      widgetFrameUrl: (_name, revision) =>
        `/__openclaw__/board/session/status/index.html?revision=${revision}`,
    });
    const frame = view.querySelector("iframe");
    frame?.dispatchEvent(new Event("load"));

    view.snapshot = snapshot({
      revision: 2,
      widgets: [boardWidget({ revision: 2 })],
    });
    await settleCells(view);
    expect(frame?.getAttribute("src")).toContain("revision=2");
    probe.resolve(new Response("expired", { status: 401 }));
    await Promise.resolve();
    await Promise.resolve();

    expect(frameLoadFailed).not.toHaveBeenCalled();
  });

  it("shows failed host operations in the board and originating cell", async () => {
    const applyOps = vi.fn(async () => {
      throw new Error("fixture write failed");
    });
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const frame = view.querySelector("iframe");
    await openBoardMenu(view);
    view.querySelector<HTMLButtonElement>(".board-widget__menu-danger")?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() => {
      expectText(view.querySelector(".board-view__error"), "Couldn’t save the dashboard change");
      expectText(testId(view, "board-widget-action-error"), "fixture write failed");
    });
    expect(view.querySelector("iframe")).toBe(frame);
    view.snapshot = { ...snapshot(), revision: 2 };
    await settleCells(view);
    expect(view.querySelector(".board-view__error")).toBeNull();
  });

  it("allows only one snapshot-derived board mutation at a time", async () => {
    const pending = deferred();
    const applyOps = vi.fn(() => pending.promise);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const cells = cellsOf(view);
    await openBoardMenu(cells[0]!);
    removeButton(cells[0]!)?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() => expect(applyOps).toHaveBeenCalledTimes(1));
    await settleCells(view);
    await openBoardMenu(cells[1]!);
    const secondRemove = removeButton(cells[1]!);
    expect(secondRemove?.disabled).toBe(true);
    secondRemove?.click();
    expect(applyOps).toHaveBeenCalledTimes(1);
    pending.resolve();
    await vi.waitFor(() => expect(secondRemove?.disabled).toBe(false));
  });

  it("clears a failed mutation during retry without replacing the widget document", async () => {
    const pending = deferred();
    const applyOps = vi
      .fn()
      .mockRejectedValueOnce(new Error("fixture write failed"))
      .mockImplementationOnce(() => pending.promise);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const frame = view.querySelector("iframe");
    await openBoardMenu(view);
    removeButton(view)?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() =>
      expectText(view.querySelector(".board-view__error"), "Couldn’t save the dashboard change"),
    );

    await openBoardMenu(view);
    const remove = removeButton(view);
    remove?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() => {
      expect(applyOps).toHaveBeenCalledTimes(2);
      expect(view.querySelector(".board-view__error")).toBeNull();
      expect(remove?.disabled).toBe(true);
    });
    expect(view.querySelector("iframe")).toBe(frame);

    pending.resolve();
    await vi.waitFor(() => {
      expect(remove?.disabled).toBe(false);
      expectText(view.querySelector(".board-announcer"), "Removed Alpha status");
    });
    expect(view.querySelector(".board-view__error")).toBeNull();
    expect(view.querySelector("iframe")).toBe(frame);
  });

  it("ignores a late operation failure after switching sessions", async () => {
    const pending = deferred();
    const applyOps = vi.fn(() => pending.promise);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    await openBoardMenu(view);
    removeButton(view)?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() => expect(applyOps).toHaveBeenCalledTimes(1));
    view.snapshot = { ...snapshot(), sessionKey: "agent:main:new-session" };
    await settleCells(view);
    pending.reject(new Error("old session failed"));
    await Promise.resolve();
    await Promise.resolve();
    expect(view.querySelector(".board-view__error")).toBeNull();
    expect(view.querySelector(".board-announcer")?.textContent?.trim()).toBe("");
  });

  it.each([
    { profile: "read-only", canMutate: false, canGrant: false, controls: false },
    { profile: "writer with approvals", canMutate: true, canGrant: true, controls: true },
  ])("gates dashboard controls for the $profile scope profile", async (profile) => {
    const view = await mount({
      snapshot: widgetSnapshot({ grantState: "pending" }),
      canMutate: profile.canMutate,
      canGrant: profile.canGrant,
    });

    expect(view.querySelector(".board-widget__drag-handle") !== null).toBe(profile.controls);
    expect(view.querySelector(".board-widget__resize-handle") !== null).toBe(profile.controls);
    expect(view.querySelector(".board-widget__menu") !== null).toBe(profile.controls);
    expect(grantButton(view, "allow")?.disabled).toBe(!profile.canGrant);
    expect(grantButton(view, "reject")?.disabled).toBe(!profile.canGrant);
  });

  it("does not schedule renewal when an in-flight MCP App load resolves after disconnect", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const pending = deferred<{
      status: "ready";
      viewId: string;
      expiresAtMs: number;
    }>();
    const widgetAppView = vi.fn(() => pending.promise);
    const refreshWidgetAppView = vi.fn(async () => ({
      status: "ready" as const,
      viewId: "mcp-app-renewed",
      expiresAtMs: 71_000,
    }));
    const view = await mount({
      snapshot: widgetSnapshot({ contentKind: "mcp-app" }),
      callbacks: callbacks({ widgetAppView, refreshWidgetAppView }),
    });
    expect(widgetAppView).toHaveBeenCalledWith("alpha", 1);

    view.remove();
    pending.resolve({ status: "ready", viewId: "late-view", expiresAtMs: 11_000 });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(refreshWidgetAppView).not.toHaveBeenCalled();
  });

  it("shows stale MCP Apps with retry and delete without breaking the board", async () => {
    const widgetAppView = vi.fn(async () => ({
      status: "stale" as const,
    }));
    const refreshWidgetAppView = vi.fn(async () => ({
      status: "ready" as const,
      viewId: "mcp-app-retried",
      expiresAtMs: Date.now() + 60_000,
    }));
    const applyOps = vi.fn(async () => undefined);
    const view = await mount({
      snapshot: widgetSnapshot({ contentKind: "mcp-app" }),
      callbacks: callbacks({ applyOps, widgetAppView, refreshWidgetAppView }),
      context: gatewayContext(null),
    });

    await vi.waitFor(() => expect(testId(view, "board-mcp-app-stale")).not.toBeNull());
    const notice = testId(view, "board-mcp-app-stale");
    expect(notice?.querySelector("strong")?.textContent).toBe("Couldn’t load this pinned app");
    expect(notice?.querySelector("span")?.textContent).toBe(
      "Select Retry to check if the app is available.",
    );
    const buttons = view.querySelectorAll<HTMLButtonElement>(
      '[data-test-id="board-mcp-app-stale"] button',
    );
    expect([...buttons].map((button) => button.textContent?.trim())).toEqual(["Retry", "Delete"]);
    buttons[1]?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() =>
      expect(applyOps).toHaveBeenCalledWith([{ kind: "widget_remove", name: "alpha" }]),
    );
    buttons[0]?.click();
    await vi.waitFor(() =>
      expect(view.querySelector<HTMLElement & { viewId: string }>("mcp-app-view")?.viewId).toBe(
        "mcp-app-retried",
      ),
    );
    expect(view.querySelector("mcp-app-view .mount")).not.toBeNull();
    expect(refreshWidgetAppView).toHaveBeenCalledWith("alpha", 1);
  });

  it("renders declared approval details instead of the generic copy", async () => {
    const view = await mountWidget({
      grantState: "pending",
      declaredSummary: ["Network access: https://api.example.com", "Tool access: lookup"],
      declared: { netOrigins: ["https://api.example.com"], tools: ["lookup"] },
    });
    const pending = testId(view, "board-pending");

    expect(pending?.querySelectorAll(".board-widget__grant-summary li")).toHaveLength(2);
    expectText(pending, "Network origins", "https://api.example.com", "Host tools and data");
    expect(pending?.textContent).not.toContain("This widget requested additional access.");
  });

  it("shows granted capabilities in a compact chip and tooltip", async () => {
    const view = await mountWidget({
      grantState: "granted",
      declared: { netOrigins: ["https://api.example.com"], tools: ["health"] },
    });
    const chip = testId(view, "board-capabilities-granted");
    const tooltip = chip?.closest("openclaw-tooltip") as
      | (HTMLElement & { content?: string })
      | null;

    expect(chip?.textContent?.trim()).toBe("Granted");
    expect(tooltip?.content).toContain("Network: https://api.example.com");
    expect(tooltip?.content).toContain("Tool: health");
  });

  it("serializes pending approval decisions while the callback is in flight", async () => {
    const pending = deferred();
    const grant = vi.fn(() => pending.promise);
    const view = await mount({
      snapshot: widgetSnapshot({ grantState: "pending" }),
      callbacks: callbacks({ grant }),
    });
    const allow = view.querySelector<HTMLButtonElement>('[data-test-id="board-grant-allow"]');
    const reject = view.querySelector<HTMLButtonElement>('[data-test-id="board-grant-reject"]');
    expect(view.querySelector("iframe")).toBeNull();
    allow?.click();
    reject?.click();
    expect(grant).toHaveBeenCalledTimes(1);
    const cell = view.querySelector("openclaw-board-widget-cell");
    await cell?.updateComplete;
    expect([allow?.disabled, reject?.disabled]).toEqual([true, true]);
    pending.resolve();
    await vi.waitFor(() => expect(allow?.disabled).toBe(false));
  });

  it("toasts an unconfirmed rejection and leaves successful decisions quiet", async () => {
    const toastHost = document.createElement("openclaw-toast-host");
    document.body.append(toastHost);
    const grant = vi.fn(async (_name: string, decision: "granted" | "rejected") => {
      if (decision === "rejected") {
        throw new Error("approval service unavailable");
      }
    });
    const source = widgetSnapshot({ grantState: "pending" });
    const view = await mount({ snapshot: source, callbacks: callbacks({ grant }) });
    const allow = view.querySelector<HTMLButtonElement>('[data-test-id="board-grant-allow"]');
    const reject = view.querySelector<HTMLButtonElement>('[data-test-id="board-grant-reject"]');
    allow?.click();
    await vi.waitFor(() => expect(grant).toHaveBeenCalledWith("alpha", "granted"));
    await vi.waitFor(() => expect(reject?.disabled).toBe(false));
    expect(toastHost.querySelector(".app-toast")).toBeNull();

    reject?.click();
    await vi.waitFor(() =>
      expectText(testId(view, "board-widget-action-error"), "approval service unavailable"),
    );
    await toastHost.updateComplete;
    await vi.dynamicImportSettled();
    await waitForSolid(() => {
      expect(toastHost.querySelector(".app-toast__message")?.textContent).toBe(
        "OpenClaw couldn’t confirm this widget rejection.",
      );
      expect(toastHost.querySelector(".app-toast__description")).toBeNull();
    });
    expect([allow?.disabled, reject?.disabled]).toEqual([false, false]);

    view.snapshot = structuredClone({ ...source, revision: source.revision + 1 });
    await settleCells(view);
    expect(testId(view, "board-widget-action-error")).toBeNull();
  });

  it("deletes only the confirmed widget and keeps the board when cancelled or replaced", async () => {
    vi.stubGlobal("__OPENCLAW_NATIVE_EMBED__", { platform: "android", formFactor: "phone" });
    const applyOps = vi.fn(async () => undefined);
    const initial = snapshot();
    const view = await mount({ snapshot: initial, callbacks: callbacks({ applyOps }) });
    const cell = cellsOf(view)[0]!;
    const requestDelete = async () => {
      await openBoardMenu(cell);
      view.querySelector<HTMLButtonElement>('[data-value="remove"]')!.click();
    };
    const nativeBack = () => {
      const event = new Event("openclaw:native-file-back", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    await requestDelete();
    await vi.waitFor(() => expect(document.body.textContent).toContain("Delete Alpha status?"));
    await answerDelete("Cancel");
    await settleCells(view);
    expect(applyOps).not.toHaveBeenCalled();
    expect(nativeBack()).toBe(false);

    await requestDelete();
    await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
    expect(nativeBack()).toBe(true);
    await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).toBeNull());
    expect(applyOps).not.toHaveBeenCalled();

    await requestDelete();
    view.activeTabId = "ops";
    view.snapshot = {
      ...initial,
      widgets: initial.widgets.map((widget) => ({ ...widget, instanceId: "refreshed" })),
    };
    await answerDelete("Delete widget");
    await vi.waitFor(() =>
      expect(applyOps).toHaveBeenCalledExactlyOnceWith([{ kind: "widget_remove", name: "alpha" }]),
    );

    view.activeTabId = "main";
    await settleCells(view);
    await requestDelete();
    await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).not.toBeNull());
    view.snapshot = { ...initial, sessionKey: "agent:main:other" };
    await vi.waitFor(() => expect(document.querySelector(".confirm-dialog")).toBeNull());
    expect(applyOps).toHaveBeenCalledOnce();
  });

  it("keeps a rejected widget inert and removable", async () => {
    const applyOps = vi.fn(async () => undefined);
    const view = await mount({
      snapshot: widgetSnapshot({ grantState: "rejected" }),
      callbacks: callbacks({ applyOps }),
    });
    expect(testId(view, "board-rejected")).not.toBeNull();
    expect(view.querySelector("iframe")).toBeNull();
    view.querySelector<HTMLButtonElement>('[data-test-id="board-rejected"] button')?.click();
    await answerDelete("Delete widget");
    await vi.waitFor(() =>
      expect(applyOps).toHaveBeenCalledWith([{ kind: "widget_remove", name: "alpha" }]),
    );
  });

  it("does not downgrade snapshots that advertise the shared sandbox contract", async () => {
    const frameLoadFailed = vi.fn(async () => undefined);
    const view = await mount({
      snapshot: widgetSnapshot({ viewTicket: "ticket" }),
      callbacks: callbacks({ frameLoadFailed }),
    });

    expect(view.querySelector("iframe")).toBeNull();
    const error = testId(view, "board-widget-error");
    expect(error?.querySelector("strong")?.textContent).toBe("Couldn’t load this widget.");
    expectText(error, "Couldn’t open the sandbox to display this content.");
    error?.querySelector<HTMLButtonElement>("button")?.click();
    expect(frameLoadFailed).toHaveBeenCalledWith("alpha");
  });

  it("keeps cell focus order stable and exposes menu labels", async () => {
    const view = await mount();
    const cells = [...view.querySelectorAll<HTMLElement>('[data-test-id="board-widget"]')];
    expect(cells.map((cell) => cell.getAttribute("tabindex"))).toEqual(["0", "-1"]);
    expect(cells.map((cell) => cell.getAttribute("aria-posinset"))).toEqual(["1", "2"]);
    expect(cells.map((cell) => cell.getAttribute("data-widget-name"))).toEqual(["alpha", "beta"]);
    for (const cell of cells) {
      const frame = cell.querySelector("iframe");
      expect(frame?.getAttribute("sandbox")).toBe("allow-scripts");
      expect(frame?.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(cell.getAttribute("aria-label")).toContain("Dashboard widget");
      const drag = cell.querySelector(".board-widget__drag-handle");
      const resize = cell.querySelector(".board-widget__resize-handle");
      const menu = cell.querySelector(".board-widget__menu-trigger");
      expect([drag?.getAttribute("tabindex"), resize?.getAttribute("tabindex")]).toEqual([
        null,
        null,
      ]);
      expect(menu?.getAttribute("aria-label")).toBe("Widget options");
    }

    cells[0]?.focus();
    keyDown(cells[0], "ArrowRight");
    await vi.waitFor(() => expect(document.activeElement).toBe(cells[1]));
    await vi.waitFor(() => expect(cells[1]?.getAttribute("tabindex")).toBe("0"));
  });

  it("navigates the nudged order while saving and announces only after acceptance", async () => {
    const save = deferred();
    const applyOps = vi.fn(() => save.promise);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const [first, second] = view.querySelectorAll<HTMLElement>('[data-test-id="board-widget"]');
    second!.focus();
    keyDown(second, "ArrowLeft", true);
    await settleCells(view);
    expect(applyOps).toHaveBeenCalledWith([{ kind: "widget_move", name: "beta", position: 0 }]);
    expect(second!.getAttribute("aria-posinset")).toBe("1");
    expect(document.activeElement).toBe(second);
    expect(view.querySelector(".board-announcer")?.textContent).toBe("");
    keyDown(second, "ArrowRight");
    await vi.waitFor(() => expect(document.activeElement).toBe(first));
    save.resolve();
    await vi.waitFor(() => expectText(view.querySelector(".board-announcer"), "Moved Beta chart"));
  });

  function reportSnapshot(overrides: Parameters<typeof boardWidget>[0]) {
    const initial = snapshot();
    const report = boardWidget({
      contentKind: "plugin",
      pluginKind: "session:report",
      ...overrides,
    });
    initial.widgets[0] = report;
    return { initial, report };
  }

  it("previews a native report in both tabs and restores it on refusal", async () => {
    const save = deferred();
    const applyOps = vi.fn(() => save.promise);
    const { initial, report } = reportSnapshot({
      instanceId: "report-instance",
      props: { blocks: [{ type: "text", text: "Schedule ready" }] },
    });
    const view = await mount({ snapshot: initial, callbacks: callbacks({ applyOps }) });
    const [cell, sibling] = cellsOf(view);
    await openBoardMenu(cell!);
    view.querySelector<HTMLButtonElement>('[data-value="move:ops"]')!.click();
    await settleCells(view);

    expect(applyOps).toHaveBeenCalledExactlyOnceWith([
      { kind: "widget_move", name: "alpha", tabId: "ops", position: 1 },
    ]);
    expect(cell!.hidden).toBe(true);
    expect(sibling!.hidden).toBe(false);
    expect(view.querySelector(".board-announcer")?.textContent).toBe("");
    view.activeTabId = "ops";
    await settleCells(view);
    expect(cell!.hidden).toBe(false);
    expect(cell!.widget).toBe(report);
    expect(cell!.querySelector(".board-widget")?.getAttribute("aria-posinset")).toBe("2");
    expect(cell!.querySelector("iframe")).toBeNull();
    const reportCard = cell!.querySelector<HTMLElement>(".board-widget")!;
    const destinationNeighbor = cellsOf(view)
      .find((entry) => entry.widget?.name === "ops-only")!
      .querySelector<HTMLElement>(".board-widget")!;
    reportCard.focus();
    keyDown(reportCard, "ArrowLeft");
    await vi.waitFor(() => expect(document.activeElement).toBe(destinationNeighbor));

    save.reject(new Error("The report move was refused"));
    await vi.waitFor(() =>
      expectText(view.querySelector(".board-view__error"), "Couldn’t save the dashboard change."),
    );
    expect(cell!.hidden).toBe(true);
    view.activeTabId = "main";
    await settleCells(view);
    expect(cell!.hidden).toBe(false);
    expect(cellsOf(view)).toContain(sibling);
    expect(cell!.widget).toBe(report);
  });

  it.each([false, true])(
    "retires a report preview on snapshot replacement (reply first: %s)",
    async (replyFirst) => {
      const save = deferred();
      const applyOps = vi.fn(() => save.promise);
      const { initial, report } = reportSnapshot({ instanceId: "original-report" });
      const view = await mount({ snapshot: initial, callbacks: callbacks({ applyOps }) });
      await openBoardMenu(cellsOf(view)[0]!);
      view.querySelector<HTMLButtonElement>('[data-value="move:ops"]')!.click();
      await settleCells(view);
      expect(cellsOf(view)[0]!.hidden).toBe(true);

      if (replyFirst) {
        save.resolve();
        await vi.waitFor(() => expectText(view.querySelector(".board-announcer"), "Moved"));
        expect(cellsOf(view)[0]!.hidden).toBe(true);
      }
      const replacement = { ...report, instanceId: "replacement-report" };
      view.snapshot = {
        ...initial,
        revision: 2,
        widgets: [replacement, ...initial.widgets.slice(1)],
      };
      await settleCells(view);
      const cell = cellsOf(view).find((entry) => entry.widget === replacement);
      expect(cell?.hidden).toBe(false);
      save.resolve();
      await settleCells(view);
      expect(cell?.hidden).toBe(false);
      expect(cell?.widget).toBe(replacement);
    },
  );

  it.each([
    ["example:board", "xl", 12, 8, "auto"],
    ["example:board", "lg", 8, 6, "fixed"],
    ["session:report", "xl", 12, 8, "fixed"],
  ])(
    "saves %s resized to %s from the menu",
    async (pluginKind, preset, sizeW, sizeH, heightMode) => {
      const applyOps = vi.fn(async () => undefined);
      const view = await mount({
        snapshot: snapshot({
          widgets: [boardWidget({ contentKind: "plugin", pluginKind, presentation: "full-bleed" })],
        }),
        callbacks: callbacks({ applyOps }),
      });
      const [cell] = cellsOf(view);
      await openBoardMenu(cell!);
      cell!.querySelector<HTMLButtonElement>(`[data-value="resize:${preset}"]`)!.click();
      await settleCells(view);
      expect(applyOps).toHaveBeenLastCalledWith([
        { kind: "widget_resize", name: "alpha", sizeW, sizeH, heightMode },
      ]);
    },
  );

  it("keeps the acknowledged report move through unrelated geometry edits on the held snapshot", async () => {
    const move = deferred();
    const resize = deferred();
    const nudge = deferred();
    const applyOps = vi
      .fn()
      .mockReturnValueOnce(move.promise)
      .mockReturnValueOnce(resize.promise)
      .mockReturnValueOnce(nudge.promise);
    const { initial, report } = reportSnapshot({ instanceId: "report-instance" });
    initial.widgets.push(boardWidget({ name: "third", position: 2 }));
    const view = await mount({ snapshot: initial, callbacks: callbacks({ applyOps }) });
    const [cell, sibling] = cellsOf(view);
    const siblingFrame = sibling!.querySelector("iframe");
    expect(siblingFrame).not.toBeNull();
    await openBoardMenu(cell!);
    view.querySelector<HTMLButtonElement>('[data-value="move:ops"]')!.click();
    move.resolve();
    await vi.waitFor(() => expectText(view.querySelector(".board-announcer"), "Moved"));
    expect(view.snapshot).toBe(initial);
    expect(cell!.hidden).toBe(true);

    await openBoardMenu(sibling!);
    sibling!.querySelector<HTMLButtonElement>('[data-value="resize:sm"]')!.click();
    await settleCells(view);
    expect(applyOps).toHaveBeenLastCalledWith([
      { kind: "widget_resize", name: "beta", sizeW: 3, sizeH: 3, heightMode: "fixed" },
    ]);
    expect(cell!.hidden).toBe(true);
    expect(sibling!.rect?.w).toBe(3);
    expect(sibling!.querySelector("iframe")).toBe(siblingFrame);
    resize.reject(new Error("Resize refused"));
    await vi.waitFor(() => expect(view.querySelector(".board-view__error")).not.toBeNull());
    expect(cell!.hidden).toBe(true);
    expect(sibling!.rect?.w).toBe(6);

    const third = cellsOf(view).find((entry) => entry.widget?.name === "third")!;
    const thirdCard = third.querySelector<HTMLElement>(".board-widget")!;
    thirdCard.focus();
    keyDown(thirdCard, "ArrowLeft", true);
    await settleCells(view);
    expect(applyOps).toHaveBeenLastCalledWith([
      { kind: "widget_move", name: "third", position: 0 },
    ]);
    expect(thirdCard.getAttribute("aria-posinset")).toBe("1");
    expect(cell!.hidden).toBe(true);
    nudge.resolve();
    await settleCells(view);

    view.activeTabId = "ops";
    await settleCells(view);
    expect(cell!.hidden).toBe(false);
    expect(cell!.widget).toBe(report);
    view.snapshot = {
      ...initial,
      revision: 2,
      widgets: [{ ...report, tabId: "ops", position: 1 }, ...initial.widgets.slice(1)],
    };
    await settleCells(view);
    expect(cell!.hidden).toBe(false);
    expect(cell!.layoutPreview).toBeUndefined();
  });

  it("leaves a live HTML widget in place until its menu move is confirmed", async () => {
    const save = deferred();
    const applyOps = vi.fn(() => save.promise);
    const initial = snapshot();
    const view = await mount({ snapshot: initial, callbacks: callbacks({ applyOps }) });
    const cell = cellsOf(view)[0]!;
    const frame = cell.querySelector("iframe");
    expect(frame).not.toBeNull();
    await openBoardMenu(cell);
    view.querySelector<HTMLButtonElement>('[data-value="move:ops"]')!.click();
    await settleCells(view);
    expect(applyOps).toHaveBeenCalledExactlyOnceWith([
      { kind: "widget_move", name: "alpha", tabId: "ops", position: 1 },
    ]);
    expect(cell.hidden).toBe(false);
    expect(cell.querySelector("iframe")).toBe(frame);
    view.snapshot = {
      ...initial,
      revision: 2,
      widgets: [{ ...initial.widgets[0]!, tabId: "ops", position: 1 }, ...initial.widgets.slice(1)],
    };
    save.resolve();
    await settleCells(view);
    expect(cell.hidden).toBe(true);
    expect(cell.querySelector("iframe")).toBe(frame);
  });

  it("leaves arrow keys from nested widget controls untouched", async () => {
    const applyOps = vi.fn(async () => undefined);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const menuButton = view.querySelector<HTMLButtonElement>(".board-widget__menu-trigger");
    menuButton?.focus();
    keyDown(menuButton ?? undefined, "ArrowRight", true);
    await Promise.resolve();
    expect(document.activeElement).toBe(menuButton);
    expect(applyOps).not.toHaveBeenCalled();
  });

  it("settles a same-turn resize from the pointer-up position", async () => {
    const applyOps = vi.fn(async () => undefined);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const handle = view.querySelector<HTMLElement>(".board-widget__resize-handle")!;
    pointer(handle, "pointerdown", 100);
    pointer(window, "pointerup", 100 + 2 * (BOARD_GRID_ROW_HEIGHT + BOARD_GRID_GAP));
    expect(applyOps).toHaveBeenCalledExactlyOnceWith([
      { kind: "widget_resize", name: "alpha", sizeW: 6, sizeH: 6, heightMode: "fixed" },
    ]);
    await settleCells(view);
    expect(view.querySelector(".board-widget--dragging")).toBeNull();
    expectText(view.querySelector(".board-announcer"), "Resized Alpha status");
  });

  it.each(resizeReflowCases())(
    "holds both cards at their resize preview until a rejected save restores them (seed 0x207112, case $index)",
    async ({ width, neighborWidth, height, neighborHeight, grow, growRows, columnStep }) => {
      const save = deferred();
      onTestFinished(() => save.resolve());
      const applyOps = vi.fn(() => save.promise);
      const view = await mount({
        callbacks: callbacks({ applyOps }),
        snapshot: snapshot({
          widgets: [
            boardWidget({ sizeW: width, sizeH: height, heightMode: "fixed" }),
            boardWidget({
              name: "beta",
              position: 1,
              sizeW: neighborWidth,
              sizeH: neighborHeight,
              heightMode: "fixed",
            }),
          ],
        }),
      });
      const grid = view.querySelector<HTMLElement>(".board-grid")!;
      vi.spyOn(grid, "getBoundingClientRect").mockReturnValue(
        new DOMRect(0, 0, 12 * columnStep - BOARD_GRID_GAP, 600),
      );
      const placement = () =>
        [...grid.querySelectorAll<HTMLElement>(".board-widget")].map(({ style }) => [
          style.gridColumn,
          style.gridRow,
        ]);
      const saved = [
        [`1 / span ${width}`, `1 / span ${height}`],
        [`${width + 1} / span ${neighborWidth}`, `1 / span ${neighborHeight}`],
      ];
      const resized = [
        [`1 / span ${width + grow}`, `1 / span ${height + growRows}`],
        [`1 / span ${neighborWidth}`, `${height + growRows + 1} / span ${neighborHeight}`],
      ];
      expect(placement()).toEqual(saved);
      const handle = grid.querySelector<HTMLElement>(".board-widget__resize-handle")!;
      onTestFinished(() => handle.releasePointerCapture(boardPointerId));
      const endY = 100 + growRows * (BOARD_GRID_ROW_HEIGHT + BOARD_GRID_GAP);
      const endX = 100 + grow * columnStep;
      pointer(handle, "pointerdown", 100);
      pointer(window, "pointermove", endY, endX);
      await settleCells(view);
      expect(placement()).toEqual(resized);

      pointer(window, "pointerup", endY, endX);
      await settleCells(view);
      expect(applyOps).toHaveBeenCalledExactlyOnceWith([
        {
          kind: "widget_resize",
          name: "alpha",
          sizeW: width + grow,
          sizeH: height + growRows,
          heightMode: "fixed",
        },
      ]);
      expect(placement(), "grid placement while the resize is still saving").toEqual(resized);

      save.reject(new Error("Resize was not saved"));
      await settleCells(view);
      expect(placement(), "grid placement after save rejection").toEqual(saved);
    },
  );

  it("cancels an in-progress gesture when the board becomes inactive", async () => {
    const applyOps = vi.fn(async () => undefined);
    const view = await mount({ callbacks: callbacks({ applyOps }) });
    const handle = view.querySelector<HTMLElement>(".board-widget__resize-handle");
    pointer(handle!, "pointerdown", 100, 100, true);
    await view.updateComplete;
    expect(view.querySelector(".board-widget--dragging")).not.toBeNull();

    view.active = false;
    await settleCells(view);
    expect(view.querySelector(".board-widget--dragging")).toBeNull();

    pointer(window, "pointerup", 200, 200);
    expect(applyOps).not.toHaveBeenCalled();
  });

  it("leaves tabs accessible when layout cannot be measured", async () => {
    const source = snapshot({
      tabs: Array.from({ length: 8 }, (_entry, position) => ({
        tabId: `tab-${position}`,
        title: `Tab ${position}`,
        position,
        chatDock: "right" as const,
      })),
      widgets: [],
    });
    const selectTab = vi.fn();
    const view = await mount({
      snapshot: source,
      activeTabId: "tab-7",
      callbacks: callbacks({ selectTab }),
    });
    const tabs = [...view.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(8);
    expect(tabs.at(-1)?.getAttribute("aria-selected")).toBe("true");
    tabs[6]!.click();
    await vi.waitFor(() => expect(selectTab).toHaveBeenCalledWith("tab-6"));
  });
});
