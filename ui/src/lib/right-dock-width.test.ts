/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import {
  fitSidebarLayout,
  SIDEBAR_DIVIDER_WIDTH_PX,
} from "../pages/chat/sidebar-layout-geometry.ts";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
import {
  chatPanelAvailableWidth,
  chatPanelCollapseWidth,
  chatPanelWidth,
  hasSessionRightDock,
  hasSessionShellDock,
  onChatPanelResize,
  reserveChatPanel,
  reserveRightDock,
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

function swappedConversationLayout(width: number): SidebarLayout {
  return {
    columns: [
      {
        id: "side-panel-column",
        side: "right",
        panels: [
          { id: "workspace", slot: "workspace" },
          { id: "conversation", slot: "conversation" },
        ],
        activePanelId: "conversation",
        width,
        height: 360,
      },
    ],
    mainPanelId: "workspace",
    open: true,
  };
}

function sideConversationProjection(layout: SidebarLayout) {
  return (paneWidth: number) => {
    const column = fitSidebarLayout(layout, paneWidth)?.columns[0];
    return column ? paneWidth - Math.min(paneWidth, column.width) : paneWidth;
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
    const sideProjection = sideConversationProjection(layout);

    try {
      reserveChatPanel(chat, { width: 324, fraction: 1, project: sideProjection, key: layout });
      expect(chatPanelAvailableWidth(690)).toBe(366);
      expect(chatPanelAvailableWidth(948)).toBe(430);
    } finally {
      reserveChatPanel(chat, null);
    }
  });

  it("selects only squeezed conversations that gain width when folding", () => {
    const fixed = document.createElement("div");
    const growing = document.createElement("div");
    const fixedLayout = swappedConversationLayout(390);
    const growingLayout = chatLayout(393);
    const fixedProject = sideConversationProjection(fixedLayout);
    const growingProject = mainConversationProjection(growingLayout);

    try {
      reserveChatPanel(fixed, {
        width: 390,
        fraction: 0.5,
        project: fixedProject,
        key: fixedLayout,
      });
      expect(chatPanelCollapseWidth(1600, 1800)).toBeNull();

      reserveChatPanel(growing, {
        width: 395,
        fraction: 0.5,
        project: growingProject,
        key: growingLayout,
      });
      expect(chatPanelAvailableWidth(1600)).toBe(390);
      expect(chatPanelCollapseWidth(1600, 1800)).toBe(395);
    } finally {
      reserveChatPanel(fixed, null);
      reserveChatPanel(growing, null);
    }
  });

  it("keeps session shell dock presence separate from chat panels", () => {
    const chat = document.createElement("div");
    const terminal = {
      prefix: "terminal",
      minimum: 320,
      preferred: 400,
      limit: Infinity,
      update: () => {},
    };

    try {
      reserveChatPanel(chat, { width: 430, fraction: 1, project: () => 430, key: "chat" });
      expect(hasSessionRightDock()).toBe(true);
      expect(hasSessionShellDock()).toBe(false);
      reserveRightDock(terminal, true);
      expect(hasSessionShellDock()).toBe(true);
    } finally {
      reserveChatPanel(chat, null);
      reserveRightDock(terminal, false);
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
