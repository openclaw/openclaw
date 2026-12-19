import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openExternalUrlSafe,
  openSameOriginWindow,
  reserveExternalWindowForDeferredNavigation,
  resolveSafeExternalUrl,
} from "./open-external-url.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("resolveSafeExternalUrl", () => {
  const baseHref = "https://openclaw.ai/chat";

  it.each([
    ["https://example.com/a.png?x=1#y", "https://example.com/a.png?x=1#y"],
    ["/assets/pic.png", "https://openclaw.ai/assets/pic.png"],
    ["blob:https://openclaw.ai/abc-123", "blob:https://openclaw.ai/abc-123"],
    ["data:image/png;base64,iVBORw0KGgo=", null],
    ["javascript:alert(1)", null],
    ["file:///tmp/x.png", null],
    ["   ", null],
  ])("resolves %j to %j by default", (url, expected) => {
    expect(resolveSafeExternalUrl(url, baseHref)).toBe(expected);
  });

  it.each([
    ["data:image/png;base64,iVBORw0KGgo=", "data:image/png;base64,iVBORw0KGgo="],
    ["data:text/html,<script>alert(1)</script>", null],
    ["data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' />", null],
    ["data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIC8+", null],
  ])("resolves %j to %j when data images are enabled", (url, expected) => {
    expect(resolveSafeExternalUrl(url, baseHref, { allowDataImage: true })).toBe(expected);
  });
});

describe("openExternalUrlSafe", () => {
  it("nulls opener when window.open returns a proxy-like object", () => {
    const openedLikeProxy = {
      opener: { postMessage: () => void 0 },
    } as unknown as WindowProxy;
    const openMock = vi
      .spyOn(window, "open")
      .mockImplementation(() => openedLikeProxy as unknown as Window);

    const opened = openExternalUrlSafe("https://example.com/safe.png");

    expect(openMock).toHaveBeenCalledWith(
      "https://example.com/safe.png",
      "_blank",
      "noopener,noreferrer",
    );
    expect(opened).toBe(openedLikeProxy);
    expect(openedLikeProxy.opener).toBeNull();
  });
});

describe("reserveExternalWindowForDeferredNavigation", () => {
  it.each([undefined, true])(
    "opens an inert placeholder and detaches its opener (popup=%s)",
    (popup) => {
      const openedLikeProxy = {
        opener: { postMessage: () => void 0 },
      } as unknown as WindowProxy;
      const openMock = vi
        .spyOn(window, "open")
        .mockImplementation(() => openedLikeProxy as unknown as Window);

      const opened = reserveExternalWindowForDeferredNavigation(
        popup === undefined ? undefined : { popup },
      );

      expect(openMock).toHaveBeenCalledWith("about:blank", "_blank", popup ? "popup" : undefined);
      expect(opened).toBe(openedLikeProxy);
      expect(openedLikeProxy.opener).toBeNull();
    },
  );
});

describe("openSameOriginWindow", () => {
  it("keeps the opener for a page on this origin and refuses other origins", () => {
    const popup = document.createElement("iframe");
    document.body.append(popup);
    const opened = popup.contentWindow!;
    const openMock = vi.spyOn(window, "open").mockReturnValue(opened);

    expect(openSameOriginWindow("/_loader/v2.html?member-kit")).toBe(opened);
    expect(openMock).toHaveBeenCalledWith(
      new URL("/_loader/v2.html?member-kit", window.location.href).href,
      "_blank",
    );
    expect(openSameOriginWindow("https://other.example/_loader/v2.html")).toBeNull();
    expect(openSameOriginWindow("javascript:alert(1)")).toBeNull();
    expect(openMock).toHaveBeenCalledOnce();
    popup.remove();
  });
});
