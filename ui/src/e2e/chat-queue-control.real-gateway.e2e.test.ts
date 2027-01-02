import { writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { WebSocketRoute } from "playwright";
import { describe, expect, it } from "vitest";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const enabled = process.env.OPENCLAW_QUEUE_CONTROL_PROOF;
const sessionKey = "agent:main:queue-control";
const prompt = "Read the sample project.";
const messages = ["First: list the files.", "Second: run the tests.", "Third: write a summary."];
const edited = "First: list only the source files.";
const editedWhilePaused = "Second: edited while the queue was paused.";
const offlinePrompt = "Review the release notes.";
const offlineMessages = ["Fourth: check the links.", "Fifth: fix the typos."];

async function startProvider() {
  const asked: string[] = [];
  let held: ServerResponse | undefined;
  const known = [prompt, ...messages, edited, editedWhilePaused, offlinePrompt, ...offlineMessages];
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            request.resume();
            response.writeHead(404).end();
            return;
          }
          const body = JSON.parse((await buffer(request)).toString()) as { input?: unknown };
          const input = JSON.stringify(body.input);
          const latest = known.toSorted(
            (left, right) => input.lastIndexOf(right) - input.lastIndexOf(left),
          )[0]!;
          asked.push(latest);
          if (latest === prompt || latest === offlinePrompt) {
            held = response;
            return;
          }
          writeOpenAiResponsesText(response, {
            text: `Done with ${latest.split(":")[0]!.toLowerCase()}.`,
            messageId: `message_${asked.length}`,
            responseId: `response_${asked.length}`,
          });
        })().catch(() => response.destroy());
      }),
  });
  return {
    port: reserved.claim.port,
    asked,
    release() {
      writeOpenAiResponsesText(held!, {
        text: "The release notes look good.",
        messageId: "message_released",
        responseId: "response_released",
      });
    },
    async close() {
      held?.destroy();
      reserved.listener.closeAllConnections();
      await reserved.releaseListener();
      await reserved.claim.release();
    },
  };
}

