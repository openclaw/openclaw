import { once } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import { createOpenAiResponsesTextEvents } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred, withinTest } from "../../../test/helpers/promise.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { FAKE_MEDIA_LAUNCH_OPTIONS } from "./browser-talk-start-stop.fixtures.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:talk-unspoken";

type ModelTurn = {
  index: number;
  release: (text: string) => void;
  aborted: Promise<void>;
  isAborted: () => boolean;
};

async function startTalkFixtureServer() {
  const turns: ModelTurn[] = [];
  const turnWaiters: Array<(turn: ModelTurn) => void> = [];
  let turnIndex = 0;

  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () => {
      const server = createServer((request, response) => {
        void (async () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            request.resume();
            response.writeHead(404).end();
            return;
          }
          request.resume();
          await once(request, "end");
          response.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-store",
            connection: "keep-alive",
          });
          response.flushHeaders();
          const index = ++turnIndex;
          const releaseDeferred = createDeferred<string>();
          const abortedDeferred = createDeferred();
          let aborted = false;
          const markAborted = () => {
            if (!response.writableEnded) {
              aborted = true;
              abortedDeferred.resolve();
            }
          };
          request.on("close", markAborted);
          response.on("close", markAborted);

          const turn: ModelTurn = {
            index,
            release: (text: string) => releaseDeferred.resolve(text),
            aborted: abortedDeferred.promise,
            isAborted: () => aborted,
          };
          turns.push(turn);
          turnWaiters.shift()?.(turn);

          const text = await Promise.race([
            releaseDeferred.promise,
            abortedDeferred.promise.then(() => null),
          ]);
          if (text !== null && !aborted && !response.writableEnded) {
            const events = createOpenAiResponsesTextEvents({
              text,
              messageId: `talk_msg_${index}`,
              responseId: `talk_resp_${index}`,
            });
            response.end(
              `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`,
            );
          }
        })();
      });

      return server;
    },
  });

  return {
    port: reserved.claim.port,
    waitForTurn(index: number, signal: AbortSignal): Promise<ModelTurn> {
      const existing = turns[index];
      if (existing) {
        return Promise.resolve(existing);
      }
      const deferred = createDeferred<ModelTurn>();
      turnWaiters.push((turn) => deferred.resolve(turn));
      return withinTest(deferred.promise, signal);
    },
    async stop() {
      await runQaGatewayFixture(
        async () => {
          reserved.listener.closeAllConnections();
          await reserved.releaseListener();
        },
        () => reserved.claim.release(),
      );
    },
  };
}

let instance: OpenClawTestInstance;
let fixture: Awaited<ReturnType<typeof startTalkFixtureServer>>;

