import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { pairControlUiPage } from "../test-helpers/control-ui-browser-pairing.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e-session-urls.ts";
import { selectChatModel } from "../test-helpers/select-picker-e2e.ts";
import { runGatewayCli } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:screenshot-review";
const prompt = "What is the status shown in the attached sprint dashboard?";
const control = "Please confirm this text-only chat is connected.";
const reply = "The synthetic text response completed.";
const notice =
  "Saved in Chat, but not analyzed automatically. Switch to a model that can read images and resend it.";
const filename = "Sprint review — dashboard.png";
const providerRequests: Record<string, unknown>[] = [];
let instance: OpenClawTestInstance;

const suite = createControlUiE2eSuite({
  name: "Screenshot feedback with a text-only model and no vision fallback",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((req, res) => {
          void text(req)
            .then((body) => {
              const payload = asOptionalRecord(JSON.parse(body));
              if (req.method !== "POST" || req.url !== "/v1/responses" || !payload) {
                res.writeHead(404).end();
                return;
              }
              providerRequests.push(payload);
              writeOpenAiResponsesText(res, {
                text: reply,
                messageId: "screenshot-message-" + providerRequests.length,
                responseId: "screenshot-response-" + providerRequests.length,
              });
            })
            .catch(() => res.writeHead(500).end());
        }),
    });
    const close = () =>
      runQaGatewayFixture(
        async () => {},
        () => instance?.cleanup(),
        async () => {
          const done = provider.releaseListener();
          provider.listener.closeAllConnections();
          await done;
        },
        provider.claim.release,
      );
    try {
      instance = await createOpenClawTestInstance({
        name: "chat-text-only-screenshot",
        entrypoint: ["dist/index.js"],
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
        config: {
          gateway: { controlUi: { enabled: true } },
          browser: { enabled: false },
          cron: { enabled: false },
          update: { checkOnStart: false },
          agents: {
            ownership: "explicit",
            defaults: {
              model: "screenshot-fixture/text-default",
              utilityModel: "screenshot-fixture/text-default",
              models: {
                "screenshot-fixture/text-default": { params: { transport: "sse" } },
                "screenshot-fixture/text-review": { params: { transport: "sse" } },
              },
              modelPolicy: { allow: ["screenshot-fixture/*"] },
            },
            entries: { main: { identity: { name: "QA Screenshot Review" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "screenshot-fixture": {
                api: "openai-responses",
                apiKey: "synthetic-inference-key",
                baseUrl: "http://127.0.0.1:" + provider.claim.port + "/v1",
                request: { allowPrivateNetwork: true },
                models: [
                  { id: "text-default", name: "Text Default", input: ["text"] },
                  { id: "text-review", name: "Text Review", input: ["text"] },
                ],
              },
            },
          },
          plugins: { allow: ["openai"] },
        },
      });
      await instance.startGateway();
      return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close };
    } catch (error) {
      return runQaGatewayFixture(async () => {
        throw error;
      }, close);
    }
  },
});

