import { readFileSync } from "node:fs";
import type { Page } from "playwright";
import tauri from "../../../apps/linux/src-tauri/tauri.conf.json" with { type: "json" };

const tauriRoot = new URL("../../../apps/linux/src-tauri/", import.meta.url);

export async function serveCompanion(page: Page) {
  await page.route("**/companion/**", (route) => {
    const { pathname } = new URL(route.request().url());
    const file = pathname.slice(pathname.indexOf("/companion/") + "/companion/".length);
    const bundledFile = tauri.build.frontendDist.find((asset) => asset.endsWith(`/${file}`));
    return route.fulfill({
      contentType: file.endsWith(".js")
        ? "text/javascript"
        : file.endsWith(".css")
          ? "text/css"
          : file.endsWith(".svg")
            ? "image/svg+xml"
            : file.endsWith(".woff2")
              ? "font/woff2"
              : file.endsWith(".txt")
                ? "text/plain"
                : "text/html",
      body: readFileSync(new URL(bundledFile ?? `../ui/${file}`, tauriRoot)),
    });
  });
}