const suite = createControlUiE2eSuite({
  name: "Control UI Gemini unspoken answers",
  startServerBeforeBrowser: true,
  browserLaunchOptions: FAKE_MEDIA_LAUNCH_OPTIONS,
  async startServer() {
    await fs.access("dist/control-ui/index.html");
    fixture = await startTalkFixtureServer();
    const cleanup = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        () => fixture.stop(),
      );
    try {
      instance = await createOpenClawTestInstance({
        name: "talk-unspoken",
        env: {
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          VITEST: undefined,
          NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${path.resolve("ui/src/e2e/gemini-token.fixture.mjs")}`,
        },
        config: {
          update: { checkOnStart: false },
          gateway: { controlUi: { enabled: true, root: "dist/control-ui" } },
          cron: { enabled: false },
          browser: { enabled: false },
          agents: {
            ownership: "explicit",
            defaults: {
              model: "talk-fixture/echo",
              modelPolicy: { allow: ["talk-fixture/*"] },
            },
            entries: { main: { identity: { name: "Talk fixture" } } },
          },
          models: {
            catalogRefresh: { enabled: false },
            providers: {
              "talk-fixture": {
                api: "openai-responses",
                apiKey: "synthetic-talk-fixture-key",
                baseUrl: `http://127.0.0.1:${fixture.port}/v1`,
                request: { allowPrivateNetwork: true },
                models: [{ id: "echo", name: "Echo" }],
              },
            },
          },
          plugins: { allow: ["openai", "google"] },
          talk: {
            realtime: {
              mode: "realtime",
              provider: "google",
              model: "gemini-4-live",
              transport: "provider-websocket",
              brain: "agent-consult",
              providers: {
                google: { apiKey: "synthetic-google-key", model: "gemini-4-live" },
              },
            },
          },
        },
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

suite.define(() => {
  it(
    "recovers unspoken answers on either side of hang-up without duplicating spoken replies",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: (signal) =>
          suite.withPage(
            { ...createControlUiE2eContextOptions(), permissions: ["microphone"] },
            async ({ page }) => {
              await pairFixture(page, instance);
              await page.addInitScript(() => {
                const proof = { active: 0, completed: 0, interrupted: 0 };
                Object.defineProperty(window, "talkPlaybackProof", { value: proof });
                const NativeAudioContext = window.AudioContext;
                window.AudioContext = class extends NativeAudioContext {
                  override createBufferSource() {
                    const source = super.createBufferSource();
                    let stopped = false;
                    let observed = false;
                    const start = source.start.bind(source);
                    source.start = (...args: Parameters<typeof source.start>) => {
                      observed =
                        source.buffer?.sampleRate === 24_000 && source.buffer.duration >= 1;
                      if (observed) {
                        proof.active += 1;
                      }
                      start(...args);
                      if (observed) {
                        window.dispatchEvent(new Event("talk-proof-audio-started"));
                      }
                    };
                    const stop = source.stop.bind(source);
                    source.stop = (...args: Parameters<typeof source.stop>) => {
                      stopped = true;
                      if (observed) {
                        proof.interrupted += 1;
                      }
                      stop(...args);
                    };
                    source.addEventListener(
                      "ended",
                      () => {
                        if (!observed) {
                          return;
                        }
                        proof.active -= 1;
                        if (!stopped) {
                          proof.completed += 1;
                          window.dispatchEvent(new Event("talk-proof-audio-completed"));
                        }
                      },
                      { once: true },
                    );
                    return source;
                  }
                };
              });
              let providerReady = createDeferred<WebSocketRoute>();
              let toolResult = createDeferred();
              const observed: unknown[] = [];
              await page.routeWebSocket("wss://generativelanguage.googleapis.com/**", (socket) => {
                socket.onMessage((raw) => {
                  const frame = JSON.parse(raw.toString());
                  if (frame.setup) {
                    socket.send(JSON.stringify({ setupComplete: {} }));
                    providerReady.resolve(socket);
                  }
                  if (frame.toolResponse) {
                    toolResult.resolve();
                  }
                });
              });
              for (const [index, ordering] of [
                "before-final",
                "after-final",
                "buffered",
                "spoken",
                "acknowledged",
              ].entries()) {
                const key = sessionKey + "-" + ordering;
                const answer = "The meeting is at 10 AM in the Cedar room.";
                await callGateway(instance, "sessions.create", {
                  key,
                  agentId: "main",
                  label: "Meeting details " + ordering,
                });
                providerReady = createDeferred<WebSocketRoute>();
                toolResult = createDeferred();
                await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
                await waitForControlUiGatewayReady(page);
                const { pane, composer, stop } = chatControls(page);
                await composer.waitFor();
                await assertServedUi(page, suite.server.baseUrl);
                await pane
                  .getByRole("button", { name: /^(?:Start voice input|Tap to talk)$/ })
                  .click();
                const socket = await withinTest(providerReady.promise, signal);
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
                const consultRequestedAt = performance.now();
                socket.send(
                  JSON.stringify({
                    toolCall: {
                      functionCalls: [
                        {
                          id: "meeting-" + ordering,
                          name: "openclaw_agent_consult",
                          args: { question: "Check the meeting details." },
                        },
                      ],
                    },
                  }),
                );
                const turn = await fixture.waitForTurn(index, signal);
                const consultDispatchMs = performance.now() - consultRequestedAt;
                await stop.waitFor();
                const stopVoice = pane.getByRole("button", { name: "Stop voice input" });
                if (ordering === "before-final") {
                  await stopVoice.click();
                }
                expect(turn.isAborted()).toBe(false);
                turn.release(answer);
                if (ordering !== "before-final") {
                  await withinTest(toolResult.promise, signal);
                }
                await stop.waitFor({ state: "hidden" });
                if (["buffered", "spoken", "acknowledged"].includes(ordering)) {
                  const speech =
                    ordering === "acknowledged" ? "I am checking the details." : answer;
                  const pcm = Buffer.alloc(24_000 * 2 * (ordering === "buffered" ? 10 : 1));
                  for (let i = 0; i < pcm.length / 2; i += 1) {
                    pcm.writeInt16LE(
                      Math.round(600 * Math.sin((i * 2 * Math.PI * 440) / 24_000)),
                      i * 2,
                    );
                  }
                  socket.send(
                    JSON.stringify({
                      serverContent: {
                        modelTurn: {
                          parts: [
                            {
                              inlineData: {
                                data: pcm.toString("base64"),
                                mimeType: "audio/pcm;rate=24000",
                              },
                            },
                          ],
                        },
                        outputTranscription: { text: speech, finished: true },
                        turnComplete: true,
                      },
                    }),
                  );
                  await pane.locator(".chat-bubble").filter({ hasText: speech }).first().waitFor();
                  await page.evaluate(
                    () =>
                      new Promise<void>((resolve) => {
                        const proof = Reflect.get(window, "talkPlaybackProof") as {
                          active: number;
                          completed: number;
                        };
                        if (proof.active || proof.completed) {
                          resolve();
                        } else {
                          window.addEventListener("talk-proof-audio-started", () => resolve(), {
                            once: true,
                          });
                        }
                      }),
                  );
                  if (ordering === "spoken") {
                    await page.evaluate(
                      () =>
                        new Promise<void>((resolve) => {
                          const proof = Reflect.get(window, "talkPlaybackProof") as {
                            completed: number;
                          };
                          if (proof.completed) {
                            resolve();
                          } else {
                            window.addEventListener("talk-proof-audio-completed", () => resolve(), {
                              once: true,
                            });
                          }
                        }),
                    );
                  }
                }
                const playbackBeforeClose = (await page.evaluate(() =>
                  Reflect.get(window, "talkPlaybackProof"),
                )) as { active: number; completed: number; interrupted: number };
                if (ordering === "buffered") {
                  expect(playbackBeforeClose.active).toBeGreaterThan(0);
                }
                if (ordering === "spoken") {
                  expect(playbackBeforeClose.completed).toBe(1);
                  expect(playbackBeforeClose.active).toBe(0);
                }
                const closeRequestedAt = performance.now();
                if (ordering !== "before-final") {
                  await stopVoice.click();
                }
                await stopVoice.waitFor({ state: "hidden" });
                const closeMs = performance.now() - closeRequestedAt;
                const playbackAfterClose = await page.evaluate(
                  () =>
                    Reflect.get(window, "talkPlaybackProof") as {
                      active: number;
                      completed: number;
                      interrupted: number;
                    },
                );
                if (ordering === "spoken") {
                  expect(playbackAfterClose.completed).toBe(1);
                  expect(playbackAfterClose.interrupted).toBe(0);
                }
                if (ordering === "buffered") {
                  expect(playbackAfterClose.completed).toBe(0);
                  expect(playbackAfterClose.interrupted).toBe(1);
                }
                await page.reload();
                await waitForControlUiGatewayReady(page);
                await composer.waitFor();
                const history = await callGateway(instance, "chat.history", { sessionKey: key });
                const historyOccurrences = history.split(answer).length - 1;
                const bubbles = await pane
                  .locator(".chat-bubble")
                  .filter({ hasText: answer })
                  .count();
                const frame = await takeControlUiScreenshotFrame(page, pane, [composer], {
                  animations: "disabled",
                });
                await fs.writeFile(
                  path.join(suite.artifactDir, ordering + "-clean.png"),
                  frame.png,
                );
                observed.push({
                  ordering,
                  historyOccurrences,
                  bubbles,
                  modelAborted: turn.isAborted(),
                  playbackBeforeClose,
                  playbackAfterClose,
                  consultDispatchMs,
                  closeMs: ordering === "before-final" ? null : closeMs,
                });
                await fs.writeFile(
                  path.join(suite.artifactDir, "observations.json"),
                  JSON.stringify(observed, null, 2),
                );
                expect.soft(historyOccurrences, ordering + " persisted answer").toBe(1);
                expect.soft(bubbles, ordering + " displayed answer").toBe(1);
              }
            },
          ),
      }),
    180_000,
  );
});
