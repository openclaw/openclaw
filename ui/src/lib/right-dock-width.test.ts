/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import {
  chatPanelAvailableWidth,
  chatPanelWidth,
  hasSessionRightDock,
  onChatPanelResize,
  reserveChatPanel,
} from "./right-dock-width.ts";

describe("chat panel navigation fit", () => {
  it("projects the affected split column instead of the total chat page width", () => {
    const split = document.createElement("div");
    split.className = "chat-split-view";
    const column = document.createElement("div");
    column.className = "sidebar-region";
    const chat = document.createElement("div");
    column.append(chat);
    split.append(column);
    Object.defineProperty(split, "clientWidth", { value: 1520 });
    Object.defineProperty(column, "clientWidth", { value: 760 });

    try {
      reserveChatPanel(chat, 430);
      expect(chatPanelWidth()).toBe(430);
      expect(hasSessionRightDock()).toBe(true);
      expect(chatPanelAvailableWidth(1520)).toBe(330);
      expect(chatPanelAvailableWidth(1780)).toBe(460);
    } finally {
      reserveChatPanel(chat, 0);
    }
    expect(chatPanelAvailableWidth(1520)).toBe(1520);
  });

  it("notifies fit listeners when any affected pane changes", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    let updates = 0;
    const unsubscribe = onChatPanelResize(() => updates++);
    try {
      reserveChatPanel(first, 430);
      reserveChatPanel(second, 200);
      expect(chatPanelWidth()).toBe(430);
      expect(updates).toBe(2);
      reserveChatPanel(second, 240);
      expect(updates).toBe(3);
      expect(chatPanelAvailableWidth(900)).toBe(470);
    } finally {
      reserveChatPanel(first, 0);
      reserveChatPanel(second, 0);
      unsubscribe();
    }
  });
});
