import { expect, it, vi } from "vitest";
import { observeChatDetailsDestination } from "./chat-details-geometry.ts";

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
