/* @vitest-environment jsdom */

import { describe, expect, it } from "vitest";
import { projectSidebarPanelWidth } from "../pages/chat/components/chat-sidebar-region-geometry.ts";
import { splitColumnWidths } from "../pages/chat/split-layout.ts";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
import {
  chatPanelCollapseWidth,
  chatPanelWidth,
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

const paneWidth = (centerWidth: number) => centerWidth;
const halfPaneWidth = (centerWidth: number) => centerWidth * 0.5;

describe("chat panel navigation fit", () => {
  it("projects the affected split column instead of the total chat page width", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(430);

    try {
      reserveChatPanel(chat, {
        width: 430,
        paneWidth: halfPaneWidth,
        project: (pane) => projectSidebarPanelWidth(layout, pane, true),
        key: layout,
      });
      expect(chatPanelWidth()).toBe(430);
      expect(chatPanelCollapseWidth(1520, 1780)).toBe(318);
    } finally {
      reserveChatPanel(chat, null);
    }
    expect(chatPanelCollapseWidth(1520, 1780)).toBeNull();
  });

  it("recalculates a saved wide dock at the width Sessions would leave", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(900);

    try {
      reserveChatPanel(chat, {
        width: 839,
        paneWidth,
        project: () => 839,
        key: "measured",
      });
      expect(chatPanelCollapseWidth(1120, 1378)).toBe(281);

      reserveChatPanel(chat, {
        width: 839,
        paneWidth,
        project: (pane) => projectSidebarPanelWidth(layout, pane, true),
        key: layout,
      });
      expect(chatPanelCollapseWidth(1120, 1378)).toBe(436);
    } finally {
      reserveChatPanel(chat, null);
    }
  });

  it("projects a clamped side conversation track from its layout", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(430);

    try {
      reserveChatPanel(chat, {
        width: 324,
        paneWidth,
        project: (pane) => projectSidebarPanelWidth(layout, pane, false),
        key: layout,
      });
      expect(chatPanelCollapseWidth(690, 948)).toBe(366);
    } finally {
      reserveChatPanel(chat, null);
    }
  });

  it("uses the rendered saved layout when the pane is below the fit budget", () => {
    const chat = document.createElement("div");
    const layout = swappedConversationLayout(270);

    try {
      expect(projectSidebarPanelWidth(layout, 573, false)).toBe(303);
      reserveChatPanel(chat, {
        width: 270,
        paneWidth,
        project: (pane) => projectSidebarPanelWidth(layout, pane, false),
        key: layout,
      });
      expect(chatPanelCollapseWidth(573, 831)).toBeNull();
    } finally {
      reserveChatPanel(chat, null);
    }
  });

  it("selects only squeezed conversations that gain width when folding", () => {
    const fixed = document.createElement("div");
    const growing = document.createElement("div");
    const fixedLayout = swappedConversationLayout(390);
    const growingLayout = chatLayout(393);

    try {
      reserveChatPanel(fixed, {
        width: 390,
        paneWidth: halfPaneWidth,
        project: (pane) => projectSidebarPanelWidth(fixedLayout, pane, false),
        key: fixedLayout,
      });
      expect(chatPanelCollapseWidth(1600, 1800)).toBeNull();

      reserveChatPanel(growing, {
        width: 395,
        paneWidth: halfPaneWidth,
        project: (pane) => projectSidebarPanelWidth(growingLayout, pane, true),
        key: growingLayout,
      });
      expect(chatPanelCollapseWidth(1600, 1800)).toBe(395);
    } finally {
      reserveChatPanel(fixed, null);
      reserveChatPanel(growing, null);
    }
  });

  it("projects split-column minimums from the center width instead of a post-fold share", () => {
    const chat = document.createElement("div");
    const layout = chatLayout(900);
    const splitPaneWidth = (centerWidth: number) =>
      splitColumnWidths(centerWidth, [0.7, 0.15, 0.15], {
        minWidth: 320,
        dividers: 2 * 6,
      })[0] ?? centerWidth;

    try {
      reserveChatPanel(chat, {
        width: 600,
        paneWidth: splitPaneWidth,
        project: (pane) => projectSidebarPanelWidth(layout, pane, true),
        key: layout,
      });
      expect(chatPanelCollapseWidth(1652, 2052)).toBe(388);
    } finally {
      reserveChatPanel(chat, null);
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
      expect(hasSessionShellDock()).toBe(false);
      reserveChatPanel(chat, {
        width: 430,
        paneWidth,
        project: (pane) => projectSidebarPanelWidth(chatLayout(430), pane, true),
        key: "chat",
      });
      expect(chatPanelWidth()).toBe(430);
      expect(hasSessionShellDock()).toBe(false);
      reserveRightDock(terminal, true);
      expect(hasSessionShellDock()).toBe(true);
    } finally {
      reserveChatPanel(chat, null);
      reserveRightDock(terminal, false);
    }
    expect(hasSessionShellDock()).toBe(false);
  });

  it("notifies fit listeners only when an affected pane changes", () => {
    const first = document.createElement("div");
    const second = document.createElement("div");
    let updates = 0;
    const unsubscribe = onChatPanelResize(() => updates++);
    const reservation = (width: number, key: string) => ({
      width,
      paneWidth,
      paneKey: "pane",
      project: () => 0,
      key,
    });
    try {
      reserveChatPanel(first, reservation(430, "first"));
      reserveChatPanel(second, reservation(200, "second"));
      expect(chatPanelWidth()).toBe(430);
      expect(updates).toBe(2);
      reserveChatPanel(second, reservation(200, "second"));
      expect(updates).toBe(2);
      reserveChatPanel(second, reservation(240, "second"));
      expect(updates).toBe(3);
      expect(chatPanelCollapseWidth(900, 1000)).toBe(900);
    } finally {
      reserveChatPanel(first, null);
      reserveChatPanel(second, null);
      unsubscribe();
    }
  });
});
