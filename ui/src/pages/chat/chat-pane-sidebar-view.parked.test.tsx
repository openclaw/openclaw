/* @vitest-environment jsdom */

import { afterEach, expect, it, vi } from "vitest";
import { PRESENTATION_CHANGED_EVENT } from "../../lib/presentation.ts";
import { hasChatPanel } from "../../lib/right-dock-width.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { createNoopSidebarRegionCallbacks } from "../../test-helpers/sidebar-region-callbacks.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { sidebarPanelDefinitions } from "./chat-pane-embedded-panels.ts";
import { SidebarRegionView } from "./chat-pane-sidebar-view.tsx";
import { ensureSidebarConversation, openSlot, setSidebarOpen } from "./sidebar-layout.ts";

afterEach(() => {
  cleanupSolid();
  vi.restoreAllMocks();
});

it("releases the pending panel width when its pane is parked without new props", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  const owner = new EventTarget();
  let presented = true;
  const visualPresentation = { owner, isPresented: () => presented };
  const layout = setSidebarOpen(
    ensureSidebarConversation(openSlot({ columns: [] }, "workspace")),
    true,
  );
  const mounted = mountSolid(() => (
    <SidebarRegionView
      presentationId="parked-pane"
      panelIdPrefix="chat-panel-parked-pane"
      presentation="desktop"
      visualPresentation={visualPresentation}
      availableWidth={900}
      narrow={false}
      layout={layout}
      panelDefinitions={sidebarPanelDefinitions()}
      callbacks={createNoopSidebarRegionCallbacks()}
    />
  ));
  const park = (next: boolean) => {
    presented = next;
    owner.dispatchEvent(new Event(PRESENTATION_CHANGED_EVENT));
    flush();
  };
  flush();
  expect(hasChatPanel()).toBe(true);
  park(false);
  expect(hasChatPanel()).toBe(false);
  park(true);
  expect(hasChatPanel()).toBe(true);
  mounted.unmount();
  expect(hasChatPanel()).toBe(false);
});
