/* @vitest-environment jsdom */
import { Blob as NodeBlob } from "node:buffer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { MessageImageAction } from "./chat-message-images-solid.tsx";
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

it("opens a catalog image tapped before its preview arrives and offers Retry only after a failure", async () => {
  stubObjectUrls(() => "blob:release-diagram");
  const served = createDeferred<void>();
  const fetch = vi.fn(async () => {
    await served.promise;
    return imageResponse();
  });
  vi.stubGlobal("fetch", fetch);
  const { view, onOpenImage, action } = mountAction(managedSource("release-diagram"));
  try {
    expect(action()).toMatchObject({ pending: true });
    expect(action().onRetry).toBeUndefined();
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
  } finally {
    view.unmount();
  }
});

it("ends a tapped open when the preview fails and offers Retry for that failure", async () => {
  const fetch = vi.fn(async () => new Response("missing", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  const { view, onOpenImage, action } = mountAction(managedSource("missing"));
  try {
    action().onOpen?.();
    await waitForSolid(() => expect(action().reason).toBe("Couldn’t load this image. Try again."));
    expect(action()).toMatchObject({ pending: false, onOpen: undefined });
    expect(action().onRetry).toBeTypeOf("function");
    expect(onOpenImage).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});
