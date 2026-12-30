import { expect, it, vi } from "vitest";
import { scheduleLayout } from "../../../lib/layout-frame.ts";
import {
  measureChatDetailsFrame,
  measureChatDetailsPosition,
  observeChatDetailsDestination,
} from "./chat-details-geometry.ts";

it("repositions once in the layout frame and keeps a side panel transition", async () => {
  const pane = document.createElement("div");
  pane.className = "sidebar-region--open";
  const reposition = vi.fn();
  const stop = observeChatDetailsDestination(pane, reposition);
  try {
    pane.className = "";
    await Promise.resolve();
    pane.style.setProperty("--side-panel-width", "320px");
    await Promise.resolve();
    // Measuring from the observer would force a layout before the commit ends.
    expect(reposition).not.toHaveBeenCalled();
    await new Promise(requestAnimationFrame);
    expect(reposition.mock.calls).toEqual([[true]]);
  } finally {
    stop();
  }
});

// A pane mutation shares its read frame with unrelated geometry owners.
it("applies Details positioning only after the other frame readers", async () => {
  const pane = document.createElement("div");
  const phases: string[] = [];
  const stop = observeChatDetailsDestination(pane, () => {
    phases.push("details read");
    return () => {
      phases.push("details write");
    };
  });
  try {
    pane.style.width = "700px";
    await Promise.resolve();
    scheduleLayout({}, () => {
      phases.push("other read");
    });
    await new Promise(requestAnimationFrame);
    expect(phases).toEqual(["details read", "other read", "details write"]);
  } finally {
    stop();
  }
});

it("measures desktop geometry without mutating frame or panel styles", () => {
  const pane = document.createElement("div");
  const frame = document.createElement("div");
  const panel = document.createElement("div");
  pane.style.cssText =
    "width: 1440px; --desktop-side-reserve: 320px; --desktop-divider-reserve: 8px";
  vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 900, 600));
  const result = measureChatDetailsFrame({
    host: pane,
    pane,
    frame,
    mobile: false,
    conversationVisible: true,
    isDesktop: true,
  });
  const property = "--chat-details-frame-width";
  expect(result?.dockingWidth).toBe(1112);
  expect(frame.style.getPropertyValue(property)).toBe("");
  result?.applyFrameWidth?.();
  expect(frame.style.getPropertyValue(property)).toBe("1112px");

  const applyPanel = measureChatDetailsPosition(
    panel,
    new DOMRect(0, 50, 600, 400),
    true,
    false,
    true,
    undefined,
    () => false,
    () => undefined,
  );
  expect(panel.style.cssText).toBe("");
  expect(applyPanel).toBeTypeOf("function");
  applyPanel?.();
  expect(panel.style.top).toBe("8px");
  expect(panel.style.width).toBe("300px");
  expect(panel.style.height).toBe("auto");
});
