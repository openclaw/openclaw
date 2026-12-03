import { describe, expect, it, vi } from "vitest";
import {
  client,
  documentView,
  loaded,
  message,
  proxyReady,
  settle,
  setupCanvasWidgetTests,
} from "./canvas-widget-view.test-support.ts";

setupCanvasWidgetTests();

describe("Canvas widget sandbox reload", () => {
  it("replays the canvas document when the same isolated frame boots again", async () => {
    const { view, frame } = await loaded();
    const post = vi.spyOn(frame.contentWindow!, "postMessage");
    const deliveries = () =>
      post.mock.calls
        .map(([data]) => data)
        .filter((data) => data.method === "ui/notifications/sandbox-resource-ready");

    proxyReady(frame);
    await settle(view);
    expect(deliveries()).toHaveLength(1);
    const first = deliveries()[0].params;
    message(frame, {
      method: "ui/notifications/sandbox-resource-loaded",
      params: { renderId: first.renderId },
    });

    proxyReady(frame);
    await settle(view);
    expect(deliveries()).toHaveLength(2);
    expect(deliveries()[1].params.html).toBe(documentView.html);
    expect(deliveries()[1].params.renderId).not.toBe(first.renderId);
    expect(client.request).toHaveBeenCalledOnce();
  });

  it("retires the old prompt port and adopts the reloaded sandbox's port", async () => {
    const { view, frame } = await loaded();
    proxyReady(frame);
    await settle(view);
    const offer = () => {
      const port = {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        close: vi.fn(),
        start: vi.fn(),
        postMessage: vi.fn(),
      };
      message(frame, { type: "openclaw:widget-prompt-offer" }, [port as unknown as MessagePort]);
      return port;
    };
    const first = offer();
    expect(first.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "openclaw:widget-prompt-host-ready",
    });
    message(frame, {
      method: "ui/notifications/sandbox-proxy-ready",
      params: { sandboxUrl: "wrong" },
    });
    expect(first.close).not.toHaveBeenCalled();
    proxyReady(frame);
    await settle(view);
    expect(first.close).toHaveBeenCalledOnce();
    const next = offer();
    expect(next.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: "openclaw:widget-prompt-host-ready",
    });
    expect(next.close).not.toHaveBeenCalled();
  });
});
