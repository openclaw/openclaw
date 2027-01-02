import type { Page } from "playwright";

declare global {
  interface Window {
    requestPaintedFrame: (callback: () => void) => void;
  }
}

export async function installPaintedFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;width:1px;height:1px;visibility:hidden";
    document.body.append(probe);
    let waiting: Array<() => void> = [];
    new ResizeObserver(() => {
      const callbacks = waiting;
      waiting = [];
      for (const callback of callbacks) {
        callback();
      }
    }).observe(probe);
    window.requestPaintedFrame = (callback) => {
      if (waiting.length === 0) {
        requestAnimationFrame(() => {
          probe.style.width = probe.style.width === "1px" ? "2px" : "1px";
        });
      }
      waiting.push(callback);
    };
  });
}
