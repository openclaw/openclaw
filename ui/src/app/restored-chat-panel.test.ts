/* @vitest-environment jsdom */
import { afterEach, describe, expect, it } from "vitest";
import type { SidebarLayout } from "../pages/chat/sidebar-layout-types.ts";
import { restoredPanelReservation } from "./restored-chat-panel.ts";
import { loadSettings, patchSettings } from "./settings.ts";

const SELECTED = "agent:main:selected";
const LINKED = "agent:main:thread:12345678-aaaa-4000-8000-000000000001";

const layout = (side: "workspace" | "dashboard" | "discussion"): SidebarLayout => ({
  columns: [
    {
      id: "side-panel-column",
      side: "right",
      panels: [
        { id: "conversation", slot: "conversation" },
        { id: side, slot: side },
      ],
      activePanelId: side,
      width: 430,
      height: 360,
    },
  ],
  mainPanelId: "conversation",
  open: true,
});

function open(
  pathname: string,
  sessionKey: string,
  side: "workspace" | "dashboard" | "discussion" = "workspace",
) {
  history.replaceState(null, "", pathname);
  patchSettings({
    sessionKey: SELECTED,
    lastActiveSessionKey: SELECTED,
    sidebarSessionLayouts: { [sessionKey]: layout(side) },
  });
  expect(loadSettings().sessionKey).toBe(SELECTED);
}

afterEach(() => {
  localStorage.clear();
  history.replaceState(null, "", "/");
});

describe("restored chat panel reservation", () => {
  it.each(["/chat/main/12345678", "/chat/main/release-notes"])(
    "waits for %s to resolve before reading a saved panel",
    (pathname) => {
      open(pathname, SELECTED);
      expect(restoredPanelReservation("")).toBeUndefined();
    },
  );

  it("reads the panel saved by the linked chat once the link resolves", () => {
    open("/chat/main/12345678", LINKED);
    expect(restoredPanelReservation("", LINKED)?.conversationWidth(900)).toBe(458);
    open("/chat/main/12345678", SELECTED);
    expect(restoredPanelReservation("", LINKED)).toBeNull();
  });

  it("reads an exact session path without waiting when its panel is saved", () => {
    open("/chat/main/selected", SELECTED);
    expect(restoredPanelReservation("")?.conversationWidth(900)).toBe(458);
  });

  it.each([
    ["dashboard", undefined, 458],
    ["dashboard", false, 458],
    ["dashboard", true, undefined],
    ["discussion", undefined, 458],
  ] as const)(
    "reserves a saved %s as it was last shown (unavailable: %s)",
    (side, dashboardPanelUnavailable, width) => {
      open("/chat", SELECTED, side);
      patchSettings({ dashboardPanelUnavailable });
      expect(restoredPanelReservation("")?.conversationWidth(900)).toBe(width);
    },
  );
});
