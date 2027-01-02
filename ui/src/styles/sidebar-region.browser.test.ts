import { expect, it } from "vitest";
import startupStyles from "./chat/startup-layout.css?inline";

it("shows an initially open desktop conversation pane without an entrance fade", () => {
  const frame = document.createElement("iframe");
  frame.width = "1720";
  frame.height = "1515";
  document.body.append(frame);
  try {
    const document = frame.contentDocument!;
    const style = document.createElement("style");
    style.textContent = startupStyles;
    document.head.append(style);
    document.body.innerHTML = `
      <div class="sidebar-region sidebar-region--desktop sidebar-region--right sidebar-region--open sidebar-region--side-visible" style="height: 1400px; --side-panel-width: 320px; --rail-header-height: 48px; --space-1: 4px">
        <div class="sidebar-region__header" data-region-header="side">Conversation</div>
        <main class="sidebar-region__primary" data-region="side"><p>Cached reply</p></main>
      </div>`;
    const panes = document.querySelectorAll<HTMLElement>("[data-region-header], [data-region]");
    expect(panes).toHaveLength(2);
    for (const pane of panes) {
      expect(frame.contentWindow!.getComputedStyle(pane).opacity).toBe("1");
      expect(pane.clientHeight).toBeGreaterThan(0);
    }
  } finally {
    frame.remove();
  }
});

it("resizes the side surface without changing the transcript's inherited sizes", () => {
  const frame = document.createElement("iframe");
  frame.width = "1720";
  frame.height = "900";
  document.body.append(frame);
  try {
    const document = frame.contentDocument!;
    const style = document.createElement("style");
    style.textContent = startupStyles;
    document.head.append(style);
    document.body.innerHTML = `
      <div class="sidebar-region sidebar-region--desktop sidebar-region--right sidebar-region--open" data-sidebar-resizing style="height: 800px; --side-panel-width: 320px; --rail-header-height: 48px; --space-1: 4px; --sidebar-divider-size: 12px">
        <main class="sidebar-region__primary" data-region="main"><p>Transcript</p></main>
        <section class="side-panel__panel" data-region="side"><p>Panel</p></section>
      </div>`;
    const region = document.querySelector<HTMLElement>(".sidebar-region")!;
    const side = document.querySelector<HTMLElement>('[data-region="side"]')!;
    const transcript = document.querySelector<HTMLElement>('[data-region="main"] p')!;
    const panelContent = side.querySelector("p")!;
    const computed = (element: Element, name: string) =>
      frame.contentWindow!.getComputedStyle(element).getPropertyValue(name);
    const sizes = [
      "--side-panel-width",
      "--desktop-panel-width",
      "--desktop-side-reserve",
      "--desktop-divider-reserve",
      "--desktop-header-reserve",
    ];
    const before = [transcript, panelContent].map((element) =>
      sizes.map((name) => computed(element, name)),
    );
    region.classList.remove("sidebar-region--open");
    expect(sizes.map((name) => computed(transcript, name))).toEqual(before[0]);
    region.classList.add("sidebar-region--open");
    expect(sizes.map((name) => computed(transcript, name))).toEqual(before[0]);
    region.style.setProperty("--side-panel-width", "400px");
    expect(side.getBoundingClientRect().width).toBe(400);
    expect(
      [transcript, panelContent].map((element) => sizes.map((name) => computed(element, name))),
    ).toEqual(before);
  } finally {
    frame.remove();
  }
});
