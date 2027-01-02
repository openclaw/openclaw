import fs from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { createOpenAiResponsesTextEvents } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred, withinTest } from "../../../test/helpers/promise.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { FAKE_MEDIA_LAUNCH_OPTIONS } from "./browser-talk-start-stop.fixtures.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const answer = "The meeting is at 10 AM in the Cedar room.";
let model = createDeferred<() => void>();
let instance: OpenClawTestInstance;
const suite = createControlUiE2eSuite({
  name: "Control UI Gemini unspoken answers",
  startServerBeforeBrowser: true,
  browserLaunchOptions: FAKE_MEDIA_LAUNCH_OPTIONS,
  async startServer() {
    const provider = await listenChatProvider((request, response) => {
      void (async () => {
        if (request.method !== "POST" || request.url !== "/v1/responses") {
          request.resume();
          response.writeHead(404).end();
          return;
        }
        await buffer(request);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.flushHeaders();
        const reply = createDeferred<boolean>();
        response.on("close", () => reply.resolve(false));
        model.resolve(() => reply.resolve(true));
        if (!(await reply.promise)) {
          return;
        }
        const events = createOpenAiResponsesTextEvents({
          text: answer,
          messageId: "meeting-message",
          responseId: "meeting-response",
        });
        for (const event of events) {
          if ("item" in event && event.item) {
            Object.assign(event.item, { phase: "final_answer" });
          }
          if ("response" in event && event.response) {
            for (const item of event.response.output) {
              Object.assign(item, { phase: "final_answer" });
            }
          }
        }
        response.end(
          `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
        );
      })().catch((error: unknown) => {
        model.reject(error);
        response.destroy();
      });
    });
    const server = await startChatGatewayServer(
      () =>
        createChatGatewayInstance({
          name: "talk-unspoken",
          provider: "talk-fixture",
          identity: "Talk fixture",
          model: "echo",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          apiKey: "synthetic-model-key",
          models: [{ id: "echo", name: "Echo" }],
          env: {
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${path.resolve("ui/src/e2e/gemini-token.fixture.mjs")}`,
          },
          config: {
            update: { checkOnStart: false },
            browser: { enabled: false },
            plugins: { allow: ["openai", "google"] },
            talk: {
              realtime: {
                mode: "realtime",
                provider: "google",
                model: "gemini-4-live",
                transport: "provider-websocket",
                brain: "agent-consult",
                providers: { google: { apiKey: "synthetic-google-key", model: "gemini-4-live" } },
              },
            },
          },
        }),
      provider.cleanup,
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it(
    "retains unspoken answers, deduplicates phased speech, and settles reset hang-up",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: (signal) =>
          suite.withPage(
            { ...createControlUiE2eContextOptions(), permissions: ["microphone"] },
            async ({ page }) => {
              let key = "";
              let closed = createDeferred<boolean>();
              page.on("websocket", (socket) => {
                if (new URL(socket.url()).port !== String(instance.port)) {
                  return;
                }
                const frames = new ControlUiWebSocketFrames();
                let closeId: string | undefined;
                socket.on("close", () => frames.dispose());
                socket.on("framesent", ({ payload }) => {
                  frames.sent(payload);
                  const frame = JSON.parse(String(payload));
                  if (frame.method === "talk.client.close" && frame.params?.sessionKey === key) {
                    closeId = frame.id;
                  }
                });
                socket.on("framereceived", ({ payload }) => {
                  const received = frames.received(payload);
                  if (received?.complete) {
                    const frame = JSON.parse(received.text);
                    if (frame.type === "res" && frame.id === closeId) {
                      closed.resolve(frame.ok === true);
                    }
                  }
                });
              });
              await pairFixture(page, instance);
              let ready = createDeferred<WebSocketRoute>();
              let delivered = createDeferred();
              await page.routeWebSocket("wss://generativelanguage.googleapis.com/**", (socket) => {
                socket.onMessage((raw) => {
                  const frame = JSON.parse(raw.toString());
                  if (frame.setup) {
                    socket.send(JSON.stringify({ setupComplete: {} }));
                    ready.resolve(socket);
                  }
                  if (frame.toolResponse && JSON.stringify(frame.toolResponse).includes(answer)) {
                    delivered.resolve();
                  }
                });
              });
              const observations: unknown[] = [];
              for (const mode of ["before-final", "after-final", "spoken", "reset"] as const) {
                key = `agent:main:talk-${mode}`;
                model = createDeferred<() => void>();
                ready = createDeferred<WebSocketRoute>();
                delivered = createDeferred();
                closed = createDeferred<boolean>();
                await callGateway(instance, "sessions.create", {
                  key,
                  agentId: "main",
                  label: `Meeting details ${mode}`,
                });
                await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
                await waitForControlUiGatewayReady(page);
                const { pane, composer, stop } = chatControls(page);
                await composer.waitFor();
                await assertServedUi(page, suite.server.baseUrl);
                await pane
                  .getByRole("button", { name: /^(?:Start voice input|Tap to talk)$/ })
                  .click();
                const socket = await withinTest(ready.promise, signal);
                await pane
                  .locator('.agent-chat__voice-activity[data-status="listening"]')
                  .waitFor();
                socket.send(
                  JSON.stringify({
                    serverContent: {
                      inputTranscription: { text: "Check the meeting details.", finished: true },
                    },
                  }),
                );
                socket.send(
                  JSON.stringify({
                    toolCall: {
                      functionCalls: [
                        {
                          id: mode,
                          name: "openclaw_agent_consult",
                          args: { question: "Check the meeting details." },
                        },
                      ],
                    },
                  }),
                );
                const finish = await withinTest(model.promise, signal);
                const stopVoice = pane.getByRole("button", { name: "Stop voice input" });
                if (mode === "before-final") {
                  await stopVoice.click();
                  expect(await withinTest(closed.promise, signal)).toBe(true);
                }
                finish();
                if (mode !== "before-final") {
                  await withinTest(delivered.promise, signal);
                }
                await stop.waitFor({ state: "hidden" });
                if (mode === "spoken") {
                  socket.send(
                    JSON.stringify({
                      serverContent: {
                        outputTranscription: { text: answer, finished: true },
                        turnComplete: true,
                      },
                    }),
                  );
                  await pane.locator(".chat-bubble").filter({ hasText: answer }).first().waitFor();
                }
                if (mode === "reset") {
                  await callGateway(instance, "sessions.reset", { key });
                }
                if (mode !== "before-final") {
                  await stopVoice.click();
                  expect
                    .soft(await withinTest(closed.promise, signal), `${mode} close result`)
                    .toBe(true);
                }
                await page.reload();
                await waitForControlUiGatewayReady(page);
                await composer.waitFor();
                const history = await callGateway(instance, "chat.history", { sessionKey: key });
                const visible = await pane
                  .locator(".chat-bubble")
                  .filter({ hasText: answer })
                  .count();
                const persisted = history.split(answer).length - 1;
                const frame = await takeControlUiScreenshotFrame(page, pane, [composer], {
                  animations: "disabled",
                });
                await fs.writeFile(path.join(suite.artifactDir, `${mode}-clean.png`), frame.png);
                observations.push({ mode, visible, persisted });
                await fs.writeFile(
                  path.join(suite.artifactDir, "observations.json"),
                  JSON.stringify(observations, null, 2),
                );
                expect.soft(visible, mode).toBe(mode === "reset" ? 0 : 1);
                expect.soft(persisted, `${mode} history`).toBe(mode === "reset" ? 0 : 1);
              }
            },
          ),
      }),
    180_000,
  );
});
