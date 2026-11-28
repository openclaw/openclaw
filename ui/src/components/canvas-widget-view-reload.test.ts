import { describe, expect, it, onTestFinished, vi } from "vitest";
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

  it("retires the old prompt port on reload and adopts the replacement port", async () => {
    const { view, frame } = await loaded();
    proxyReady(frame);
    await settle(view);
    const offer = () => {
      const channel = new MessageChannel();
      onTestFinished(() => {
        channel.port1.close();
        channel.port2.close();
      });
      const ready = vi.spyOn(channel.port1, "postMessage");
      const close = vi.spyOn(channel.port1, "close");
      message(frame, { type: "openclaw:widget-prompt-offer" }, [channel.port1]);
      expect(ready).toHaveBeenCalledExactlyOnceWith({ type: "openclaw:widget-prompt-host-ready" });
      return close;
    };
    const close = offer();
    message(frame, {
      method: "ui/notifications/sandbox-proxy-ready",
      params: { sandboxUrl: "wrong" },
    });
    expect(close).not.toHaveBeenCalled();
    proxyReady(frame);
    await settle(view);
    expect(close).toHaveBeenCalledOnce();
    const replacementClose = offer();
    expect(replacementClose).not.toHaveBeenCalled();
  });
});
