import { writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { expect, inject, it } from "vitest";
import { renderPublicSessionDocument } from "../../../src/gateway/control-ui-public-session-render.js";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";

const { available, executablePath, wsEndpoint } = inject("controlUiE2eChromium");

it.skipIf(!available).each(["network", "server"])(
  "keeps %s access-check failures recoverable without offering login",
  async (failure) => {
    const browser = wsEndpoint
      ? await chromium.connect(wsEndpoint)
      : await chromium.launch({ executablePath });
    try {
      const page = await browser.newPage({ viewport: { width: 1200, height: 844 } });
      const conversation = "http://reader.test/control/chat/main/private";
      const entry =
        "http://reader.test/control/__openclaw__/session-entry?path=%2Fcontrol%2Fchat%2Fmain%2Fprivate";
      let recovered = false;
      let entries = 0;
      const html = renderPublicSessionDocument({
        title: "Conversation unavailable",
        messages: [],
        truncated: false,
        unavailable: true,
        latestUrl: "/control/chat/main/private",
        cardUrl: "/control/card.png",
        assetBasePath: "/control",
        entryUrl: entry,
      });
      await page.route("http://reader.test/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.searchParams.get("probe") === "1") {
          if (recovered) {
            await route.fulfill({ status: 204 });
          } else if (failure === "network") {
            await route.abort("failed");
          } else {
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ error: { type: "service_unavailable", retryable: true } }),
            });
          }
        } else if (url.pathname.endsWith("/session-entry")) {
          entries++;
          await route.fulfill({
            contentType: "text/html",
            body: "<html><body><h1>Authenticated session entry</h1></body></html>",
          });
        } else if (url.pathname === "/control/chat/main/private") {
          await route.fulfill({ contentType: "text/html", body: html });
        } else {
          await route.fulfill({ status: 404, body: "" });
        }
      });
      await page.goto(conversation);
      await page.getByRole("heading", { name: "Could not check access" }).waitFor();
      const artifacts = createControlUiE2eArtifactDir("public-reader-access-" + failure);
      const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [], {
        animations: "disabled",
      });
      await writeFile(path.join(artifacts, "check-unavailable.png"), frame.png);
      expect(await page.getByRole("link", { name: /Log in/ }).count()).toBe(0);
      const reload = page.getByRole("button", { name: "Reload" });
      expect(await reload.isVisible()).toBe(true);
      expect(page.url()).toBe(conversation);
      expect(entries).toBe(0);
      recovered = true;
      await reload.click();
      await page.getByRole("heading", { name: "Authenticated session entry" }).waitFor();
      expect(page.url()).toBe(entry);
      expect(entries).toBe(1);
    } finally {
      await browser.close();
    }
  },
);
