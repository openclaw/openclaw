// Real Gateway uploads, managed reply media, transcript storage, and history; only inference is scripted.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { Page, Route } from "playwright";
import { expect, it } from "vitest";
import { appendTranscriptMessage } from "../../../src/config/sessions/session-accessor.js";
import { encodePngRgba } from "../../../src/media/png-encode.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { openChatPanels } from "../test-helpers/chat-layout-menu.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import {
  outboxComposerFor,
  outboxPaneFor,
  sendOutboxMessage,
} from "./chat-outbox-payloads.test-support.ts";
import {
  connectChatGateway,
  createChatGatewayInstance,
  runGatewayCli,
} from "./chat-real-gateway.test-support.ts";
import { openChatSidePanelType } from "./chat-side-panel.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:session-file-names-proof";
const prompt = "Synthetic upload naming proof";
const DIAGRAM = [40, 160, 90] as const;
const SCREENSHOT = [90, 90, 90] as const;
function expectBlue(pixel: number[]) {
  const [red = 0, green = 0, blue = 0] = pixel;
  expect(blue).toBeGreaterThan(150);
  expect(Math.max(red, green)).toBeLessThan(90);
}
function expectPixel(pixel: number[], color: readonly number[]) {
  expect(pixel).toHaveLength(3);
  pixel.forEach((channel, index) => expect(Math.abs(channel - color[index]!)).toBeLessThan(24));
}

const png = (red: number, green: number, blue: number) =>
  encodePngRgba(Buffer.from([red, green, blue, 255]), 1, 1);

let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
let provider: Awaited<ReturnType<typeof startProvider>>;
let replyText = "Done.";

async function startProvider() {
  const requests: string[] = [];
  const reservation = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          request.resume();
          response.writeHead(404).end();
          return;
        }
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.once("end", () => {
          requests.push(body);
          writeOpenAiResponsesText(response, {
            text: replyText,
            messageId: `file-names-message-${requests.length}`,
            responseId: `file-names-response-${requests.length}`,
          });
        });
      }),
  });
  return {
    port: reservation.claim.port,
    requests,
    close: () => {
      reservation.listener.closeAllConnections();
      return runQaGatewayFixture(reservation.releaseListener, reservation.claim.release);
    },
  };
}

const suite = createControlUiE2eSuite({
  name: "Session file names through a real Gateway",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      client = await connectChatGateway(instance, signal);
    },
    async close() {
      await client?.stopAndWait();
    },
  },
  async startServer() {
    provider = await startProvider();
    const cleanup = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        () => provider.close(),
      );
    try {
      instance = await createChatGatewayInstance({
        name: "session-file-names-proof",
        provider: "file-names-fixture",
        identity: "File names proof",
        model: "vision",
        apiKey: "synthetic-fixture-key",
        baseUrl: `http://127.0.0.1:${provider.port}/v1`,
        models: [{ id: "vision", name: "File names", input: ["text", "image"] }],
        agents: { ownership: "explicit" },
      });
      await instance.startGateway();
      return { baseUrl: `http://127.0.0.1:${instance.port}/`, close: cleanup };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, cleanup);
    }
  },
});

async function pasteImage(page: Page, name: string, bytes: Buffer) {
  await outboxComposerFor(page).evaluate(
    (element, [fileName, base64]) => {
      const data = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const clipboard = new DataTransfer();
      clipboard.items.add(new File([data], fileName, { type: "image/png" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: clipboard }),
      );
    },
    [name, bytes.toString("base64")] as const,
  );
}

