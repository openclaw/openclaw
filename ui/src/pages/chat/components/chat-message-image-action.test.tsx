/* @vitest-environment jsdom */
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { MessageImageAction } from "./chat-message-image-action.tsx";
import type { MessageMediaAction } from "./chat-message-media-actions.ts";
import { imageResponse, managedSource, stubObjectUrls } from "./chat-message-media.test-helpers.ts";

beforeEach(() => {
  vi.stubGlobal("Blob", NodeBlob);
  // Catalog rows below the fold are never admitted by the viewport.
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountAction(source: string) {
  const onOpenImage = vi.fn();
  let action: (() => MessageMediaAction) | undefined;
  const view = mountSolid(() => (
    <MessageImageAction
      image={{ url: source }}
      options={{ onOpenImage }}
      render={(next) => {
        action = next;
        return <span />;
      }}
    />
  ));
  flush();
  return { view, onOpenImage, action: () => action!() };
}

it("opens a catalog image tapped before its preview arrives from that preview, without Retry while loading", async () => {
  stubObjectUrls(() => "blob:release-diagram");
  const served = createDeferred();
  // Only the row's preview is served; a separate larger rendition would fail.
  const fetch = vi.fn(async () => {
    await served.promise;
    return fetch.mock.calls.length === 1 ? imageResponse() : new Response("busy", { status: 503 });
  });
  vi.stubGlobal("fetch", fetch);
  const { view, onOpenImage, action } = mountAction(managedSource("release-diagram"));
  try {
    expect(action()).toMatchObject({ pending: true });
    expect(action().onRetry).toBeUndefined();
    // Zooming after mount must not make the tap select a different rendition than the row shows.
    vi.stubGlobal("devicePixelRatio", 1.25);
    action().onOpen?.();
    await waitForSolid(() => expect(fetch).toHaveBeenCalled());
    expect(action().onRetry).toBeUndefined();
    expect(onOpenImage).not.toHaveBeenCalled();
    served.resolve();
    await waitForSolid(() =>
      expect(onOpenImage).toHaveBeenCalledWith(
        expect.objectContaining({ src: "blob:release-diagram" }),
      ),
    );
    expect(action()).toMatchObject({ pending: false, previewUrl: "blob:release-diagram" });
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});

it("ends a tapped open when the preview fails and retries that image on Retry", async () => {
  const fetch = vi.fn(async () => new Response("missing", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const { view, onOpenImage, action } = mountAction(managedSource("missing"));
  try {
    action().onOpen?.();
    await waitForSolid(() => expect(action().reason).toBe("Couldn’t load this image. Try again."));
    expect(action()).toMatchObject({ pending: false, onOpen: undefined });
    expect(action().onRetry).toBeTypeOf("function");
    expect(onOpenImage).not.toHaveBeenCalled();
    const requests = fetch.mock.calls.length;
    action().onRetry?.();
    await waitForSolid(() => expect(fetch.mock.calls.length).toBeGreaterThan(requests));
    await waitForSolid(() => expect(action().reason).toBe("Couldn’t load this image. Try again."));
    expect(onOpenImage).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});
