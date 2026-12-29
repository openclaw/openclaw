/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import {
  chatPanelWidth,
  hasSessionRightDock,
  onChatPanelResize,
  reserveChatPanel,
} from "./right-dock-width.ts";

describe("chat panel reserved width", () => {
  it("reports the widest open chat panel and notifies on changes", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    let notifications = 0;
    const stop = onChatPanelResize(() => notifications++);
    try {
      reserveChatPanel(first, 300);
      expect(chatPanelWidth()).toBe(300);
      expect(hasSessionRightDock()).toBe(true);
      expect(notifications).toBe(1);

      reserveChatPanel(first, 300);
      expect(notifications).toBe(1);

      reserveChatPanel(second, 200);
      expect(chatPanelWidth()).toBe(300);
      expect(notifications).toBe(2);

      reserveChatPanel(first, 0);
      expect(chatPanelWidth()).toBe(200);

      reserveChatPanel(second, 0);
      expect(chatPanelWidth()).toBe(0);
      expect(notifications).toBe(4);
    } finally {
      stop();
      reserveChatPanel(first, 0);
      reserveChatPanel(second, 0);
    }
  });
});
