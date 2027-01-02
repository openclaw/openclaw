import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it } from "vitest";
import type {
  GatewayFrame,
  RequestFrame,
  ResponseFrame,
} from "../../../packages/gateway-protocol/src/schema/frames.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { openChatDetails } from "./chat-details.test-support.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "A brand-new chat through a real Gateway",
  startServerBeforeBrowser: true,
  async startServer() {
    const provider = await listenChatProvider((request, response) => {
      request.resume();
      request.once("end", () => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          response.writeHead(404).end();
          return;
        }
        writeOpenAiResponsesText(response, {
          text: "First reply.",
          messageId: "new-chat-message",
          responseId: "new-chat-response",
        });
      });
    });
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "new-chat-readers",
          provider: "new-chat-fixture",
          identity: "New chat fixture",
          model: "echo",
          apiKey: "synthetic-unused-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "echo", name: "Echo" }],
        }),
      provider.cleanup,
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it("opens the main chat before its first turn without session read failures", (test) =>
    suite.runScenario(test, {
      retainedState: () => instance.stateDir,
      run: () =>
        suite.withPage(
          {
            ...createControlUiE2eContextOptions(),
            serviceWorkers: "allow",
            viewport: { width: 1100, height: 900 },
          },
          async ({ page }) => {
            const pending = new Map<string, RequestFrame>();
            let requestsBeforeFirstSend: Set<string> | undefined;
            const responses: {
              method: string;
              params: unknown;
              requestsSent: number;
              response: ResponseFrame;
            }[] = [];
            let historyHold: Promise<void> | undefined;
            await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
              const server = socket.connectToServer();
              const observedFrames = new ControlUiWebSocketFrames();
              socket.onMessage((message) => {
                observedFrames.sent(message);
                const frame: GatewayFrame = JSON.parse(String(message));
                if (frame.type === "req") {
                  if (frame.method === "chat.send") {
                    requestsBeforeFirstSend ??= new Set(pending.keys());
                  }
                  pending.set(frame.id, frame);
                }
                server.send(message);
              });
              server.onMessage(async (message) => {
                const observed = observedFrames.received(message);
                const request = observed?.responseId ? pending.get(observed.responseId) : undefined;
                const hold =
                  request?.method === "sessions.messages.subscribe" ? historyHold : undefined;
                if (observed?.complete) {
                  const frame: GatewayFrame = JSON.parse(observed.text);
                  if (frame.type === "res" && request) {
                    responses.push({
                      method: request.method,
                      params: request.params,
                      requestsSent: pending.size,
                      response: frame,
                    });
                  }
                }
                // Hold every part on the same promise, so a later reply cannot
                // overtake a partially delivered subscription response.
                if (hold) {
                  await hold;
                }
                socket.send(message);
              });
            });
            await pairFixture(page, instance);
            await page.goto(new URL("chat/main", suite.server.baseUrl).href);
            await waitForControlUiGatewayReady(page);
            await assertServedUi(page, suite.server.baseUrl);
            const { pane, composer, send } = chatControls(page);
            const historyAnswers = () =>
              responses.filter((rpc) => rpc.method === "sessions.messages.subscribe").length;
            await expect.poll(historyAnswers).toBeGreaterThan(0);
            await page.locator('aside.sidebar[data-snapshot-saved="true"]').waitFor();
            const answered = historyAnswers();
            const release = Promise.withResolvers<void>();
            historyHold = release.promise;
            await page.reload();
            await waitForControlUiGatewayReady(page);
            await expect.poll(historyAnswers).toBeGreaterThan(answered);
            await page.setViewportSize({ width: 430, height: 900 });
            await pane.locator(".mobile-header__title").waitFor();
            const details = await openChatDetails(pane);
            await details.locator('.chat-mobile-details-page[data-details-page="root"]').waitFor();
            historyHold = undefined;
            release.resolve();
            await page.setViewportSize({ width: 1600, height: 900 });
            await pane.locator(".chat-details[data-desktop]").waitFor({ state: "attached" });
            await composer.fill("Hello for the first time");
            expect([...pending.values()].map((req) => req.method)).not.toContain(
              "sessions.processes.list",
            );
            await send.click();
            await pane
              .locator(".chat-bubble")
              .getByText("First reply.", { exact: true })
              .last()
              .waitFor({ timeout: 60_000 });
            const completed = (response?: ResponseFrame) =>
              response?.ok === true && asOptionalRecord(response.payload)?.computing !== true;
            const recoveredDiff = (rpc: (typeof responses)[number]) => {
              const error = rpc.response.error;
              if (
                rpc.method !== "sessions.diff" ||
                error?.code !== "UNAVAILABLE" ||
                error.retryable !== true
              ) {
                return false;
              }
              const retry = [...pending.values()]
                .slice(rpc.requestsSent)
                .filter(
                  (req) => req.method === rpc.method && isDeepStrictEqual(req.params, rpc.params),
                )
                .map((req) => responses.find(({ response }) => response.id === req.id)?.response)
                .find((response) => !response?.ok || completed(response));
              return completed(retry);
            };
            const failures = () =>
              responses
                .filter(
                  (rpc) =>
                    !rpc.response.ok &&
                    asOptionalRecord(rpc.response.error?.details)?.reason !==
                      "talk-catalog-warming" &&
                    !recoveredDiff(rpc),
                )
                .map((rpc) => ({ method: rpc.method, error: rpc.response.error }));
            await expect.poll(failures).toEqual([]);
            const succeeded = (method: string) =>
              responses.some(
                (rpc) =>
                  rpc.method === method &&
                  completed(rpc.response) &&
                  requestsBeforeFirstSend?.has(rpc.response.id) === false,
              );
            await expect
              .poll(
                () =>
                  succeeded("sessions.processes.list") &&
                  succeeded("artifacts.list") &&
                  succeeded("mcp.app.discover") &&
                  succeeded("sessions.diff"),
              )
              .toBe(true);
            await expect.poll(failures).toEqual([]);
          },
        ),
    }));
});
