/* @vitest-environment jsdom */

import { afterEach, describe, expect, it } from "vitest";
import { sidebarConversationProjection } from "../pages/chat/sidebar-layout-geometry.ts";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
import { splitColumnWidths } from "../pages/chat/split-layout.ts";
import {
  chatPanelCollapseWidth,
  hasChatPanel,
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

function reservation(
  layout: SidebarLayout,
  pane: (centerWidth: number) => number = paneWidth,
  desktop = true,
) {
  return {
    paneWidth: pane,
    paneKey: "pane",
    conversationWidth: sidebarConversationProjection(layout, desktop ? "desktop" : undefined)!,
    key: layout,
  };
}

function splitPane(weights: number[]) {
  return (centerWidth: number) =>
    splitColumnWidths(centerWidth, weights, {
      minWidth: 320,
      dividers: (weights.length - 1) * 6,
    })[0]!;
}

describe("chat panel navigation fit", () => {
  afterEach(() => {
    for (const chat of chats.splice(0)) {
      reserveChatPanel(chat, null);
    }
  });

  const chats: Element[] = [];
  const reserve = (next: ReturnType<typeof reservation>) => {
    const chat = document.createElement("div");
    chats.push(chat);
    reserveChatPanel(chat, next);
  };

  it.each([
    ["one split column", chatLayout(430), halfPaneWidth, true, 1520, 1780, 318],
    ["a saved wide panel", chatLayout(900), paneWidth, true, 1120, 1378, 436],
    [
      "a clamped side conversation",
      swappedConversationLayout(430),
      paneWidth,
      true,
      500,
      758,
      null,
    ],
    [
      "a clipped swapped conversation",
      swappedConversationLayout(430),
      splitPane([1, 1]),
      true,
      668,
      1068,
      331,
    ],
    [
      "a fixed track below the fit budget",
      swappedConversationLayout(270),
      paneWidth,
      true,
      573,
      831,
      null,
    ],
    [
      "clamped neighbor columns",
      chatLayout(900),
      splitPane([0.7, 0.15, 0.15]),
      true,
      1652,
      2052,
      388,
    ],
    [
      "a fixed swapped track",
      swappedConversationLayout(390),
      halfPaneWidth,
      true,
      1600,
      1800,
      null,
    ],
    ["a stacked compact pane", chatLayout(430), halfPaneWidth, false, 1200, 1600, null],
    ["a side-by-side compact pane", chatLayout(430), paneWidth, false, 700, 958, 312],
  ] as const)(
    "reports the squeezed conversation width for %s",
    (_name, layout, pane, desktop, center, folded, expected) => {
      reserve(reservation(layout, pane, desktop));
      expect(chatPanelCollapseWidth(center, folded)).toBe(expected);
    },
  );

  it.each([
    ["mobile", chatLayout(430), "mobile"],
    ["closed", { ...chatLayout(430), open: false }, "desktop"],
    ["expanded", { ...chatLayout(430), expanded: true }, "desktop"],
    ["bottom-docked", { ...chatLayout(430), dock: "bottom" as const }, "desktop"],
    ["hidden conversation", { ...chatLayout(430), mainPanelId: "workspace" }, "desktop"],
  ] as const)("releases a %s layout", (_name, layout, presentation) => {
    expect(sidebarConversationProjection(layout, presentation)).toBeNull();
  });

  it("uses the narrowest conversation that folding can widen", () => {
    reserve(reservation(swappedConversationLayout(390), halfPaneWidth));
    expect(chatPanelCollapseWidth(1600, 1800)).toBeNull();
    reserve(reservation(chatLayout(393), halfPaneWidth));
    expect(chatPanelCollapseWidth(1600, 1800)).toBe(395);
  });

  it("keeps Sessions open when folding would narrow the narrowest conversation", () => {
    const pane = (open: number, folded: number) => ({
      paneWidth: (center: number) => center,
      paneKey: "pane",
      conversationWidth: (center: number) => (center === 926 ? open : folded),
      key: {},
    });
    reserve(pane(534, 312));
    reserve(pane(386, 494));
    expect(chatPanelCollapseWidth(926, 1182)).toBeNull();
  });

  it("keeps session shell dock presence separate from chat panels", () => {
    const terminal = {
      prefix: "terminal",
      minimum: 320,
      preferred: 400,
      limit: Infinity,
      update: () => {},
    };
    try {
      reserve(reservation(chatLayout(430)));
      expect(hasChatPanel()).toBe(true);
      expect(hasSessionShellDock()).toBe(false);
      reserveRightDock(terminal, true);
      expect(hasSessionShellDock()).toBe(true);
    } finally {
      reserveRightDock(terminal, false);
    }
  });

  it("notifies fit listeners only when an affected pane changes", () => {
    const chat = document.createElement("div");
    chats.push(chat);
    let updates = 0;
    const unsubscribe = onChatPanelResize(() => updates++);
    const next = reservation(chatLayout(430));
    reserveChatPanel(chat, next);
    reserveChatPanel(chat, { ...next });
    expect(updates).toBe(1);
    reserveChatPanel(chat, { ...next, paneKey: "split" });
    expect(updates).toBe(2);
    reserveChatPanel(chat, null);
    expect(updates).toBe(3);
    unsubscribe();
  });
});
