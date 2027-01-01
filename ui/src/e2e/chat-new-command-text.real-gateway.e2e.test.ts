import { writeFile } from "node:fs/promises";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import type { Locator, Page, WebSocketRoute } from "playwright";
import { expect, it } from "vitest";
import { buildWidgetDocument } from "../../../src/canvas/wrap.js";
import type { GatewayServer } from "../../../src/gateway/server-public.ts";
import { encodePngRgba } from "../../../src/media/png-encode.ts";
import { setUserProfileRole } from "../../../src/state/user-profile-writes.worker.ts";
import { ensureProfileForEmail } from "../../../src/state/user-profiles.ts";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../../src/test-utils/openclaw-test-state.ts";
import { getFreePort } from "../../../src/test-utils/ports.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import type { ChatPaneElement } from "../pages/chat/chat-pane.tsx";
import { evaluateControlUiContext } from "../test-helpers/control-ui-e2e-context.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import {
  controlUiSessionUrl,
  navigateToControlUiSession,
} from "../test-helpers/control-ui-e2e-session-urls.ts";
import { ControlUiWebSocketFrames } from "../test-helpers/control-ui-websocket-frames.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";
import { deviceGatewayEnv } from "./device-gateway-env.test-support.ts";
import {
  createGatewayProxy,
  createPermissionGatewayConfig,
  gatewayProxyRoute,
} from "./gateway-proxy.test-support.ts";

const PROVIDER = "new-command-fixture";
const firstMessage = "Write a checklist for moving house";
const imagePrompt = "Describe this image";
const creationFirst = "/tmp/report.log needs investigation";
const creationFollowup = "Here are more details";
const creationLaterDraft = "Keep these later notes unsent";
const agentTurns: { text: string; hasImage: boolean }[][] = [];
const boardSessionKey = "agent:main:board-new-command";
const boardWidget = "moving-board";
let instance: OpenClawTestInstance;
let providerPort: number;
const userInputs: string[] = [];
const imageInputs: string[] = [];
const checklistPrompts = () => userInputs.filter((input) => input.includes(firstMessage));

function screenshot(page: Page, name: string) {
  return process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR
    ? page.screenshot({ path: path.join(suite.artifactDir, `${name}.png`), animations: "disabled" })
    : undefined;
}

async function submitNewChat(page: Page, send: Locator) {
  const from = new URL(page.url()).pathname;
  await Promise.all([
    page.waitForURL((url) => url.pathname !== from, { timeout: 30_000 }),
    send.click(),
  ]);
}

async function holdNewChatHistory(page: Page) {
  const created = Promise.withResolvers<() => void>();
  const history = Promise.withResolvers<void>();
  const sends: Record<string, unknown>[] = [];
  const heldHistory: (() => void)[] = [];
  let armed = false;
  let target = "";
  let holdHistory = true;
  let historySocket: WebSocketRoute | undefined;
  let historyConnection: number | undefined;
  let connections = 0;
  await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
    const connection = ++connections;
    const server = socket.connectToServer();
    const frames = new ControlUiWebSocketFrames();
    const historyIds = new Set<string>();
    const createParts: (string | Buffer)[] = [];
    let createId: string | undefined;
    socket.onMessage((message) => {
      frames.sent(message);
      const frame = JSON.parse(message.toString()) as {
        id?: string;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (frame.method === "chat.send" && frame.params) {
        sends.push(frame.params);
      }
      if (armed && frame.method === "sessions.create") {
        createId = frame.id;
        armed = false;
      }
      const key = frame.params?.sessionKey ?? frame.params?.key;
      if (
        target &&
        key === target &&
        frame.id &&
        holdHistory &&
        (historyConnection === undefined || historyConnection === connection) &&
        (frame.method === "chat.startup" ||
          frame.method === "chat.history" ||
          (frame.method === "sessions.messages.subscribe" && frame.params?.initialHistory))
      ) {
        historyConnection = connection;
        historySocket = socket;
        historyIds.add(frame.id);
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const frame = frames.received(message);
      if (createId && frame?.responseId === createId) {
        createParts.push(message);
        if (frame.complete) {
          const result = JSON.parse(frame.text) as { payload?: { key?: string } };
          target = result.payload?.key ?? "";
          created.resolve(() => {
            createId = undefined;
            for (const part of createParts.splice(0)) {
              socket.send(part);
            }
          });
        }
        return;
      }
      if (holdHistory && frame?.responseId && historyIds.has(frame.responseId)) {
        heldHistory.push(() => socket.send(message));
        if (frame.complete) {
          history.resolve();
        }
        return;
      }
      socket.send(message);
    });
  });
  return {
    created: created.promise,
    history: history.promise,
    sends,
    target: () => target,
    arm: () => {
      armed = true;
    },
    release() {
      holdHistory = false;
      for (const deliver of heldHistory.splice(0)) {
        deliver();
      }
    },
    async reconnect() {
      if (!historySocket) {
        throw new Error("No held initial-history connection");
      }
      const before = connections;
      await historySocket.close({ code: 1012, reason: "Synthetic connection loss" });
      holdHistory = false;
      heldHistory.length = 0;
      await expect.poll(() => connections, { timeout: 30_000 }).toBeGreaterThan(before);
    },
  };
}