suite.define(() => {
  it("explains that a saved screenshot was not analyzed and preserves its rendered preview and original download", async () => {
    const cli = (args: string[]) => runGatewayCli(instance, args);
    await cli([
      "gateway",
      "call",
      "sessions.create",
      "--json",
      "--params",
      JSON.stringify({
        key: sessionKey,
        agentId: "main",
        label: "Sprint screenshot review",
      }),
    ]);
    await suite.withPage(
      { locale: "en-US", colorScheme: "dark", viewport: { width: 1360, height: 900 } },
      async ({ page, context }) => {
        const fixture = await context.newPage();
        await fixture.setViewportSize({ width: 800, height: 500 });
        await fixture.setContent(
          '<main style="background:#eef5fd;color:#19304d;padding:48px;font:24px system-ui;height:100vh">' +
            "<p>DEMO WORKSPACE / DELIVERY</p><h1>Sprint dashboard</h1>" +
            '<p style="background:#d5f2dc;padding:12px">Review complete</p><p>Demo sprint · 6 of 6 checks passed</p></main>',
        );
        const upload = await fixture.screenshot();
        await fixture.close();
        await page.addInitScript(() =>
          localStorage.setItem(
            "openclaw:control-ui:community-invite:v2",
            JSON.stringify({ dismissedAtMs: Date.now() }),
          ),
        );
        await pairControlUiPage(page, cli);
        await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
        await waitForControlUiGatewayReady(page);
        const pane = page.locator('openclaw-chat-pane[aria-hidden="false"]');
        await selectChatModel(pane, "screenshot-fixture/text-review");
        const confirmSwitch = page.getByRole("button", { name: "Switch model", exact: true });
        if (await confirmSwitch.isVisible()) {
          await confirmSwitch.click();
        }
        await pane.locator('[data-chat-select-value="screenshot-fixture/text-review"]').waitFor();
        const composer = pane.getByRole("textbox", { name: "Chat composer", exact: true });
        const send = pane.getByRole("button", { name: "Send message", exact: true });
        const replies = pane
          .locator(".chat-group.assistant .chat-bubble")
          .getByText(reply, { exact: true });
        await composer.fill(control);
        await send.click();
        await replies.first().waitFor();
        await pane.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });
        await composer.fill(prompt);
        await pane.getByRole("button", { name: "Add attachment", exact: true }).click();
        const chooser = page.waitForEvent("filechooser");
        await page.locator('.agent-chat__attach-menu-option[data-value="media"]:visible').click();
        await (await chooser).setFiles({ name: filename, mimeType: "image/png", buffer: upload });
        await pane.getByAltText(filename, { exact: true }).waitFor();
        await send.click();
        await replies.nth(1).waitFor();
        await pane.getByRole("button", { name: "Stop", exact: true }).waitFor({ state: "hidden" });

        const request = providerRequests.find((payload) =>
          JSON.stringify(payload.input)?.includes(prompt),
        );
        expect(request?.model).toBe("text-review");
        const input = JSON.stringify(request?.input);
        expect(input).toContain(
          "Image attachment not analyzed: no image-understanding model is configured",
        );
        expect(input).not.toContain('"type":"input_image"');
        expect(input).not.toContain(upload.toString("base64"));
        expect(input).not.toContain("Review complete");

        const user = pane.locator(".chat-group.user .chat-bubble").filter({ hasText: prompt });
        const screenshot = user.getByAltText(filename, { exact: true });
        const decode = () =>
          screenshot.evaluate(async (element) => {
            if (!(element instanceof HTMLImageElement)) {
              throw new Error("Expected a rendered image");
            }
            await element.decode();
            return [element.naturalWidth, element.naturalHeight];
          });
        expect(await decode()).toEqual([480, 300]);
        const noticeLocator = user.getByText(notice, { exact: true });
        const visibleAtCompletion = await noticeLocator.isVisible();
        const frame = await takeControlUiScreenshotFrame(
          page,
          user,
          [screenshot, ...(visibleAtCompletion ? [noticeLocator] : [])],
          {
            animations: "disabled",
            scrollTo: user,
          },
        );
        await writeFile(path.join(suite.artifactDir, "chat-after-send.png"), frame.png);
        await page.reload();
        await waitForControlUiGatewayReady(page);
        await screenshot.waitFor();
        expect(await decode()).toEqual([480, 300]);
        await screenshot.click();
        const originalResponse = page.waitForResponse((response) => {
          const url = new URL(response.url());
          return (
            url.pathname.endsWith("/__openclaw__/assistant-media") &&
            !url.searchParams.has("variant") &&
            !url.searchParams.has("meta")
          );
        });
        const download = page.waitForEvent("download");
        await page.getByRole("button", { name: "Download image", exact: true }).click();
        const downloaded = await download;
        const response = await originalResponse;
        expect(response.ok()).toBe(true);
        expect(await response.headerValue("content-type")).toBe("image/png");
        expect(downloaded.suggestedFilename()).toBe(filename);
        const original = await readControlUiE2eDownload(downloaded);
        expect(original).toEqual(upload);
        await writeFile(path.join(suite.artifactDir, "original.png"), original);
        await page.keyboard.press("Escape");
        expect(
          await pane
            .locator(".chat-group.user .chat-bubble")
            .filter({ hasText: control })
            .getByText(notice, { exact: true })
            .count(),
        ).toBe(0);
        // Check last so main's red run still proves the independent upload and download boundaries.
        expect([visibleAtCompletion, await noticeLocator.isVisible()]).toEqual([true, true]);
      },
    );
  }, 180_000);
});
