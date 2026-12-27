import { expect, it } from "vitest";
import layoutStyles from "./layout.css?inline";
import mobileStyles from "./layout.mobile.css?inline";

it("releases floating header space and the page title together when the viewport widens", () => {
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
    }
    frame.width = "1440";
    frame.height = "900";
    const beforeNavigationUpdate = geometry();
    shell.classList.remove("shell--mobile-nav", "shell--floating-header");
    expect(beforeNavigationUpdate).toEqual(geometry());
  } finally {
    frame.remove();
  }
});