describe.skipIf(!enabled)("Queue control through a real Gateway", () => {
  let instance: OpenClawTestInstance;
  let provider: Awaited<ReturnType<typeof startProvider>>;
  const suite = createControlUiE2eSuite({
    name: "Queue control real Gateway",
    startServerBeforeBrowser: true,
    async startServer() {
      provider = await startProvider();
      const close = () =>
        runQaGatewayFixture(
          () => instance?.cleanup(),
          () => provider.close(),
        );
      try {
        instance = await createChatGatewayInstance({
          name: "queue-control-proof",
          provider: "queue-fixture",
          identity: "Project assistant",
          model: "local",
          apiKey: "synthetic-queue-fixture-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "local", name: "Local synthetic inference" }],
          config: {
            update: { checkOnStart: false },
            gateway: { controlUi: { enabled: true, root: path.resolve("dist/control-ui") } },
          },
        });
        await instance.startGateway();
        return { baseUrl: `http://127.0.0.1:${instance.port}/`, close };
      } catch (error) {
        return runQaGatewayFixture(async (): Promise<never> => {
          throw error;
        }, close);
      }
    },
  });
  suite.define(() => {
    it(
      "keeps moved, edited and paused messages on the Gateway through a reload",
      (test) =>
        suite.runScenario(test, {
          retainedState: () => instance.stateDir,
          run: () =>
            suite.withPage(
              { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
              async ({ page }) => {
                await callGateway(instance, "sessions.create", {
                  key: sessionKey,
                  agentId: "main",
                  label: "Sample project",
                });
                await pairFixture(page, instance);
                await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
                await waitForControlUiGatewayReady(page);
                await assertServedUi(page, suite.server.baseUrl);
                const { pane, composer, send, stop } = chatControls(page);
                const rows = pane.locator(".chat-queue__item");
                const texts = () => rows.locator(".chat-queue__text").allTextContents();
                const picture = async (name: string) =>
                  writeFile(
                    path.join(suite.artifactDir, name),
                    await page.screenshot({ animations: "disabled" }),
                  );
                await composer.fill(prompt);
                await send.click();
                await expect.poll(() => provider.asked).toEqual([prompt]);
                await stop.waitFor();
                const states = await page.evaluateHandle(() => {
                  const seen = new Set<string>();
                  new MutationObserver(() => {
                    for (const state of document.querySelectorAll(".chat-queue__state")) {
                      seen.add(state.textContent?.trim() ?? "");
                    }
                  }).observe(document.body, {
                    childList: true,
                    subtree: true,
                    characterData: true,
                  });
                  return seen;
                });
                for (const [index, message] of messages.entries()) {
                  await composer.fill(message);
                  await composer.press("Control+Enter");
                  await expect.poll(() => rows.count()).toBe(index + 1);
                }
                const [first, second, third] = messages as [string, string, string];
                await expect.poll(texts).toEqual([first, second, third]);
                await expect.poll(() => rows.getByText("Queued", { exact: true }).count()).toBe(3);

                const row = rows.filter({ hasText: third });
                const actions = row.getByRole("button", {
                  name: `Actions for queued message: ${third}`,
                });
                const earlier = page.getByRole("menuitem", { name: "Move earlier" });
                const later = page.getByRole("menuitem", { name: "Move later" });
                await actions.click();
                await earlier.waitFor();
                expect(await later.isDisabled()).toBe(true);
                await earlier.click();
                await expect.poll(texts).toEqual([first, third, second]);
                await expect
                  .poll(() => actions.evaluate((el) => document.activeElement === el))
                  .toBe(true);
                await actions.click();
                await later.click();
                await expect.poll(texts).toEqual(messages);

                const grip = row.locator(".chat-queue__grip:enabled");
                await grip.focus();
                await page.keyboard.press("ArrowUp");
                await expect.poll(texts).toEqual([first, third, second]);
                await grip.focus();
                await page.keyboard.press("ArrowUp");
                await expect.poll(texts).toEqual([third, first, second]);

                await rows.filter({ hasText: second }).dblclick();
                await rows.locator(".chat-queue__edit-input").press("Escape");
                await rows.filter({ hasText: first }).dblclick();
                await rows.locator(".chat-queue__edit-input").fill(edited);
                await rows.locator(".chat-queue__edit-input").press("Enter");
                await expect.poll(texts).toEqual([third, edited, second]);
                await expect.poll(() => rows.getByText("Queued", { exact: true }).count()).toBe(3);
                expect(await states.evaluate((seen) => [...seen])).toEqual(["Queued"]);
                await picture("queue-waiting.png");

                await stop.click();
                const paused = pane.locator(".chat-queue__paused");
                await paused.waitFor();
                await expect.poll(texts).toEqual([third, edited, second]);
                await expect.poll(() => rows.locator(".chat-queue__steer").count()).toBe(0);
                await expect.poll(() => page.locator(".session-glyph__ring").count()).toBe(0);
                await picture("queue-paused.png");

                await rows.filter({ hasText: second }).dblclick();
                await rows.locator(".chat-queue__edit-input").fill(editedWhilePaused);
                await rows.locator(".chat-queue__edit-input").press("Enter");
                await expect.poll(texts).toEqual([third, edited, editedWhilePaused]);

                await page.reload();
                await waitForControlUiGatewayReady(page);
                await paused.waitFor();
                await expect.poll(texts).toEqual([third, edited, editedWhilePaused]);
                expect(provider.asked).toEqual([prompt]);

                await paused.locator(".chat-queue__resume").click();
                await expect
                  .poll(() => provider.asked, { timeout: 60_000 })
                  .toEqual([prompt, third, edited, editedWhilePaused]);
                await expect.poll(() => rows.count()).toBe(0);
                await picture("queue-done.png");
              },
            ),
        }),
      180_000,
    );

    it(
      "runs messages written offline in order after the page is closed",
      (test) =>
        suite.runScenario(test, {
          retainedState: () => instance.stateDir,
          run: () =>
            suite.withPage(
              { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
              async ({ page }) => {
                const key = "agent:main:offline-messages";
                const before = provider.asked.length;
                const asked = () => provider.asked.slice(before);
                await callGateway(instance, "sessions.create", {
                  key,
                  agentId: "main",
                  label: "Release notes",
                });
                await pairFixture(page, instance);
                let online = true;
                const sockets = new Set<WebSocketRoute>();
                await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, async (socket) => {
                  if (!online) {
                    await socket.close();
                    return;
                  }
                  sockets.add(socket);
                  socket.connectToServer();
                });
                await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
                await waitForControlUiGatewayReady(page);
                const { pane, composer, send, stop } = chatControls(page);
                await composer.fill(offlinePrompt);
                await send.click();
                await expect.poll(asked).toEqual([offlinePrompt]);
                await stop.waitFor();

                online = false;
                await Promise.all([...sockets].map((socket) => socket.close()));
                await pane.locator(".agent-chat__input--offline").waitFor();
                const rows = pane.locator(".chat-queue__item");
                for (const [index, message] of offlineMessages.entries()) {
                  await composer.fill(message);
                  await composer.press("Control+Enter");
                  await expect.poll(() => rows.count()).toBe(index + 1);
                }

                online = true;
                await expect
                  .poll(() => rows.getByText("Queued", { exact: true }).count(), {
                    timeout: 45_000,
                  })
                  .toBe(2);
                await expect
                  .poll(() => rows.locator(".chat-queue__text").allTextContents())
                  .toEqual(offlineMessages);
                await writeFile(
                  path.join(suite.artifactDir, "offline-messages.png"),
                  await page.screenshot({ animations: "disabled" }),
                );
                expect(asked()).toEqual([offlinePrompt]);
                await page.close();
                provider.release();
                await expect
                  .poll(asked, { timeout: 60_000 })
                  .toEqual([offlinePrompt, ...offlineMessages]);
              },
            ),
        }),
      180_000,
    );
  });
});
