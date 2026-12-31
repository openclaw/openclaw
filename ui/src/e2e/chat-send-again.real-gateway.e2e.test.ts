import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { appendTranscriptMessage } from "../../../src/config/sessions/session-accessor.js";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { assertServedUi, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const SENDER = "agent:main:dashboard:sender";
const RECEIVER = "agent:main:dashboard:receiver";
const TEXT = "Please add the new setting.";

describe("sending an undelivered message again through a real Gateway", () => {
  let instance: OpenClawTestInstance;
  const requests: string[] = [];
  const suite = createControlUiE2eSuite({
    name: "Send again real Gateway",
    startServerBeforeBrowser: true,
    async startServer() {
      const provider = await listenChatProvider((request, response) => {
        void (async () => {
          const body = (await buffer(request)).toString();
          if (body.includes(TEXT)) {
            requests.push(body);
          }
          writeOpenAiResponsesText(response, {
            text: "Setting added.",
            messageId: `message_${requests.length}`,
            responseId: `response_${requests.length}`,
          });
        })().catch(() => response.destroy());
      });
      const server = await startChatGatewayServer(async () => {
        const created = await createChatGatewayInstance({
          name: "chat-send-again",
          provider: "send-again-fixture",
          identity: "Project assistant",
          model: "local",
          apiKey: "synthetic-send-again-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "local", name: "Local synthetic inference" }],
          defaults: { utilityModel: "" },
          config: {
            update: { checkOnStart: false },
            tools: { profile: "minimal", codeMode: false, toolSearch: false },
          },
        });
        ensureGatewayOwnerProfile("Synthetic Viewer", { env: created.env });
        return created;
      }, provider.cleanup);
      instance = server.instance;
      return server;
    },
  });

  suite.define(() => {
    it("delivers one copy after a double click in one tab and a click in another", (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
            async ({ page }) => {
              const create = async (key: string) =>
                JSON.parse(
                  await callGateway(instance, "sessions.create", { key, agentId: "main" }),
                ) as { sessionId: string };
              const { sessionId } = await create(SENDER);
              await create(RECEIVER);
              const result = {
                runId: "send-docs",
                status: "error",
                sessionKey: RECEIVER,
                error: "The Gateway stopped before this message reached the other chat.",
                notSent: true,
              };
              for (const message of [
                { role: "user", content: "Tell the docs chat." },
                {
                  role: "assistant",
                  content: [
                    {
                      type: "toolCall",
                      id: "call_1",
                      name: "sessions_send",
                      arguments: { sessionKey: RECEIVER, message: TEXT },
                    },
                  ],
                },
                {
                  role: "toolResult",
                  toolCallId: "call_1",
                  toolName: "sessions_send",
                  content: [{ type: "text", text: JSON.stringify(result) }],
                  details: result,
                  isError: true,
                },
              ]) {
                await appendTranscriptMessage(
                  { agentId: "main", sessionKey: SENDER, sessionId, env: instance.env },
                  { message: { timestamp: Date.now(), ...message } },
                );
              }
              const card = (tab: Page) => tab.locator(".chat-group--sent-message");
              const again = (tab: Page) => card(tab).getByRole("button", { name: /^Send again/u });
              const url = controlUiSessionUrl(suite.server.baseUrl, SENDER, "chat");
              await page.goto(suite.server.baseUrl);
              await pairFixture(page, instance);
              await assertServedUi(page, suite.server.baseUrl);
              const other = await page.context().newPage();
              for (const tab of [page, other]) {
                await tab.goto(url);
                await waitForControlUiGatewayReady(tab);
                await again(tab).waitFor();
              }
              await page.screenshot({ path: path.join(suite.artifactDir, "real-not-sent.png") });

              await Promise.all([again(page).dblclick(), again(other).click()]);
              for (const tab of [page, other]) {
                await expect
                  .poll(() => card(tab).textContent(), { timeout: 30_000 })
                  .toContain("Sent message");
                expect(await again(tab).count()).toBe(0);
              }
              await page.reload();
              await waitForControlUiGatewayReady(page);
              await expect
                .poll(() => card(page).textContent(), { timeout: 30_000 })
                .toContain("Sent message");
              expect(await again(page).count()).toBe(0);
              await page.screenshot({ path: path.join(suite.artifactDir, "real-sent.png") });

              const { messages } = JSON.parse(
                await callGateway(instance, "chat.history", { sessionKey: RECEIVER, limit: 50 }),
              ) as { messages: unknown[] };
              expect(
                messages.filter((message) => JSON.stringify(message).includes(TEXT)),
              ).toHaveLength(1);
              expect(requests).toHaveLength(1);
              expect(requests[0]!.split(TEXT)).toHaveLength(2);
              await page.goto(controlUiSessionUrl(suite.server.baseUrl, RECEIVER, "chat"));
              await page.getByText("Setting added.", { exact: true }).waitFor();
              await page.screenshot({ path: path.join(suite.artifactDir, "real-receiver.png") });
            },
          ),
      }));
  });
});
