import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { appendTranscriptMessage } from "../../../src/config/sessions/session-accessor.js";
import { createManagedOutgoingMediaBlocks } from "../../../src/gateway/managed-image-attachments.js";
import { setAvatar } from "../../../src/state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { connectChatGateway } from "./chat-real-gateway.test-support.ts";
import { createDarkDesktopControlUiContextOptions } from "./control-ui-browser-options.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:image-retry-names";
const photoNames = ["river.webp", "garden.webp", "trail.png"] as const;
// Ordinary animated WebP: the Gateway can deliver the original, but has no still thumbnail.
const animatedWebp = Buffer.from(
  "UklGRuQAAABXRUJQVlA4WAoAAAACAAAAFwAAFwAAQU5JTQYAAAD/////AABBTk1GWAAAAAAAAAAAABcAABcAAFAAAAJWUDggQAAAAHADAJ0BKhgAGAA+bTSWR6QjIiEoCACADYllAMougH4AAEGUEAD+8JtD/8guWF1yNf/yA/5Af8gP/499jCgwAABBTk1GWAAAAAAAAAAAABcAABcAAHgAAABWUDggQAAAAFQDAJ0BKhgAGAA+bTKWR4KAgAAA2JZQC/ZoB+AH4AAETfZgAP7lhz/9rQHBqv8z//998KI7df5tQBnBY0gAAAA=",
  "base64",
);

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Failed image retry names through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    instance = await createOpenClawTestInstance({
      name: "chat-image-retry-names",
      config: { gateway: { controlUi: { enabled: true } } },
    });
    const close = () => instance.cleanup();
    try {
      const profile = ensureGatewayOwnerProfile("Image Proof", { env: instance.env });
      const png = await readFile("ui/public/apple-touch-icon.png");
      expect(setAvatar(profile.id, png, "image/png", { env: instance.env }).ok).toBe(true);
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, close);
    }
  },
});

suite.define(() => {
  it("names both failed images and retries only the selected attachment", async (test) => {
    const gateway = await connectChatGateway(instance, test.signal);
    const byId = new Map<string, string>();
    await runQaGatewayFixture(
      async () => {
        const session = await gateway.request("sessions.create", {
          key: sessionKey,
          agentId: "main",
          label: "Image retry proof",
          permissionMode: "full",
        });
        expect(session.ok).toBe(true);
        const messageId = "image-retry-proof-message";
        const mediaDir = instance.state.statePath("media", "retry-fixture");
        await mkdir(mediaDir, { recursive: true });
        const png = await readFile("ui/public/apple-touch-icon.png");
        const items = await Promise.all(
          photoNames.map(async (filename, index) => {
            const url = path.join(mediaDir, filename);
            await writeFile(url, index === 2 ? png : animatedWebp);
            return { url, filename, trustedLocal: true };
          }),
        );
        const blocks = await createManagedOutgoingMediaBlocks({
          sessionKey,
          messageId,
          stateDir: instance.stateDir,
          localRoots: [mediaDir],
          items,
        });
        for (const [index, block] of blocks.entries()) {
          if (block.type !== "image" || typeof block.url !== "string" || !photoNames[index]) {
            throw new Error("Expected a named managed image block");
          }
          const mediaId = new URL(block.url, suite.server.baseUrl).pathname.split("/").at(-2);
          if (!mediaId) {
            throw new Error("Managed image fixture is missing its request identity");
          }
          byId.set(mediaId, photoNames[index]);
        }
        expect(byId.size).toBe(3);
        const receipt = await appendTranscriptMessage(
          { agentId: "main", sessionKey, sessionId: String(session.sessionId), env: instance.env },
          {
            eventId: messageId,
            message: { role: "assistant", content: blocks, timestamp: Date.now() },
          },
        );
        expect(receipt.messageId).toBe(messageId);
      },
      () => gateway.stopAndWait(),
    );

    await suite.withPage(createDarkDesktopControlUiContextOptions(), async ({ page }) => {
      const reads: { name: string; variant: string; status: number }[] = [];
      page.on("response", (response) => {
        const url = new URL(response.url());
        const match = /\/api\/chat\/media\/outgoing\/[^/]+\/([^/]+)\/(thumbnail|full)$/u.exec(
          url.pathname,
        );
        const name = match?.[1] && byId.get(match[1]);
        if (name && match?.[2]) {
          reads.push({ name, variant: match[2], status: response.status() });
        }
      });
      await pairControlUiPage(page, async (args) => {
        const result = await instance.cli(args);
        if (result.code !== 0) {
          throw new Error("Could not pair Chromium with the isolated Gateway");
        }
        return result.stdout;
      });
      await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
      await waitForControlUiGatewayReady(page);

      const failedCards = page.locator(".chat-image-frame--compact");
      const river = failedCards.filter({ has: page.getByText("river.webp", { exact: true }) });
      const garden = failedCards.filter({ has: page.getByText("garden.webp", { exact: true }) });
      const retry = (card: typeof river) =>
        card.locator("button.chat-assistant-attachment-card__retry");
      await retry(river).waitFor();
      await retry(garden).waitFor();
      const successful = page.locator('img.chat-message-image[alt="trail.png"]');
      const decoded = () =>
        successful.evaluate(
          (image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
        );
      await expect.poll(decoded).toBe(true);
      const failed = (name: string) => ({ name, variant: "thumbnail", status: 404 });
      const succeeded = { name: "trail.png", variant: "thumbnail", status: 200 };
      // Let the product's single automatic retry finish before measuring the click.
      const initial = [
        failed("garden.webp"),
        failed("garden.webp"),
        failed("river.webp"),
        failed("river.webp"),
        succeeded,
      ];
      await expect
        .poll(() => reads.toSorted((left, right) => left.name.localeCompare(right.name)), {
          timeout: 15_000,
        })
        .toEqual(initial);
      await retry(river).waitFor();
      await retry(garden).waitFor();
      const names = await Promise.all([retry(river).ariaSnapshot(), retry(garden).ariaSnapshot()]);
      const beforeClick = reads.length;
      await retry(river).click();
      await expect.poll(() => reads.slice(beforeClick)).toEqual([failed("river.webp")]);
      await retry(river).waitFor();
      expect(await retry(garden).isVisible()).toBe(true);
      expect(await decoded()).toBe(true);

      await river.getByRole("button", { name: "Image actions", exact: true }).click();
      const downloadReady = page.waitForEvent("download");
      await river.getByRole("menuitem", { name: "Download image", exact: true }).click();
      const download = await downloadReady;
      expect(download.suggestedFilename()).toBe("river.webp");
      expect(await readControlUiE2eDownload(download)).toEqual(animatedWebp);
      const retryAndDownload = reads.slice(beforeClick);
      expect(retryAndDownload).toEqual([
        failed("river.webp"),
        { name: "river.webp", variant: "full", status: 200 },
      ]);
      // The isolated runner retains console evidence rather than exporting browser artifacts.
      console.info(
        "[image-retry-proof]",
        JSON.stringify({
          chromium: suite.browser.version(),
          names,
          initialReads: reads.slice(0, beforeClick),
          retryAndDownload,
          downloadName: download.suggestedFilename(),
          downloadBytes: animatedWebp.length,
          successfulImageStillDecoded: true,
        }),
      );
      expect(
        await river.getByRole("button", { name: "Retry river.webp", exact: true }).count(),
      ).toBe(1);
      expect(
        await garden.getByRole("button", { name: "Retry garden.webp", exact: true }).count(),
      ).toBe(1);
    });
  });
});
