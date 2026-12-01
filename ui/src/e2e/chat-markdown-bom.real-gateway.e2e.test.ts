// Only inference is synthetic: browser upload and original-file reads use the real Gateway.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../../test/helpers/openai-responses-model-fixture.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { readControlUiE2eDownload } from "../test-helpers/control-ui-e2e-download.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const filename = "BOM — café.md";
const source = "\uFEFF# Café forecasts\r\n\r\nMañana, 雪 and 🦞.\r\n";
const original = Buffer.from(source);
const reply = "The sample file is attached to this conversation.";
let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Markdown text preview through the real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await startOpenAiResponsesModelServer({
      modelId: "echo",
      bindError: "Cannot bind the text preview inference fixture",
      async onRequest(request, response) {
        for await (const _ of request) {
          // The request goes through the real OpenAI Responses transport.
        }
        writeOpenAiResponsesText(response, {
          text: reply,
          messageId: "text-preview-message",
          responseId: "text-preview-response",
        });
      },
    });
    const cleanup = () => runQaGatewayFixture(() => instance?.cleanup(), provider.close);
    try {
      const modelConfig = createOpenAiResponsesModelConfig({
        baseUrl: provider.baseUrl,
        providerId: "text-preview-fixture",
        modelId: "echo",
        reasoning: false,
        toolProfile: "minimal",
      });
      instance = await createOpenClawTestInstance({
        name: "chat-markdown-bom",
        entrypoint: ["dist/index.js"],
        env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
        config: {
          ...modelConfig,
          models: { ...modelConfig.models, catalogRefresh: { enabled: false } },
          gateway: { controlUi: { enabled: true } },
          cron: { enabled: false },
        },
      });
      ensureGatewayOwnerProfile("Attachment QA", { env: instance.env });
      await instance.startGateway();
      return { baseUrl: instance.url.replace(/^ws:/u, "http:") + "/", close: cleanup };
    } catch (error) {
      return await runQaGatewayFixture(async () => {
        throw error;
      }, cleanup);
    }
  },
});

suite.define(() => {
  it(
    "renders a leading heading in an uploaded BOM Markdown file without changing the original",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            {
              viewport: { width: 1440, height: 1000 },
              locale: "en-US",
              colorScheme: "dark",
              serviceWorkers: "block",
            },
            async ({ page }) => {
              await pairFixture(page, instance);
              await page.goto(new URL("chat/main", suite.server.baseUrl).href);
              await waitForControlUiGatewayReady(page);
              await assertServedUi(page, suite.server.baseUrl);
              const { pane, composer, send } = chatControls(page);
              const filepath = instance.state.path(filename);
              await writeFile(filepath, original);
              const prompt = "Save this short forecast with the chat.";
              await composer.fill(prompt);
              await pane.locator(".agent-chat__file-input").setInputFiles(filepath);
              await pane.getByRole("button", { name: "Remove " + filename, exact: true }).waitFor();
              await send.click();
              await pane
                .locator(".chat-group.assistant .chat-bubble")
                .getByText(reply, { exact: true })
                .waitFor({ timeout: 45_000 });
              await page.reload();
              await waitForControlUiGatewayReady(page);
              const card = pane
                .locator(".chat-group.user .chat-assistant-attachment-card")
                .filter({ has: page.getByText(filename, { exact: true }) });
              await card
                .getByRole("button", {
                  name: "Open " + filename + " in the side panel",
                  exact: true,
                })
                .click();
              const panel = pane.locator("openclaw-chat-detail-panel:visible");
              const preview = panel.locator(".sidebar-attachment-preview__markdown");
              const paragraph = preview.getByText("Mañana, 雪 and 🦞.", { exact: true });
              await paragraph.waitFor();
              const heading = await preview.getByRole("heading", { level: 1 }).allTextContents();
              const frame = await takeControlUiScreenshotFrame(page, panel, [preview, paragraph], {
                animations: "disabled",
              });
              await writeFile(path.join(suite.artifactDir, "markdown-preview.png"), frame.png);

              await panel.getByRole("button", { name: "View raw text", exact: true }).click();
              const raw = panel.locator(".sidebar-attachment-preview__text");
              await raw.waitFor();
              expect(await raw.textContent()).toBe(source);
              const link = panel.getByRole("link", { name: "Download " + filename, exact: true });
              const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
              expect(download.suggestedFilename()).toBe(filename);
              expect(await readControlUiE2eDownload(download)).toEqual(original);
              expect(heading).toEqual(["Café forecasts"]);
            },
          ),
      }),
    60_000,
  );
});
