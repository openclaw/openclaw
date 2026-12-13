import { expect, it } from "vitest";
import baseStyles from "./base.css?inline";
import sidePanelStyles from "./chat/side-panel.css?inline";
import railHeaderStyles from "./rail-header.css?inline";
import sidebarRailStyles from "./sidebar-rail.css?inline";

// The sidebar, panel headers and resizable panel edges draw one shell hairline.
it.each(["dark", "light"])("draws one divider color across shell regions (%s)", (theme) => {
  const frame = document.createElement("iframe");
  frame.width = "1200";
  frame.height = "600";
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    doc.documentElement.dataset.theme = theme;
    doc.documentElement.dataset.themeMode = theme;
    const style = doc.createElement("style");
    style.textContent = [baseStyles, railHeaderStyles, sidePanelStyles, sidebarRailStyles].join(
      "\n",
    );
    doc.head.append(style);
    doc.body.innerHTML = `
      <div class="sidebar sidebar--rail"><div class="sidebar-shell">Sessions</div></div>
      <nav class="sidebar-rail">Rail</nav>
      <div class="sidebar-region--desktop">
        <header class="rail-header side-panel__header side-panel__header--occupied">Dashboard</header>
      </div>
      <header class="rail-header assistant-panel-header">Home</header>`;
    const read = (selector: string, property: string) =>
      frame
        .contentWindow!.getComputedStyle(doc.querySelector(selector)!)
        .getPropertyValue(property);
    const sidebarHairline = /^(?:color|rgba?)\([^)]*\)/.exec(
      read(".sidebar-shell", "box-shadow"),
    )?.[0];
    expect({
      dashboardHeader: read(".side-panel__header--occupied", "border-bottom-color"),
      homeHeader: read(".assistant-panel-header", "border-bottom-color"),
      railEdge: read(".sidebar-rail", "border-inline-end-color"),
    }).toEqual({
      dashboardHeader: sidebarHairline,
      homeHeader: sidebarHairline,
      railEdge: sidebarHairline,
    });
  } finally {
    frame.remove();
  }
});