function userMessageInputs(body: string) {
  const { input } = JSON.parse(body) as {
    input?: { role?: string; content?: string | { type?: string; text?: string }[] }[];
  };
  return (input ?? [])
    .filter((item) => item.role === "user")
    .map(({ content }) =>
      typeof content === "string"
        ? { text: content, hasImage: false }
        : {
            text: (content ?? []).map((part) => part.text ?? "").join(""),
            hasImage: (content ?? []).some((part) => part.type === "input_image"),
          },
    );
}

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
        const userMessages = userMessageInputs(body);
        const { text: userInput, hasImage } = userMessages.at(-1) ?? { text: "", hasImage: false };
        const isTitle = typeof safeParseJsonRecord(userInput)?.conversationLabelSource === "string";
        if (!isTitle) {
          agentTurns.push(userMessages);
        }
        userInputs.push(userInput);
        if (hasImage) {
          imageInputs.push(userInput);
        }
        writeOpenAiResponsesText(response, {
          text:
            userInput.includes(creationFirst) || userInput.includes(creationFollowup)
              ? isTitle
                ? "Creation reliability"
                : userInput.includes(creationFollowup)
                  ? "Follow-up received."
                  : hasImage
                    ? "First message and image received."
                    : "First message arrived without its image."
              : userInput.includes(imagePrompt)
                ? hasImage
                  ? "I can see the image."
                  : "No image arrived."
                : userInput.includes(firstMessage)
                  ? "Checklist ready."
                  : "Hello back.",
          messageId: `new-command-message-${userInputs.length}`,
          responseId: `new-command-response-${userInputs.length}`,
        });
      })();
    });
    providerPort = provider.port;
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
          models: [{ id: "echo", name: "Echo", input: ["text", "image"] }],
        }),
      provider.cleanup,
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it(
    "starts a new chat with the text after /new as its first message",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
            let holdCreate = false;
            const created = Promise.withResolvers<() => void>();
            const sends: Record<string, unknown>[] = [];
            await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
              const server = socket.connectToServer();
              const frames = new ControlUiWebSocketFrames();
              let createId: string | undefined;
              const held: (string | Buffer)[] = [];
              socket.onMessage((message) => {
                frames.sent(message);
                const frame = JSON.parse(message.toString()) as {
                  id?: string;
                  method?: string;
                  params?: Record<string, unknown>;
                };
                if (frame.method === "chat.send" && frame.params) {
                  sends.push(frame.params);
                }
                if (holdCreate && frame.method === "sessions.create") {
                  createId = frame.id;
                  holdCreate = false;
                }
                server.send(message);
              });
              server.onMessage((message) => {
                const frame = frames.received(message);
                if (createId && frame?.responseId === createId) {
                  held.push(message);
                  if (frame.complete) {
                    created.resolve(() => {
                      createId = undefined;
                      for (const part of held.splice(0)) {
                        socket.send(part);
                      }
                    });
                  }
                  return;
                }
                socket.send(message);
              });
            });
            await pairFixture(page, instance);
            await page.goto(new URL("chat/main", suite.server.baseUrl).href);
            await waitForControlUiGatewayReady(page);
            const { pane, composer, send } = chatControls(page);
            const bubble = (text: string) => pane.locator(".chat-bubble").getByText(text).last();

            await composer.fill("Hello");
            await send.click();
            await bubble("Hello back.").waitFor({ timeout: 60_000 });

            await composer.fill(`/new ${firstMessage}`);
            await screenshot(page, "chat-1-typed-new-with-text");
            await submitNewChat(page, send);
            await bubble("Checklist ready.").waitFor({ timeout: 30_000 });
            await bubble(firstMessage).waitFor();
            expect(await pane.locator(".chat-bubble").getByText(firstMessage).count()).toBe(1);
            await screenshot(page, "chat-2-text-is-first-message");
            expect(checklistPrompts().length).toBeGreaterThan(0);
            expect(checklistPrompts().filter((input) => input.includes("/new"))).toEqual([]);

            await pane.locator(".agent-chat__file-input").setInputFiles({
              name: "moving-box.png",
              mimeType: "image/png",
              buffer: encodePngRgba(Buffer.from([200, 120, 40, 255]), 1, 1),
            });
            await composer.fill(`/new ${imagePrompt}`);
            await screenshot(page, "chat-3-typed-new-with-file");
            const sourcePath = new URL(page.url()).pathname;
            await submitNewChat(page, send);
            await pane
              .locator(".chat-bubble")
              .getByText(/I can see the image\.|No image arrived\./)
              .waitFor({ timeout: 30_000 });
            await screenshot(page, "chat-4-file-sent-with-first-message");
            expect(await bubble("I can see the image.").count()).toBe(1);

            await page.goBack();
            await page.waitForURL((url) => url.pathname === sourcePath);
            await bubble("Checklist ready.").waitFor();
            await expect.poll(() => composer.inputValue()).toBe("");
            expect(await pane.locator(".chat-attachment-thumb").count()).toBe(0);
            await screenshot(page, "chat-5-source-composer-empty");
            await assertServedUi(page, suite.server.baseUrl);

            const sendCount = sends.length;
            const inputCount = userInputs.length;
            const imageCount = imageInputs.length;
            holdCreate = true;
            await composer.fill(`/new ${firstMessage}`);
            await send.click();
            const releaseCreate = await created.promise;
            await page.evaluate(async () => {
              const canvas = document.createElement("canvas");
              canvas.width = 480;
              canvas.height = 240;
              const context = canvas.getContext("2d")!;
              context.fillStyle = "#14532d";
              context.fillRect(0, 0, canvas.width, canvas.height);
              context.fillStyle = "#ffffff";
              context.font = "28px sans-serif";
              context.fillText("Screenshot for the next message", 20, 120);
              const image = await new Promise<Blob>((resolve) => {
                canvas.toBlob((blob) => resolve(blob!), "image/png");
              });
              await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
            });
            await composer.focus();
            await page.keyboard.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
            const thumbnails = pane.locator(".chat-attachments-preview .chat-attachment-thumb");
            await thumbnails.waitFor();
            await screenshot(page, "chat-race-1-create-pending-later-screenshot");
            const source = new URL(page.url()).pathname;
            releaseCreate();
            await page.waitForURL((url) => url.pathname !== source);
            await expect.poll(() => sends.length, { timeout: 30_000 }).toBe(sendCount + 1);
            await bubble("Checklist ready.").waitFor({ timeout: 30_000 });
            await screenshot(page, "chat-race-2-create-finished-later-screenshot");
            expect(sends.slice(sendCount)).toHaveLength(1);
            expect(sends.at(-1)?.message).toBe(firstMessage);
            expect(sends.at(-1)?.attachments ?? []).toEqual([]);
            expect(userInputs.slice(inputCount).some((input) => input.includes(firstMessage))).toBe(
              true,
            );
            expect(imageInputs.slice(imageCount)).toEqual([]);
            expect(await thumbnails.count()).toBe(1);
            expect(await composer.inputValue()).toBe("");

            await composer.fill(imagePrompt);
            await send.click();
            await bubble("I can see the image.").waitFor({ timeout: 30_000 });
            expect(sends.slice(sendCount)).toHaveLength(2);
            expect(imageInputs.slice(imageCount)).toHaveLength(1);
            expect(await thumbnails.count()).toBe(0);
            await screenshot(page, "chat-race-3-explicit-send-delivered-screenshot");
          }),
      }),
    180_000,
  );

  for (const scenario of ["reconnect", "follow-up"] as const) {
    it(
      `keeps the submitted first message recoverable and ordered: ${scenario}`,
      (test) =>
        suite.runScenario(test, {
          retainedState: () => instance.stateDir,
          run: () =>
            suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
              const gate = await holdNewChatHistory(page);
              const sourceKey = `agent:main:new-first-${scenario}`;
              await callGateway(instance, "sessions.create", {
                key: sourceKey,
                agentId: "main",
                label: "Creation reliability",
              });
              await pairFixture(page, instance);
              await page.goto(controlUiSessionUrl(suite.server.baseUrl, sourceKey));
              await waitForControlUiGatewayReady(page);
              await assertServedUi(page, suite.server.baseUrl);
              const { pane, composer, send, stop } = chatControls(page);
              const bubble = (text: string) =>
                pane.locator(".chat-bubble").getByText(text, { exact: true }).last();
              const rows = pane.locator(".chat-queue__item");
              const turnsStart = agentTurns.length;
              const order = () =>
                (agentTurns.slice(turnsStart).at(-1) ?? []).flatMap((turn) =>
                  [
                    { kind: "first", index: turn.text.indexOf(creationFirst) },
                    { kind: "follow-up", index: turn.text.indexOf(creationFollowup) },
                  ]
                    .filter((part) => part.index >= 0)
                    .toSorted((a, b) => a.index - b.index)
                    .map((part) => part.kind),
                );
              const firstImage = () =>
                (agentTurns.slice(turnsStart).at(-1) ?? []).some(
                  (turn) => turn.text.includes(creationFirst) && turn.hasImage,
                );
              const readPane = () =>
                pane.evaluate((element: ChatPaneElement) => ({
                  key: element.sessionKey,
                  ready: element.transcriptReady,
                  loading: element.transcriptLoading,
                  composerReady: element.composerReady,
                }));
              const snapshot = async () => ({
                pane: await readPane(),
                draft: await composer.inputValue(),
                thumbnails: await pane
                  .locator(".chat-attachments-preview .chat-attachment-thumb")
                  .count(),
                queued: await rows.locator(".chat-queue__text").allTextContents(),
                modelOrder: order(),
                firstImage: firstImage(),
                sends: gate.sends
                  .filter((item) => item.sessionKey === gate.target())
                  .map((item) => ({
                    first: String(item.message).includes(creationFirst),
                    followup: String(item.message).includes(creationFollowup),
                    attachments: Array.isArray(item.attachments) ? item.attachments.length : 0,
                  })),
              });
              await composer.fill("Hello");
              await send.click();
              await bubble("Hello back.").waitFor({ timeout: 60_000 });
              await stop.waitFor({ state: "hidden" });
              await pane.locator(".agent-chat__file-input").setInputFiles({
                name: "first-message.png",
                mimeType: "image/png",
                buffer: encodePngRgba(Buffer.from([40, 140, 210, 255]), 1, 1),
              });
              gate.arm();
              await composer.fill(`/new ${creationFirst}`);
              await send.click();
              const releaseCreate = await gate.created;
              expect(gate.target()).not.toBe("");
              await composer.fill(creationLaterDraft);
              releaseCreate();
              await gate.history;
              await expect.poll(async () => (await readPane()).key).toBe(gate.target());
              await expect
                .poll(async () =>
                  [creationFirst, creationLaterDraft].includes(await composer.inputValue()),
                )
                .toBe(true);
              const before = await snapshot();
              await screenshot(page, `new-first-${scenario}-waiting`);
              let after: Awaited<ReturnType<typeof snapshot>> | undefined;
              try {
                if (scenario === "reconnect") {
                  await gate.reconnect();
                  await waitForControlUiGatewayReady(page);
                  await expect
                    .poll(async () => (await readPane()).ready, { timeout: 30_000 })
                    .toBe(true);
                  await pane.evaluate((element: ChatPaneElement) => element.composerRestored);
                  after = await snapshot();
                  await screenshot(page, "new-first-reconnect-restored");
                  const queuedFirst = rows.filter({ hasText: creationFirst });
                  const recoverable =
                    order().includes("first") ||
                    (after.draft === creationFirst && after.thumbnails === 1) ||
                    (await queuedFirst.count()) > 0 ||
                    gate.sends.some(
                      (item) =>
                        item.sessionKey === gate.target() &&
                        String(item.message).includes(creationFirst),
                    );
                  expect(
                    recoverable,
                    "The original destination must retain the submitted text and file",
                  ).toBe(true);
                  if (after.draft === creationFirst) {
                    await send.click();
                  } else {
                    const retry = queuedFirst.getByRole("button", { name: /Retry/ });
                    if (await retry.count()) {
                      await retry.first().click();
                    }
                  }
                  await expect
                    .poll(() => order().filter((kind) => kind === "first").length, {
                      timeout: 30_000,
                    })
                    .toBe(1);
                  await bubble("First message and image received.").waitFor({ timeout: 30_000 });
                  expect(firstImage()).toBe(true);
                  expect(await composer.inputValue()).toBe(creationLaterDraft);
                  await screenshot(page, "new-first-reconnect-delivered");
                } else {
                  await composer.fill(creationFollowup);
                  await send.click();
                  await expect.poll(() => composer.inputValue()).toBe("");
                  await screenshot(page, "new-first-follow-up-accepted");
                  gate.release();
                  await expect
                    .poll(() => order().length, { timeout: 30_000 })
                    .toBeGreaterThanOrEqual(before.draft === creationFirst ? 1 : 2);
                  const last = (agentTurns.slice(turnsStart).at(-1) ?? []).findLast(
                    (turn) =>
                      turn.text.includes(creationFirst) || turn.text.includes(creationFollowup),
                  );
                  if (!last) {
                    throw new Error("No model delivery was observed");
                  }
                  await bubble(
                    last.text.includes(creationFollowup)
                      ? "Follow-up received."
                      : last.hasImage
                        ? "First message and image received."
                        : "First message arrived without its image.",
                  ).waitFor({ timeout: 30_000 });
                  await stop.waitFor({ state: "hidden" });
                  after = await snapshot();
                  await screenshot(page, "new-first-follow-up-delivered");
                  expect(order()).toEqual(["first", "follow-up"]);
                  expect(firstImage()).toBe(true);
                }
                expect(
                  gate.sends.filter(
                    (item) =>
                      item.sessionKey === gate.target() &&
                      String(item.message).includes(creationFirst),
                  ),
                ).toHaveLength(1);
              } finally {
                gate.release();
                if (process.env.OPENCLAW_UI_E2E_ARTIFACT_DIR) {
                  await writeFile(
                    path.join(suite.artifactDir, `new-first-${scenario}.json`),
                    JSON.stringify(
                      {
                        scenario,
                        before,
                        after: after ?? (await snapshot()),
                        finalOrder: order(),
                        firstImage: firstImage(),
                      },
                      null,
                      2,
                    ),
                  );
                }
              }
            }),
        }),
      180_000,
    );
  }

  it(
    "resets a chat with a board in place for /new with and without text",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
            const sends: Record<string, unknown>[] = [];
            let holdReset = false;
            const resetResponse = Promise.withResolvers<() => void>();
            await page.routeWebSocket(`ws://127.0.0.1:${instance.port}/**`, (socket) => {
              const server = socket.connectToServer();
              const observed = new ControlUiWebSocketFrames();
              let resetId: string | undefined;
              const held: (string | Buffer)[] = [];
              socket.onMessage((message) => {
                observed.sent(message);
                const frame = JSON.parse(message.toString()) as {
                  type?: string;
                  id?: string;
                  method?: string;
                  params?: Record<string, unknown>;
                };
                if (
                  frame.type === "req" &&
                  frame.params?.sessionKey === boardSessionKey &&
                  frame.method === "chat.send"
                ) {
                  sends.push(frame.params);
                }
                if (holdReset && frame.method === "sessions.reset") {
                  resetId = frame.id;
                  holdReset = false;
                }
                server.send(message);
              });
              server.onMessage((message) => {
                const frame = observed.received(message);
                if (resetId && frame?.responseId === resetId) {
                  held.push(message);
                  if (frame.complete) {
                    resetResponse.resolve(() => {
                      resetId = undefined;
                      for (const part of held.splice(0)) {
                        socket.send(part);
                      }
                    });
                  }
                  return;
                }
                socket.send(message);
              });
            });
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
            const shot = (name: string) => screenshot(page, name);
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

            const promptsBefore = checklistPrompts().length;
            await confirmReset(`/new ${firstMessage}`);
            await bubbles("Checklist ready.").last().waitFor({ timeout: 30_000 });
            expect(await bubbles(firstMessage).count()).toBe(1);
            expect(checklistPrompts().length).toBeGreaterThan(promptsBefore);
            expect(checklistPrompts().filter((input) => input.includes("/new"))).toEqual([]);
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

            const newerDraft = "Keep this newer draft for later.";
            const newerPaste = `Private notes for a later message\n${"Do not send these notes with the checklist.\n".repeat(40)}`;
            await pane.locator(".agent-chat__file-input").setInputFiles({
              name: "moving-box.png",
              mimeType: "image/png",
              buffer: encodePngRgba(Buffer.from([200, 120, 40, 255]), 1, 1),
            });
            const sendCount = sends.length;
            const inputCount = userInputs.length;
            const imageInputCount = imageInputs.length;
            holdReset = true;
            await confirmReset(`/new ${firstMessage}`);
            const releaseReset = await resetResponse.promise;
            await composer.fill(newerDraft);
            await page.evaluate((text) => navigator.clipboard.writeText(text), newerPaste);
            await composer.focus();
            await page.keyboard.press(process.platform === "darwin" ? "Meta+V" : "Control+V");
            const pasteCards = pane.locator(".chat-attachments-preview openclaw-chat-pasted-text");
            await pasteCards.waitFor();
            expect(await composer.inputValue()).toBe(newerDraft);
            await shot("board-race-1-reset-pending-newer-draft");
            releaseReset();
            await bubbles("Checklist ready.").last().waitFor({ timeout: 30_000 });
            await shot("board-race-2-reset-finished-newer-draft");
            const result = {
              composer: await composer.inputValue(),
              pasteCards: await pasteCards.count(),
              gatewaySends: sends.slice(sendCount),
              providerInputs: userInputs.slice(inputCount),
              initialImageArrived: imageInputs
                .slice(imageInputCount)
                .some((input) => input.includes(firstMessage)),
            };
            expect(result.composer).toBe(newerDraft);
            expect(result.pasteCards).toBe(1);
            expect(result.gatewaySends).toHaveLength(1);
            expect(result.gatewaySends[0]?.message).toBe(firstMessage);
            expect(result.providerInputs).toHaveLength(1);
            expect(result.providerInputs[0]).not.toContain("Private notes for a later message");
            expect(result.providerInputs[0]).not.toContain(newerDraft);
            expect(result.initialImageArrived).toBe(true);

            await send.click();
            await bubbles("Hello back.").last().waitFor({ timeout: 30_000 });
            expect(sends.slice(sendCount)).toHaveLength(2);
            expect(sends.at(-1)?.message).toBe(`${newerDraft}\n\n${newerPaste.trimEnd()}`);
            expect(userInputs.slice(inputCount)).toHaveLength(2);
            expect(userInputs.at(-1)).toContain(newerPaste.trimEnd());
            expect(await composer.inputValue()).toBe("");
            expect(await pasteCards.count()).toBe(0);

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

  it("starts a new chat from /new <text> for an operator without operator.admin", async (test) => {
    const writer = "new-command-writer@example.test";
    const scopes = ["operator.read", "operator.write"] as const;
    const sourceKey = "agent:main:write-only-source";
    let state: OpenClawTestState | undefined;
    let gateway: GatewayServer | undefined;
    let proxy: Awaited<ReturnType<typeof createGatewayProxy>> | undefined;
    await suite.runScenario(test, {
      retainedState: () => state?.stateDir,
      async run() {
        const port = await getFreePort();
        state = await createOpenClawTestState({
          label: "new-command-write-only",
          layout: "home",
          env: {
            ...deviceGatewayEnv,
            OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
            OPENCLAW_GATEWAY_PASSWORD: undefined,
            OPENCLAW_GATEWAY_TOKEN: undefined,
          },
        });
        setUserProfileRole(ensureProfileForEmail(writer).id, "staff");
        const { config, trustedProxy } = createPermissionGatewayConfig({
          port,
          workspaceDir: state.workspaceDir,
          uiBaseUrl: suite.server.baseUrl,
          users: [writer],
          scopes: [...scopes],
          roles: {
            default: "staff",
            definitions: {
              staff: { agents: ["main"], sessions: { others: "write" }, scopes: [...scopes] },
            },
          },
        });
        config.models.providers.fixture.baseUrl = `http://127.0.0.1:${providerPort}/v1`;
        await state.writeConfig(config);
        const { startGatewayServer } = await import("../../../src/gateway/server.js");
        gateway = await startGatewayServer(port, {
          auth: { mode: "trusted-proxy", trustedProxy },
          bind: "loopback",
          controlUiEnabled: false,
          sidecarStartup: "defer",
        });
        const route = gatewayProxyRoute(port, writer);
        proxy = await createGatewayProxy(state.workspaceDir, {
          "/": {
            ...route,
            headers: { ...route.headers, "x-openclaw-scopes": scopes.join(",") },
          },
        });
        await proxy.listen();
        const gatewayUrl = new URL(proxy.resolvedUrls!.local[0]!);
        gatewayUrl.protocol = "ws:";

        await suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
          const url = new URL("new", suite.server.baseUrl);
          url.hash = new URLSearchParams({ gatewayUrl: gatewayUrl.href }).toString();
          await page.goto(url.href);
          await page
            .locator("openclaw-gateway-url-confirmation")
            .getByRole("button", { name: `Switch to ${gatewayUrl.host}`, exact: true })
            .click();
          await waitForControlUiGatewayReady(page);
          expect(
            await evaluateControlUiContext(page, (app) =>
              app.gateway.snapshot.hello?.auth?.scopes?.toSorted(),
            ),
          ).toEqual([...scopes].toSorted());
          await evaluateControlUiContext(
            page,
            async (app, key) => {
              await app.gateway.snapshot.client?.request("sessions.create", {
                key,
                label: "Write-only source",
              });
            },
            sourceKey,
          );
          await navigateToControlUiSession(page, sourceKey);
          await waitForControlUiGatewayReady(page);
          const { pane, composer, send } = chatControls(page);
          const bubble = (text: string) => pane.locator(".chat-bubble").getByText(text).last();
          const promptsBefore = checklistPrompts().length;
          await composer.fill(`/new ${firstMessage}`);
          await submitNewChat(page, send);
          await bubble("Checklist ready.").waitFor({ timeout: 30_000 });
          await bubble(firstMessage).waitFor();
          expect(await pane.locator(".chat-bubble").getByText(firstMessage).count()).toBe(1);
          expect(checklistPrompts().length).toBeGreaterThan(promptsBefore);
          expect(await pane.getByText("not authorized to reset").count()).toBe(0);
          await screenshot(page, "write-only-1-text-is-first-message");
        });
      },
      async close() {
        await runQaGatewayFixture(
          async () => {},
          () => proxy?.close(),
          () => gateway?.close({ reason: "write-only /new fixture cleanup" }),
          () => state?.cleanup(),
        );
      },
    });
  }, 180_000);
});
