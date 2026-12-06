import { expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import "../test-helpers/app-sidebar-suite.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";

const notesPortal = {
  id: "p8080",
  title: "Notes app",
  port: 8080,
  listenPort: 41_000,
  publicUrl: "http://127.0.0.1:41000/",
  permanent: { name: "notes" },
  createdAtMs: 1,
};

it("shows a portal's config icon on its pin and falls back to the initial without one", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const sessions = createSessionsHarness("main", ["agent:main:main"]);
  const { sidebar } = await mountSidebar(gateway.gateway, sessions.sessions, "panel");
  sidebar.connected = true;
  sidebar.sidebarEntries = ["portal:notes"];
  await sidebar.updateComplete;
  const glyph = () =>
    sidebar.querySelector<HTMLElement>(
      '.sidebar-rail [data-sidebar-entry="portal:notes"] a .sidebar-portal-glyph',
    );
  // Portal links load lazily, off the boot path; their directory then follows portal events.
  await vi.dynamicImportSettled();
  await waitForSolid(() => expect(glyph()).not.toBeNull());
  const icon = "data:image/svg+xml;base64,PHN2Zy8+";
  gateway.publishEvent("portal.changed", {
    portals: [{ ...notesPortal, permanent: { name: "notes", icon } }],
  });
  await sidebar.updateComplete;
  await waitForSolid(() => {
    expect(glyph()?.tagName).toBe("IMG");
    expect(glyph()?.getAttribute("src")).toBe(icon);
  });
  gateway.publishEvent("portal.changed", { portals: [notesPortal] });
  await sidebar.updateComplete;
  await waitForSolid(() => {
    expect(glyph()?.tagName).toBe("SPAN");
    expect(glyph()?.textContent).toBe("N");
  });
});