suite.define(() => {
  it("names every session file after its source and opens the same item after reload", async () => {
    const created = await client.request("sessions.create", {
      key: sessionKey,
      agentId: "main",
      label: "Session file names proof",
    });
    const output = instance.state.path("outputs", "release-diagram.png");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, png(40, 160, 90));
    replyText = `Here is the diagram.\n\nMEDIA:${output}`;
    await suite.withPage(
      { ...createControlUiE2eContextOptions(), viewport: { width: 1280, height: 900 } },
      async ({ page }) => {
        await pairControlUiPage(page, (args) => runGatewayCli(instance, args));
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await waitForControlUiGatewayReady(page);
        // Two clipboard pastes (browsers name both image.png) and one named file.
        await outboxComposerFor(page).fill(prompt);
        await pasteImage(page, "image.png", png(200, 40, 40));
        await pasteImage(page, "image.png", png(40, 40, 200));
        await outboxPaneFor(page)
          .locator(".agent-chat__file-input")
          .setInputFiles({
            name: "Q3 revenue chart.png",
            mimeType: "image/png",
            buffer: png(220, 180, 30),
          });
        await expect
          .poll(() => outboxPaneFor(page).locator(".chat-attachment-thumb").count())
          .toBe(3);
        await sendOutboxMessage(page);
        // The transcript live region briefly repeats the reply text; wait on the reply bubble.
        const reply = outboxPaneFor(page)
          .locator(".chat-group.assistant .chat-bubble")
          .filter({ hasText: "Here is the diagram." });
        await expect.poll(() => reply.count(), { timeout: 30_000 }).toBeGreaterThan(0);
        await page
          .getByRole("button", { name: "Stop", exact: true })
          .waitFor({ state: "detached" });
        await expect.poll(() => reply.count()).toBe(1);
        await expect
          .poll(
            async () =>
              JSON.stringify(await client.request("chat.history", { sessionKey })).split(
                "Here is the diagram.",
              ).length - 1,
          )
          .toBe(1);

        // A tool result screenshot and remote/cross-origin media, stored as real transcript rows.
        const append = (message: Record<string, unknown>) =>
          appendTranscriptMessage(
            {
              agentId: "main",
              sessionKey,
              sessionId: String(created.sessionId),
              env: instance.env,
            },
            { message },
          );
        await append({
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "call-shot",
              name: "browser",
              arguments: { action: "screenshot" },
            },
          ],
          timestamp: Date.now(),
        });
        await append({
          role: "toolResult",
          toolCallId: "call-shot",
          toolName: "browser",
          content: [
            { type: "text", text: "Captured the page." },
            { type: "image", data: png(90, 90, 90).toString("base64"), mimeType: "image/png" },
          ],
          timestamp: Date.now(),
        });
        await append({
          role: "assistant",
          content: [
            { type: "text", text: "Remote previews:" },
            { type: "image", url: "https://example.invalid/charts/latency-p95.png?token=secret" },
            { type: "image", url: "https://example.invalid/diagrams/architecture.svg" },
          ],
          timestamp: Date.now(),
        });
        const sessionList = page.getByRole("list", { name: "Session files" });
        const rows = sessionList.locator("[role=listitem] > button:first-child");
        const labels = () => rows.evaluateAll((items) => items.map((item) => item.ariaLabel));
        const panel = page.locator('[data-panel-slot="workspace"]:not([hidden])');
        const capture = async (stage: string) => {
          await page.mouse.move(0, 0);
          const frame = await takeControlUiScreenshotFrame(page, page.locator("body"), [panel], {
            animations: "disabled",
            elements: [panel],
          });
          await writeFile(path.join(suite.artifactDir, `${stage}.png`), frame.png);
          await writeFile(
            path.join(suite.artifactDir, `${stage}-panel.png`),
            frame.elements[0]!.png,
          );
        };
        const openFiles = async () => {
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await openChatSidePanelType(page, "Files");
          await expect.poll(() => rows.count(), { timeout: 15_000 }).toBe(8);
        };
        await openFiles();
        await capture("list");
        const expected = [
          "image.png (1 of 2)",
          "image.png (2 of 2)",
          "Q3 revenue chart.png",
          "release-diagram.png",
          "Image (1 of 2)",
          "latency-p95.png",
          "Image (2 of 2)",
          "architecture.svg",
        ];
        expect(await labels()).toEqual(expected);
        expect(JSON.stringify(await labels())).not.toContain("token=");
        // Repeated names keep their text; only the muted position tells them apart.
        const duplicate = rows.nth(1);
        expect(await duplicate.locator(".workspace-desktop__stem").textContent()).toBe("image");
        expect(await duplicate.locator(".workspace-desktop__location").textContent()).toBe(
          "2 of 2",
        );
        await page
          .getByRole("button", { name: "Show image.png (2 of 2) in chat", exact: true })
          .waitFor();

        await panel.getByRole("button", { name: "Search files", exact: true }).click();
        const search = panel.getByRole("searchbox", { name: "Search files", exact: true });
        const named = (name: string) => panel.getByRole("button", { name, exact: true });
        await search.fill("image.png");
        await named("image.png (2 of 2)").waitFor();
        await expect.poll(() => named("Q3 revenue chart.png").count()).toBe(0);
        await capture("search");
        await search.fill("chart");
        await named("Q3 revenue chart.png").waitFor();
        await expect.poll(() => named("image.png (1 of 2)").count()).toBe(0);
        await search.fill("");
        await panel.getByRole("button", { name: "Close file search", exact: true }).click();
        await expect.poll(labels).toEqual(expected);

        const display = page.getByRole("button", { name: "Session files view and order" });
        await display.click();
        await page.getByRole("menuitemradio", { name: "Name" }).click();
        await expect
          .poll(labels)
          .toEqual([
            "architecture.svg",
            "Image (1 of 2)",
            "Image (2 of 2)",
            "image.png (1 of 2)",
            "image.png (2 of 2)",
            "latency-p95.png",
            "Q3 revenue chart.png",
            "release-diagram.png",
          ]);
        await display.click();
        await page.getByRole("menuitemradio", { name: "Default" }).click();
        await expect.poll(labels).toEqual(expected);

        // The second paste opens and downloads its own (blue) pixels under its real name.
        const lightbox = page.locator("openclaw-image-lightbox");
        const lightboxPixel = () =>
          lightbox
            .locator("img")
            .first()
            .evaluate(async (image: HTMLImageElement) => {
              await image.decode();
              const canvas = document.createElement("canvas");
              canvas.width = 1;
              canvas.height = 1;
              const context = canvas.getContext("2d");
              context?.drawImage(image, 0, 0, 1, 1);
              return [...(context?.getImageData(0, 0, 1, 1).data.slice(0, 3) ?? [])];
            });
        const openSecondPaste = async () => {
          await rows.nth(1).click();
          await lightbox.getByRole("dialog", { name: "Image preview: image.png" }).waitFor();
          expectBlue(await lightboxPixel());
        };
        await openSecondPaste();
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          lightbox.getByRole("button", { name: "Download image", exact: true }).click(),
        ]);
        expect(download.suggestedFilename()).toBe("image.png");
        const downloaded = path.join(suite.artifactDir, "second-paste-download.png");
        await download.saveAs(downloaded);
        const bytes = await readFile(downloaded);
        expectBlue(
          await page.evaluate(
            async (source) => {
              const image = new Image();
              image.src = source;
              await image.decode();
              const canvas = document.createElement("canvas");
              canvas.width = 1;
              canvas.height = 1;
              const context = canvas.getContext("2d");
              context?.drawImage(image, 0, 0, 1, 1);
              return [...(context?.getImageData(0, 0, 1, 1).data.slice(0, 3) ?? [])];
            },
            `data:image/png;base64,${bytes.toString("base64")}`,
          ),
        );
        await page.keyboard.press("Escape");

        await openFiles();
        expect(await labels()).toEqual(expected);
        await openSecondPaste();
        await page.keyboard.press("Escape");
        await capture("list-reloaded");
        await display.click();
        await page.getByRole("menuitemradio", { name: "Grid" }).click();
        await capture("grid");
        await display.click();
        await page.getByRole("menuitemradio", { name: "List" }).click();

        // Phone, fresh load: rows below the fold wait for their preview without offering
        // Retry. Holding managed previews makes a tap land before the diagram's pixels arrive.
        let releasePreviews: () => void = () => {};
        const previewsHeld = new Promise<void>((resolve) => {
          releasePreviews = resolve;
        });
        let heldPreviews = 0;
        const holdPreview = async (route: Route) => {
          heldPreviews += 1;
          await previewsHeld;
          await route.continue();
        };
        await page.route("**/api/chat/media/outgoing/**", holdPreview);
        await page.setViewportSize({ width: 390, height: 844 });
        const mobileRows = page
          .getByRole("list", { name: "Attachments" })
          .locator(":scope > [role=listitem]");
        const mobileRow = (name: string) =>
          mobileRows.filter({ has: page.getByRole("button", { name, exact: true }) });
        // Only a failed row may offer Retry; loading rows and loadable images never do.
        const misplacedRetries = () =>
          mobileRows.evaluateAll((items) =>
            items
              .filter((item) => {
                const row = item.querySelector(":scope > button");
                const label = row?.getAttribute("aria-label") ?? "";
                return (
                  [...item.querySelectorAll("button")].some((button) =>
                    button.getAttribute("aria-label")?.startsWith("Retry "),
                  ) &&
                  (row?.getAttribute("aria-busy") === "true" ||
                    ["release-diagram.png", "Image (1 of 2)"].includes(label))
                );
              })
              .map((item) => item.querySelector(":scope > button")?.getAttribute("aria-label")),
          );
        const openMobileFiles = async () => {
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await openChatPanels(page, "mobile");
          await expect.poll(() => mobileRows.count(), { timeout: 15_000 }).toBe(8);
        };
        const openMobileRow = async (name: string, color: readonly number[]) => {
          const row = mobileRow(name);
          await row.scrollIntoViewIfNeeded();
          await row.getByRole("button", { name, exact: true }).click();
          await lightbox.getByRole("dialog", { name: /^Image preview: /u }).waitFor();
          expectPixel(await lightboxPixel(), color);
          await page.keyboard.press("Escape");
          await lightbox.getByRole("dialog").waitFor({ state: "detached" });
        };
        await openMobileFiles();
        await page.screenshot({ path: path.join(suite.artifactDir, "mobile-fresh.png") });
        expect(await misplacedRetries()).toEqual([]);
        const diagram = mobileRow("release-diagram.png");
        await diagram.scrollIntoViewIfNeeded();
        await diagram.getByRole("button", { name: "release-diagram.png", exact: true }).click();
        await expect.poll(() => heldPreviews).toBeGreaterThan(0);
        await page.screenshot({ path: path.join(suite.artifactDir, "mobile-diagram-pending.png") });
        expect(await diagram.getByRole("button", { name: /^Retry /u }).count()).toBe(0);
        expect(await lightbox.getByRole("dialog").count()).toBe(0);
        releasePreviews();
        await lightbox.getByRole("dialog", { name: /^Image preview: /u }).waitFor();
        expectPixel(await lightboxPixel(), DIAGRAM);
        await page.screenshot({ path: path.join(suite.artifactDir, "mobile-diagram-open.png") });
        await page.keyboard.press("Escape");
        await lightbox.getByRole("dialog").waitFor({ state: "detached" });
        await page.unroute("**/api/chat/media/outgoing/**", holdPreview);
        await openMobileRow("Image (1 of 2)", SCREENSHOT);

        // A stored image without bytes keeps its error; Retry asks again and reports the same failure.
        const missing = mobileRow("Image (2 of 2)");
        const missingReason = "Couldn’t load this image. Try again.";
        const missingError = missing.getByRole("button", { name: missingReason, exact: true });
        await missing.scrollIntoViewIfNeeded();
        await missingError.waitFor();
        await page.screenshot({ path: path.join(suite.artifactDir, "mobile-missing.png") });
        // The reason is readable by tapping the row's error mark.
        await missingError.click();
        await page.getByRole("tooltip").filter({ hasText: missingReason }).waitFor();
        await page.screenshot({ path: path.join(suite.artifactDir, "mobile-missing-reason.png") });
        await page.keyboard.press("Escape");
        // The failed row keeps a loadable row's height and leaves its name room.
        const rowHeight = async (name: string) =>
          Math.round((await mobileRow(name).boundingBox())!.height);
        const healthyHeight = await rowHeight("Image (1 of 2)");
        expect(await rowHeight("Image (2 of 2)")).toBe(healthyHeight);
        expect(
          (await missing
            .getByRole("button", { name: "Image (2 of 2)", exact: true })
            .boundingBox())!.width,
        ).toBeGreaterThan(200);
        // Retry must start another load: the row passes through loading before failing again,
        // and neither state moves the rows below it.
        const missingButton = missing.getByRole("button", { name: "Image (2 of 2)", exact: true });
        await missingButton.evaluate((button) => {
          const states: string[] = [];
          const heights: number[] = [];
          new MutationObserver(() => states.push(button.getAttribute("aria-busy") ?? "")).observe(
            button,
            { attributeFilter: ["aria-busy"] },
          );
          new ResizeObserver(() =>
            heights.push(Math.round(button.parentElement!.getBoundingClientRect().height)),
          ).observe(button.parentElement!);
          Object.assign(button, { busyStates: states, itemHeights: heights });
        });
        await missing.getByRole("button", { name: "Retry Image (2 of 2)", exact: true }).click();
        await expect
          .poll(() =>
            missingButton.evaluate((button) => {
              const states = (button as HTMLElement & { busyStates: string[] }).busyStates;
              return states.includes("true") && states.at(-1) === "false";
            }),
          )
          .toBe(true);
        await missingError.waitFor();
        const itemHeights = await missingButton.evaluate(
          (button) => (button as HTMLElement & { itemHeights: number[] }).itemHeights,
        );
        expect(itemHeights.length).toBeGreaterThan(0);
        expect(itemHeights.filter((height) => height !== healthyHeight)).toEqual([]);
        expect(
          await missing
            .getByRole("button", { name: "Image (2 of 2)", exact: true })
            .getAttribute("aria-disabled"),
        ).toBe("true");
        expect(await lightbox.getByRole("dialog").count()).toBe(0);

        await openMobileFiles();
        expect(await misplacedRetries()).toEqual([]);
        await openMobileRow("release-diagram.png", DIAGRAM);
        await openMobileRow("Image (1 of 2)", SCREENSHOT);

        // Wide: the same rows open, and an unavailable grid tile keeps its controls inside the cell.
        await page.setViewportSize({ width: 1280, height: 900 });
        await openFiles();
        await rows.nth(3).click();
        await lightbox.getByRole("dialog", { name: /^Image preview: /u }).waitFor();
        expectPixel(await lightboxPixel(), DIAGRAM);
        await page.keyboard.press("Escape");
        await display.click();
        await page.getByRole("menuitemradio", { name: "Grid" }).click();
        const cells = sessionList.locator(":scope > [role=listitem]");
        await cells.getByRole("button", { name: missingReason, exact: true }).first().waitFor();
        await capture("grid-unavailable");
        const overflow = await cells.evaluateAll((items) =>
          items.flatMap((item) => {
            const cell = item.getBoundingClientRect();
            return [...item.querySelectorAll("button")]
              .map((child) => child.getBoundingClientRect())
              .filter(
                (box) =>
                  box.width > 0 &&
                  (box.left < cell.left - 1 ||
                    box.right > cell.right + 1 ||
                    box.bottom > cell.bottom + 1),
              )
              .map(() => item.querySelector("button")?.getAttribute("aria-label"));
          }),
        );
        expect(overflow).toEqual([]);
        await display.click();
        await page.getByRole("menuitemradio", { name: "List" }).click();
      },
    );
  }, 240_000);
});
