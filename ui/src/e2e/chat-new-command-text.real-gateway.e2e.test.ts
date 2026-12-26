import { buffer } from "node:stream/consumers";
import { expect, it } from "vitest";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const PROVIDER = "new-command-fixture";
const firstMessage = "Write a checklist for moving house";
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
            const path = () => new URL(page.url()).pathname;
            const submitNewChat = async (text: string) => {
              const from = path();
              await composer.fill(text);
              await expect
                .poll(
                  async () => {
                    if (path() === from && (await send.isEnabled())) {
                      await send.click();
                    }
                    return path();
                  },
                  { timeout: 30_000, interval: 1_000 },
                )
                .not.toBe(from);
              return decodeURIComponent(path().split("/").at(-1) ?? "");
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
});
