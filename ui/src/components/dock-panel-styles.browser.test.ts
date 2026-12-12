import { createRoot, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { createDockLayout } from "./dock-layout.ts";
import { assistantPanelLayout, browserPanelLayout } from "./dock-panel-layout.ts";
import { nativeDockPanelCss as dockStyles } from "./dock-panel-styles.ts";
import { shellDockReservationReader, shellDockReservations } from "./dock-reservation-preview.ts";
import browserStyles from "./browser/browser-panel.css?inline";
import desktopStyles from "./desktop/desktop-panel.css?inline";

afterEach(() => document.body.replaceChildren());

it("keeps Home and the browser side by side while dragging either divider", async () => {
  await page.viewport(1600, 900);
  const content = document.createElement("main");
  const shell = document.createElement("div");
  for (const [name, value] of Object.entries(shellDockReservations)) {
    shell.style.setProperty(name, value);
  }
  shell.innerHTML = "<style>main { margin-right: var(--shell-dock-reserve-right); }</style>";
  shell.append(content);
  document.body.append(shell);
  const dispose = createRoot((stop) => {
    shellDockReservationReader((side, total) => ({ [`margin-${side}`]: total }))(content);
    return stop;
  });
  const sidebar = { width: 400, minWidth: 360, maxWidth: 480, persist: vi.fn() };
  const common = { notify: () => {}, isAvailable: () => true };
  const home = createDockLayout({
    ...common,
    layout: assistantPanelLayout,
    reservationPrefix: "assistant",
    rightSidebar: () => sidebar,
  });
  const browser = createDockLayout({
    ...common,
    layout: browserPanelLayout,
    reservationPrefix: "browser",
  });
  try {
    home.setDock("bottom", false);
    home.setOpen(true, false);
    browser.setOpen(true, false);
    home.resize(new CustomEvent("resize", { detail: { splitRatio: 0 } }));
    flush();
    expect(getComputedStyle(content).marginRight).toBe("1040px");
    home.finishResize();
    flush();
    expect(getComputedStyle(content).marginRight).toBe("1040px");
    expect(sidebar.persist).toHaveBeenCalledOnce();
    browser.resize(new CustomEvent("resize", { detail: { splitRatio: 1 } }));
    flush();
    expect(getComputedStyle(content).marginRight).toBe("860px");
    browser.finishResize();
    flush();
    expect(getComputedStyle(content).marginRight).toBe("860px");
  } finally {
    browser.dispose();
    home.dispose();
    dispose();
  }
});

it("keeps embedded panels in flow when another panel injects shared dock styles", () => {
  for (const [tag, styles] of [
    ["openclaw-browser-panel", browserStyles],
    ["openclaw-desktop-panel", desktopStyles],
    ["openclaw-terminal-panel", ""],
  ] as const) {
    const host = document.createElement(tag);
    const style = document.createElement("style");
    style.textContent = `${dockStyles}\n${styles}`;
    host.append(style);
    if (tag !== "openclaw-terminal-panel") {
      const panel = document.createElement("section");
      panel.className = "bp bp--embedded";
      host.append(panel);
    }
    document.body.append(host);
  }

  expect(
    [...document.querySelectorAll(".bp--embedded")].map(
      (panel) => getComputedStyle(panel).position,
    ),
  ).toEqual(["relative", "relative"]);
});
