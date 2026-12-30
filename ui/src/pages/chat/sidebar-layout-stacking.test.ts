/* @vitest-environment jsdom */
import { describe, expect, it, onTestFinished } from "vitest";
import { sidebarConversationProjection, stackSidebarLayout } from "./sidebar-layout-geometry.ts";
import type { SidebarLayout } from "./sidebar-layout-types.ts";

function layout(
  main: "conversation" | "workspace",
  width: number,
  extra: Partial<SidebarLayout> = {},
): SidebarLayout {
  const side = main === "conversation" ? "workspace" : "conversation";
  return {
    columns: [
      {
        id: "side-panel-column",
        side: "right",
        panels: [
          { id: main, slot: main },
          { id: side, slot: side },
        ],
        activePanelId: side,
        width,
        height: 360,
      },
    ],
    mainPanelId: main,
    open: true,
    ...extra,
  };
}

describe("narrow pane stacking", () => {
  it.each([
    ["right panel below both minimums", layout("conversation", 430), 583, "bottom"],
    ["right panel with room for both", layout("conversation", 430), 584, undefined],
    ["left panel", layout("conversation", 430, { dock: "left" }), 531, "bottom"],
    ["saved bottom dock", layout("conversation", 430, { dock: "bottom" }), 531, "bottom"],
    ["expanded panel", layout("conversation", 430, { expanded: true }), 531, undefined],
    ["unmeasured pane", layout("conversation", 430), Number.POSITIVE_INFINITY, undefined],
    ["swapped chat that keeps 312 px", layout("workspace", 430), 324, undefined],
    ["swapped chat clipped below 312 px", layout("workspace", 430), 323, "bottom"],
    ["swapped chat fitted below 312 px", layout("workspace", 430), 600, "bottom"],
    ["swapped chat at its saved 270 px", layout("workspace", 270), 320, undefined],
    ["closed swapped dock", layout("workspace", 430, { open: false }), 600, undefined],
  ] as const)("presents a %s", (_name, saved, paneWidth, dock) => {
    expect(stackSidebarLayout(saved, paneWidth).dock).toBe(dock);
  });

  it("budgets the native titlebar height for both stacked headers", () => {
    const root = document.documentElement;
    onTestFinished(() => {
      root.classList.remove("openclaw-native-macos");
      root.style.removeProperty("--openclaw-native-titlebar-height");
    });
    const saved = layout("conversation", 430);
    expect(stackSidebarLayout(saved, 570, undefined, 520).dock).toBe("bottom");
    root.classList.add("openclaw-native-macos");
    root.style.setProperty("--openclaw-native-titlebar-height", "52px");
    expect(stackSidebarLayout(saved, 570, undefined, 535).dock).toBe(saved.dock);
    expect(stackSidebarLayout(saved, 570, undefined, 536).dock).toBe("bottom");
  });

  it("keeps columns when a cell is too short to hold both rows", () => {
    const saved = layout("conversation", 430);
    expect(stackSidebarLayout(saved, 570, undefined, 200).dock).toBe(saved.dock);
    expect(stackSidebarLayout(saved, 570, undefined, 600).dock).toBe("bottom");
  });

  it("caps the presented height so both bodies keep their minimum", () => {
    const saved = layout("conversation", 430);
    expect(stackSidebarLayout(saved, 560, undefined, 560).columns[0]!.height).toBe(260);
    expect(stackSidebarLayout(saved, 560, undefined, 900).columns[0]!.height).toBe(360);
    expect(saved.columns[0]!.height).toBe(360);
  });

  it("projects each candidate width from the saved dock of a stacked layout", () => {
    const stacked = stackSidebarLayout(layout("conversation", 430), 390);
    const conversation = sidebarConversationProjection(stacked, "desktop")!;
    expect(conversation(390)).toBe(390);
    expect(conversation(586)).toBe(312);
  });

  it.each([
    [360, 519, undefined],
    [360, 520, "bottom"],
    [220, 519, undefined],
    [220, 520, "bottom"],
  ])("stacks a %i px panel in a %i px cell only when both bodies fit", (saved, cell, dock) => {
    const panel = layout("conversation", 430);
    panel.columns[0]!.height = saved;
    expect(stackSidebarLayout(panel, 560, undefined, cell).dock).toBe(dock);
  });

  it("projects the width the conversation really gets while stacked", () => {
    const conversation = sidebarConversationProjection(layout("conversation", 430), "desktop")!;
    expect(conversation(411)).toBe(411);
    expect(conversation(611)).toBe(312);
  });

  it("keeps the conversation above the panel when the saved layout is swapped", () => {
    const saved = layout("workspace", 430);
    const stacked = stackSidebarLayout(saved, 600);
    expect(stacked.mainPanelId).toBe("conversation");
    expect(stacked.columns[0]!.activePanelId).toBe("workspace");
    expect(saved.mainPanelId).toBe("workspace");
    expect(sidebarConversationProjection(stacked, "desktop")!(900)).toBe(430);
  });

  it("remembers the saved dock without changing the saved width or layout", () => {
    const saved = layout("conversation", 430, { dock: "left" });
    const stacked = stackSidebarLayout(saved, 400);
    expect(stacked.stackedFrom).toBe("left");
    expect(stacked.columns[0]!.width).toBe(430);
    expect(saved.dock).toBe("left");
  });
});
