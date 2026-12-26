import path from "node:path";
import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { buildWidgetDocument } from "../../../src/canvas/wrap.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e-session-urls.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const PROVIDER = "new-command-fixture";
const firstMessage = "Write a checklist for moving house";
const boardSessionKey = "agent:main:board-new-command";
const boardWidget = "moving-board";
let instance: OpenClawTestInstance;
const providerInputs: { model: string; text: string }[] = [];

const suite = createControlUiE2eSuite({
  name: "Typed /new with text through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await listenChatProvider((request, response) => {
      void (async () => {
        const body = (await buffer(request)).toString();
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        const parsed = JSON.parse(body) as { model: string };
        providerInputs.push({ model: parsed.model, text: body });
        writeOpenAiResponsesText(response, {
          text: body.includes(firstMessage) ? "Checklist ready." : "Hello back.",
          messageId: `new-command-message-${providerInputs.length}`,
          responseId: `new-command-response-${providerInputs.length}`,
        });
      })();
    });
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "new-command-text",
          provider: PROVIDER,
          identity: "New command fixture",
          model: "echo",
          apiKey: "synthetic-unused-key",
          env: { OPENCLAW_SKIP_CANVAS_HOST: "0" },
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [
            { id: "echo", name: "Echo" },
            { id: "spare-model", name: "Spare model" },
          ],
        }),
      provider.cleanup,
    );
    instance = server.instance;
    return server;
  },
});

async function sessionRows() {
  const result = JSON.parse(await callGateway(instance, "sessions.list", {})) as {
    sessions: { key: string; model?: string }[];
  };
  return result.sessions;
}

suite.define(() => {
  it(
    "starts a new chat from the text after /new and applies /new <model>",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            await pairFixture(page, instance);
            await page.goto(new URL("chat/main", suite.server.baseUrl).href);
            await waitForControlUiGatewayReady(page);
            const { pane, composer, send } = chatControls(page);
            const bubble = (text: string) => pane.locator(".chat-bubble").getByText(text).last();
            const pathname = () => new URL(page.url()).pathname;
            const submitNewChat = async (text: string) => {
              const from = pathname();
              await composer.fill(text);
              await expect
                .poll(
                  async () => {
                    if (pathname() === from && (await send.isEnabled())) {
                      await send.click();
                    }
                    return pathname();
                  },
                  { timeout: 30_000, interval: 1_000 },
                )
                .not.toBe(from);
              return decodeURIComponent(pathname().split("/").at(-1) ?? "");
            };

            await composer.fill("Hello");
            await send.click();
            await bubble("Hello back.").waitFor({ timeout: 60_000 });

            await submitNewChat(`/new ${firstMessage}`);
            await bubble("Checklist ready.").waitFor({ timeout: 30_000 });
            await bubble(firstMessage).waitFor();
            expect(
              providerInputs.some(
                (input) => input.model === "echo" && input.text.includes(firstMessage),
              ),
            ).toBe(true);

            const modelSession = await submitNewChat("/new spare-model");
            await expect
              .poll(
                async () =>
                  (await sessionRows()).find((row) =>
                    row.key.replaceAll("-", "").endsWith(modelSession),
                  )?.model,
                { timeout: 15_000 },
              )
              .toBe("spare-model");
          }),
      }),
    180_000,
  );

  it(
    "resets a chat with a board in place for /new with and without text",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            const boardWidgets = async () =>
              JSON.stringify(
                JSON.parse(
                  await callGateway(instance, "board.get", { sessionKey: boardSessionKey }),
                ),
              );
            await callGateway(instance, "sessions.create", {
              key: boardSessionKey,
              agentId: "main",
              label: "Moving board",
            });
            await callGateway(instance, "board.widget.put", {
              sessionKey: boardSessionKey,
              name: boardWidget,
              title: "Moving board",
              placement: { size: "full" },
              content: {
                kind: "html",
                html: buildWidgetDocument("Moving board", "<h1>Moving board</h1>"),
              },
            });
            expect(await boardWidgets()).toContain(boardWidget);

            await pairFixture(page, instance);
            const boardUrl = controlUiSessionUrl(suite.server.baseUrl, boardSessionKey);
            await page.goto(boardUrl);
            await waitForControlUiGatewayReady(page);
            const boardPath = new URL(page.url()).pathname;
            const { pane, composer, send } = chatControls(page);
            const bubbles = (text: string) => pane.locator(".chat-bubble").getByText(text);
            const shot = (name: string) =>
              process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR
                ? page.screenshot({ path: path.join(suite.artifactDir, `${name}.png`) })
                : undefined;
            const confirmReset = async (text: string) => {
              await composer.fill(text);
              const dialog = page.getByRole("dialog", { name: "Reset conversation?" });
              await expect
                .poll(
                  async () => {
                    if (!(await dialog.isVisible()) && (await send.isEnabled())) {
                      await send.click();
                    }
                    return dialog.isVisible();
                  },
                  { timeout: 30_000, interval: 1_000 },
                )
                .toBe(true);
              await shot(`board-${text === "/new" ? "3" : "1"}-confirm`);
              await dialog.getByRole("button", { name: "Reset", exact: true }).click();
            };

            await composer.fill("Hello");
            await send.click();
            await bubbles("Hello back.").last().waitFor({ timeout: 60_000 });

            await confirmReset(`/new ${firstMessage}`);
            await bubbles("Checklist ready.").last().waitFor({ timeout: 30_000 });
            expect(new URL(page.url()).pathname).toBe(boardPath);
            await expect.poll(() => bubbles("Hello back.").count()).toBe(0);
            expect(await boardWidgets()).toContain(boardWidget);
            await shot("board-2-text-answered-in-place");

            await confirmReset("/new");
            await expect
              .poll(() => bubbles("Checklist ready.").count(), { timeout: 30_000 })
              .toBe(0);
            expect(new URL(page.url()).pathname).toBe(boardPath);
            expect(await boardWidgets()).toContain(boardWidget);
            await shot("board-4-bare-reset-in-place");

            await page.goto(
              controlUiSessionUrl(suite.server.baseUrl, boardSessionKey, "dashboard"),
            );
            await page
              .locator(`.board-widget[data-widget-name="${boardWidget}"] .board-widget__frame`)
              .first()
              .contentFrame()
              .frameLocator("iframe")
              .getByRole("heading", { name: "Moving board" })
              .waitFor({ timeout: 30_000 });
            await shot("board-5-dashboard-kept");
          }),
      }),
    180_000,
  );
});
