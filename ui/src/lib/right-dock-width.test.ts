/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import {
  fitSidebarLayout,
  SIDEBAR_DIVIDER_WIDTH_PX,
} from "../pages/chat/sidebar-layout-geometry.ts";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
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
      reserveChatPanel(chat, { width: 430 });
      expect(chatPanelWidth()).toBe(430);
      expect(hasSessionRightDock()).toBe(true);
      expect(chatPanelAvailableWidth(1520)).toBe(330);
      expect(chatPanelAvailableWidth(1780)).toBe(460);
    } finally {
      reserveChatPanel(chat, null);
    }
    expect(chatPanelAvailableWidth(1520)).toBe(1520);
  });

  it("recalculates a saved wide dock at the width Sessions would leave", () => {
    const chat = document.createElement("div");
    const layout = {
      dock: "right",
      columns: [{ id: "column", width: 900, panels: [], activePanelId: "panel" }],
    } as unknown as SidebarLayout;
    const project = (paneWidth: number) => {
      const column = fitSidebarLayout(layout, paneWidth)?.columns[0];
      return column ? Math.min(paneWidth, column.width + SIDEBAR_DIVIDER_WIDTH_PX) : paneWidth;
    };

    try {
      reserveChatPanel(chat, { width: 839 });
      expect(chatPanelAvailableWidth(1120)).toBeLessThan(400);

      reserveChatPanel(chat, { width: 839, project, key: layout });
      expect(chatPanelAvailableWidth(1120)).toBe(436);
    } finally {
      reserveChatPanel(chat, null);
    }
  });

  it("notifies fit listeners when any affected pane changes", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    let updates = 0;
    const unsubscribe = onChatPanelResize(() => updates++);
    try {
      reserveChatPanel(first, { width: 430 });
      reserveChatPanel(second, { width: 200 });
      expect(chatPanelWidth()).toBe(430);
      expect(updates).toBe(2);
      reserveChatPanel(second, { width: 240 });
      expect(updates).toBe(3);
      expect(chatPanelAvailableWidth(900)).toBe(470);
    } finally {
      reserveChatPanel(first, null);
      reserveChatPanel(second, null);
      unsubscribe();
    }
  });
});
