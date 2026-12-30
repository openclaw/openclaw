import { writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { createControlUiE2eArtifactDir } from "../test-helpers/control-ui-e2e-artifacts.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import {
  controlUiSessionUrl,
  installMockGateway,
  startControlUiE2eServer,
} from "../test-helpers/control-ui-e2e.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const suite = createControlUiE2eSuite({
  name: "Saved recording captions",
  startServerBeforeBrowser: true,
  startServer: () => startControlUiE2eServer(undefined, { source: true }),
});

suite.define(() => {
  it("keeps saved words readable after their recording becomes unavailable", async () => {
    await suite.withPage(
      { viewport: { width: 1100, height: 950 }, colorScheme: "dark", locale: "en-US" },
      async ({ page }) => {
        const captions = [
          "Bring the map for tomorrow’s hike.",
          "Leave <map> & compass by the door.",
          "Line one\nLine two",
          "集合は駅前です。 👩🏽‍💻",
          "اتجه شرقًا — café e\u0301",
        ];
        const clip =
          "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";
        const messages = ["Available control transcript.", ...captions].map(
          (audioCaption, index) => ({
            role: "user",
            content: index ? `Recording ${index}` : "Available recording",
            timestamp: 1_780_000_000_000 + index * 1000,
            __openclaw: {
              id: `recording-${index}`,
              seq: index + 1,
              media: [
                {
                  url: index ? `media://inbound/recording-${index}.wav` : clip,
                  fileName: `Trail plan ${index}.wav`,
                  contentType: "audio/wav",
                  nativeAudio: true,
                  audioCaption,
                },
              ],
            },
          }),
        );
        await page.route("**/__openclaw__/assistant-media?**", (route) =>
          route.fulfill({
            contentType: "application/json",
            body: JSON.stringify({
              available: false,
              reason: "Recording unavailable",
              retryable: false,
            }),
          }),
        );
        await installMockGateway(page, { historyMessages: messages });
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, "agent:main:main"));
        await page.getByText("Available control transcript.", { exact: true }).waitFor();
        await expect
          .poll(() => page.getByText("Recording unavailable", { exact: true }).count())
          .toBe(5);
        const artifacts = createControlUiE2eArtifactDir("saved-recording-caption");
        const surface = page.locator(".chat-thread");
        const frame = await takeControlUiScreenshotFrame(
          page,
          surface,
          [page.getByText("Recording 5", { exact: true })],
          { animations: "disabled", scrollTo: page.getByText("Recording 5", { exact: true }) },
        );
        await writeFile(`${artifacts}/page.png`, frame.png);
        const shown = await page.locator(".chat-voice-clip__caption").allTextContents();
        await writeFile(`${artifacts}/result.json`, JSON.stringify({ captions, shown }, null, 2));
        expect(shown).toEqual(["Available control transcript.", ...captions]);
      },
    );
  });
});
