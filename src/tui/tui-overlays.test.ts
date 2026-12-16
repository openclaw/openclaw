import type { Component } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createOverlayHandle } from "./tui-overlay-handle.test-support.js";
import { createOverlayHandlers } from "./tui-overlays.js";

const createComponent = (): Component => ({ render: () => ["dummy"], invalidate() {} });

describe("createOverlayHandlers", () => {
  it("routes overlays through the TUI overlay stack", () => {
    const handle = { ...createOverlayHandle(), hide: vi.fn() };
    let open = false;
    const host = {
      showOverlay: vi.fn(() => {
        open = true;
        return handle;
      }),
      hasOverlay: () => open,
      hideOverlay: vi.fn(),
      setFocus: vi.fn(),
    };

    const { openOverlay, closeOverlay } = createOverlayHandlers(host, createComponent);
    const overlay = createComponent();

    expect(openOverlay(overlay)).toBe(handle);
    expect(host.showOverlay).toHaveBeenCalledWith(overlay);

    closeOverlay(handle);
    expect(handle.hide).toHaveBeenCalledTimes(1);
    expect(host.setFocus).not.toHaveBeenCalled();
    expect(host.hideOverlay).not.toHaveBeenCalled();
  });

  it("restores fallback focus after nested handled overlays close", () => {
    let openCount = 2;
    const closingHandle = () => ({
      ...createOverlayHandle(),
      hide: () => {
        openCount -= 1;
      },
    });
    const lowerOverlay = closingHandle();
    const upperOverlay = closingHandle();
    const host = {
      showOverlay: vi.fn(),
      hideOverlay: vi.fn(),
      hasOverlay: () => openCount > 0,
      setFocus: vi.fn(),
    };
    const fallback = createComponent();
    const { closeOverlay } = createOverlayHandlers(host, () => fallback);

    closeOverlay(lowerOverlay);
    expect(host.setFocus).not.toHaveBeenCalled();

    closeOverlay(upperOverlay);
    expect(host.setFocus).toHaveBeenCalledWith(fallback);
  });
});
