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

it("keeps a portal ID separate from a permanent name that looks like it", async () => {
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const sessions = createSessionsHarness("main", ["agent:main:main"]);
  const { sidebar } = await mountSidebar(gateway.gateway, sessions.sessions, "panel");
  sidebar.connected = true;
  sidebar.sidebarEntries = ["portal:p8080", "portal:.p8080", "portal:p9090"];
  await sidebar.updateComplete;
  await vi.dynamicImportSettled();
  const label = (key: string) =>
    sidebar.querySelector(`.sidebar-rail [data-sidebar-entry="portal:${key}"] .nav-item__text`)
      ?.textContent;
  const scratch = { ...notesPortal, title: "Scratch", permanent: undefined };
  const named = {
    ...notesPortal,
    id: "p9090",
    port: 9090,
    permanent: { name: "p8080" },
  };
  gateway.publishEvent("portal.changed", { portals: [scratch, named] });
  await waitForSolid(() => {
    expect(label("p8080")).toBe("Scratch");
    expect(label(".p8080")).toBe("Notes app");
    expect(label("p9090")).toBe("Notes app");
  });
  gateway.publishEvent("portal.changed", { portals: [scratch] });
  await waitForSolid(() => {
    expect(label(".p8080")).toBe(".p8080");
    expect(label("p9090")).toBe("p9090");
    expect(label("p8080")).toBe("Scratch");
  });
});
