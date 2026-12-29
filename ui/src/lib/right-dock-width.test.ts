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

function chatLayout(width: number): SidebarLayout {
  return {
    columns: [
      {
        id: "side-panel-column",
        side: "right",
        panels: [
          { id: "conversation", slot: "conversation" },
          { id: "workspace", slot: "workspace" },
        ],
        activePanelId: "workspace",
        width,
        height: 360,
      },
    ],
    mainPanelId: "conversation",
    open: true,
  };
}

function mainConversationProjection(layout: SidebarLayout) {
  return (paneWidth: number) => {
    const column = fitSidebarLayout(layout, paneWidth)?.columns[0];
    return column ? Math.min(paneWidth, column.width + SIDEBAR_DIVIDER_WIDTH_PX) : paneWidth;
  };
}

describe("chat panel navigation fit", () => {
  it("projects the affected split column instead of the total chat page width", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(430);
    const project = mainConversationProjection(layout);

    try {
      reserveChatPanel(chat, { width: 430, fraction: 0.5, project, key: layout });
      expect(chatPanelWidth()).toBe(430);
      expect(hasSessionRightDock()).toBe(true);
      expect(chatPanelAvailableWidth(1520)).toBe(318);
      expect(chatPanelAvailableWidth(1780)).toBe(448);
    } finally {
      reserveChatPanel(chat, null);
    }
    expect(chatPanelAvailableWidth(1520)).toBe(1520);
  });

  it("recalculates a saved wide dock at the width Sessions would leave", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(900);
    const project = mainConversationProjection(layout);

    try {
      reserveChatPanel(chat, { width: 839, fraction: 1, project: () => 839, key: "measured" });
      expect(chatPanelAvailableWidth(1120)).toBeLessThan(400);

      reserveChatPanel(chat, { width: 839, fraction: 1, project, key: layout });
      expect(chatPanelAvailableWidth(1120)).toBe(436);
    } finally {
      reserveChatPanel(chat, null);
    }
  });

  it("projects a clamped side conversation track from its layout", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(430);
    const sideProjection = (paneWidth: number) => {
      const column = fitSidebarLayout(layout, paneWidth)?.columns[0];
      return column ? paneWidth - Math.min(paneWidth, column.width) : paneWidth;
    };

    try {
      reserveChatPanel(chat, { width: 324, fraction: 1, project: sideProjection, key: layout });
      expect(chatPanelAvailableWidth(690)).toBe(366);
      expect(chatPanelAvailableWidth(948)).toBe(430);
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
      reserveChatPanel(first, { width: 430, fraction: 1, project: () => 430, key: "first" });
      reserveChatPanel(second, { width: 200, fraction: 1, project: () => 200, key: "second" });
      expect(chatPanelWidth()).toBe(430);
      expect(updates).toBe(2);
      reserveChatPanel(second, { width: 240, fraction: 1, project: () => 240, key: "second" });
      expect(updates).toBe(3);
      expect(chatPanelAvailableWidth(900)).toBe(470);
    } finally {
      reserveChatPanel(first, null);
      reserveChatPanel(second, null);
      unsubscribe();
    }
  });
});
