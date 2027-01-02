import { expect, it } from "vitest";
import "../components/app-topbar-solid.tsx";
import type { SolidBridgeElement } from "../lib/solid-bridge.ts";
import layoutStyles from "./layout.css?inline";
import mobileStyles from "./layout.mobile.css?inline";

it("releases floating header space and the page title together when the viewport widens", async () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    const style = doc.createElement("style");
    style.textContent = layoutStyles + "\n" + mobileStyles;
    doc.head.append(style);
    doc.body.innerHTML = `<div class="shell shell--mobile-nav shell--floating-header">
      <main class="content"><openclaw-plugin-page>
        <h1 class="plugin-page-title">Pool</h1>
      </openclaw-plugin-page></main>
    </div>`;
    const shell = doc.querySelector(".shell")!;
    const topbar = Object.assign(document.createElement("openclaw-app-topbar"), {
      floating: true,
      pageTitle: "Pool",
    });
    shell.prepend(topbar);
    await shell.querySelector<SolidBridgeElement<object>>("openclaw-app-topbar")!.updateComplete;
    const barTitle = topbar.querySelector<HTMLElement>(".topbar-page-title")!;
    expect(barTitle.textContent).toBe("Pool");
    const content = doc.querySelector("main")!;
    const title = doc.querySelector("h1")!;
    const geometry = () => ({
      padding: getComputedStyle(content).paddingTop,
      scrollPadding: getComputedStyle(content).scrollPaddingTop,
      title: getComputedStyle(title).clipPath,
    });
    for (const [width, height] of [
      [640, 844],
      [932, 500],
    ] as const) {
      frame.width = String(width);
      frame.height = String(height);
      expect(geometry()).toEqual({ padding: "64px", scrollPadding: "64px", title: "inset(50%)" });
      expect(barTitle.checkVisibility()).toBe(true);
    }
    frame.width = "400";
    frame.height = "860";
    Object.assign(topbar, { pageTitle: "Loading Models…", pageActionsLabel: "Agents actions" });
    await shell.querySelector<SolidBridgeElement<object>>("openclaw-app-topbar")!.updateComplete;
    const loadingTitle = topbar.querySelector<HTMLElement>(".topbar-page-title")!;
    const owner = loadingTitle.querySelector("small")!;
    const slot = topbar.querySelector(".topnav-shell__page-actions")!;
    expect(owner.checkVisibility()).toBe(false);
    slot.append(doc.createElement("button"));
    expect(owner.checkVisibility()).toBe(true);
    expect(owner.textContent).toBe("Agents actions");
    expect(owner.getAttribute("aria-hidden")).toBe("true");
    expect(slot.getAttribute("aria-label")).toBe("Agents actions");
    expect(loadingTitle.textContent).toBe("Loading Models…Agents actions");
    expect(getComputedStyle(owner).display).toBe("block");
    frame.width = "1440";
    frame.height = "900";
    const beforeNavigationUpdate = geometry();
    expect(loadingTitle.checkVisibility()).toBe(false);
    expect(title.getBoundingClientRect().height).toBeGreaterThan(1);
    shell.classList.remove("shell--mobile-nav", "shell--floating-header");
    expect(beforeNavigationUpdate).toEqual(geometry());
    frame.width = "768";
    shell.classList.add("shell--mobile-nav");
    topbar.floating = false;
    await shell.querySelector<SolidBridgeElement<object>>("openclaw-app-topbar")!.updateComplete;
    expect(topbar.querySelector<HTMLElement>(".topbar")!.checkVisibility()).toBe(true);
  } finally {
    frame.remove();
  }
});
