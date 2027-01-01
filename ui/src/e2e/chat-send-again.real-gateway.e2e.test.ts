import { randomUUID } from "node:crypto";
import { once } from "node:events";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import type { Page } from "playwright-core";
import { describe, expect, it } from "vitest";
import { appendTranscriptMessage } from "../../../src/config/sessions/session-accessor.js";
import { writeToolCall } from "../../../src/gateway/gateway-provider-fixture.test-support.ts";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.js";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { createDeferred } from "../../../test/helpers/promise.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { listenChatProvider, startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { assertServedUi, pairFixture } from "./chat-lifecycle.test-support.ts";
import { callGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const SENDER = "agent:main:dashboard:sender";
const RECEIVER = "agent:main:dashboard:receiver";
const TEXT = "/help add the new setting.";
const BUSY = "agent:main:dashboard:busy";
const COORDINATOR = "agent:main:dashboard:coordinator";
const HELD = "Please look at the failed build.";
const WAITING = ["Please check the login page.", "Please skip the old page."] as const;

describe("sending an undelivered message again through a real Gateway", () => {
  let instance: OpenClawTestInstance;
  const requests: string[] = [];
  const busy = createDeferred();
  const release = createDeferred();
  let sends = 0;
  const holds = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const suite = createControlUiE2eSuite({
    name: "Send again real Gateway",
    startServerBeforeBrowser: true,
    async startServer() {
      const provider = await listenChatProvider((request, response) => {
        void (async () => {
          const body = (await buffer(request)).toString();
          const turn = body.includes('"name":"sessions_send"');
          if (turn && body.includes(TEXT)) {
            requests.push(body);
          }
          const tell = turn && /TELL-CHAT ([\w:-]+)/u.exec(body)?.[1];
          if (tell && !body.includes("function_call_output")) {
            writeToolCall(response, "sessions_send", {
              sessionKey: tell,
              message: HELD,
              mode: "followup",
              timeoutSeconds: 0,
            });
            return;
          }
          const hold = turn && holds.get(/HOLD-CHAT ([\w:-]+)/u.exec(body)?.[1] ?? "");
          if (hold) {
            await hold.promise;
          }
          if (
            body.includes("COORDINATOR-TASK") &&
            body.includes('"name":"sessions_send"') &&
            sends < WAITING.length
          ) {
            writeToolCall(response, "sessions_send", {
              sessionKey: BUSY,
              message: WAITING[sends++],
              mode: "followup",
              timeoutSeconds: 0,
            });
            return;
          }
          if (body.includes("BUSY-TASK")) {
            busy.resolve();
            await release.promise;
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
          env: { NODE_ENV: undefined },
          provider: "send-again-fixture",
          identity: "Project assistant",
          model: "local",
          apiKey: "synthetic-send-again-key",
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          models: [{ id: "local", name: "Local synthetic inference" }],
          defaults: { utilityModel: "" },
          config: {
            update: { checkOnStart: false },
            tools: {
              profile: "minimal",
              alsoAllow: ["sessions_send"],
              sessions: { visibility: "all" },
              codeMode: false,
              toolSearch: false,
            },
          },
        });
        ensureGatewayOwnerProfile("Synthetic Viewer", { env: created.env });
        return created;
      }, provider.cleanup);
      instance = server.instance;
      return server;
    },
  });

  const create = async (key: string) =>
    JSON.parse(await callGateway(instance, "sessions.create", { key, agentId: "main" })) as {
      sessionId: string;
    };
  const seedNotSent = async (sender: string, receiver: string) => {
    const { sessionId } = await create(sender);
    await create(receiver);
    const result = {
      runId: `send-${receiver}`,
      status: "error",
      sessionKey: receiver,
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
            arguments: { sessionKey: receiver, message: `\u0007${TEXT}` },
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
        { agentId: "main", sessionKey: sender, sessionId, env: instance.env },
        { message: { timestamp: Date.now(), ...message } },
      );
    }
  };

  suite.define(() => {
    it("delivers one copy after a double click in one tab and a click in another", (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
            async ({ page }) => {
              await seedNotSent(SENDER, RECEIVER);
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
              await expect.poll(() => requests.length, { timeout: 30_000 }).toBe(1);
              expect(requests[0]!.split(TEXT)).toHaveLength(2);
              await page.goto(controlUiSessionUrl(suite.server.baseUrl, RECEIVER, "chat"));
              await page.locator(".chat-group.assistant").getByText("Setting added.").waitFor();
              await page.screenshot({ path: path.join(suite.artifactDir, "real-receiver.png") });
            },
          ),
      }));

    it("shows a message behind a busy turn as queued until it arrives or is cancelled", (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
            async ({ page }) => {
              const history = async (sessionKey: string) =>
                (
                  JSON.parse(
                    await callGateway(instance, "chat.history", { sessionKey, limit: 50 }),
                  ) as { messages: { role: string; content: { text: string }[] }[] }
                ).messages;
              const copies = async () => {
                const messages = (await history(BUSY)).map((message) => JSON.stringify(message));
                return WAITING.map(
                  (text) => messages.filter((message) => message.includes(text)).length,
                );
              };
              const send = (sessionKey: string, message: string) =>
                callGateway(instance, "chat.send", {
                  sessionKey,
                  message,
                  deliver: false,
                  idempotencyKey: randomUUID(),
                });
              try {
                for (const key of [BUSY, COORDINATOR]) {
                  await callGateway(instance, "sessions.create", { key, agentId: "main" });
                }
                await send(BUSY, "BUSY-TASK: a long turn.");
                await busy.promise;
                await send(COORDINATOR, "COORDINATOR-TASK: tell the other chat.");
                const results = async () =>
                  (await history(COORDINATOR))
                    .filter((message) => message.role === "toolResult")
                    .map((message) => JSON.parse(message.content[0]!.text) as { runId: string });
                const accepted = { status: "accepted", targetDisposition: "queued" };
                await expect.poll(results, { timeout: 30_000 }).toMatchObject([accepted, accepted]);
                await page.goto(suite.server.baseUrl);
                await pairFixture(page, instance);
                await page.goto(controlUiSessionUrl(suite.server.baseUrl, COORDINATOR, "chat"));
                await waitForControlUiGatewayReady(page);
                const labels = () =>
                  page.locator(".chat-group--sent-message .chat-reply-attribution").allInnerTexts();
                const shows = (first: RegExp, second: RegExp) =>
                  expect
                    .poll(labels, { timeout: 30_000 })
                    .toEqual([expect.stringMatching(first), expect.stringMatching(second)]);
                const picture = (name: string) =>
                  page.screenshot({ path: path.join(suite.artifactDir, name + ".png") });

                await shows(/^Queued message/u, /^Queued message/u);
                expect(await copies()).toEqual([0, 0]);
                await picture("real-waiting");

                const runId = (await results())[1]!.runId;
                const cancelled = JSON.parse(
                  await callGateway(instance, "chat.abort", {
                    sessionKey: BUSY,
                    runId,
                    discardPendingInput: true,
                  }),
                ) as object;
                const { inputReceipts } = JSON.parse(
                  await callGateway(instance, "sessions.get", {
                    key: BUSY,
                    limit: 1,
                    inputRunIds: [runId],
                  }),
                ) as { inputReceipts: object[] };
                expect({ cancelled, inputReceipts, copies: await copies() }).toMatchObject({
                  cancelled: { aborted: true, runIds: [runId] },
                  inputReceipts: [{ runId, state: "pending", cancelled: true }],
                  copies: [0, 0],
                });
                await shows(/^Queued message/u, /^Message not sent/u);

                release.resolve();
                await shows(/^Sent message/u, /^Message not sent/u);
                await page.reload();
                await waitForControlUiGatewayReady(page);
                await shows(/^Sent message/u, /^Message not sent/u);
                await picture("real-settled");
                expect(await copies()).toEqual([1, 0]);
              } finally {
                release.resolve();
              }
            },
          ),
      }));

    it.for([
      { name: "after it was sent again", waits: false, killed: false },
      { name: "while the message waits", waits: true, killed: false },
      { name: "while the message waits, after a hard stop", waits: true, killed: true },
    ])("says that the receiving chat was deleted $name", ({ name, waits, killed }, test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(
            { viewport: { width: 1280, height: 900 }, locale: "en-US", serviceWorkers: "block" },
            async ({ page }) => {
              const id = `${waits ? "waiting" : "resent"}${killed ? "-killed" : ""}`;
              const sender = `agent:main:dashboard:sender-${id}`;
              const receiver = `agent:main:dashboard:receiver-${id}`;
              const hold = createDeferred();
              const label = page.locator(".chat-group--sent-message .chat-reply-attribution");
              const again = page.getByRole("button", { name: /^Send again/u });
              const shows = async (state: RegExp, buttons = 0) => {
                await expect
                  .poll(() => label.allInnerTexts(), { timeout: 30_000 })
                  .toEqual([expect.stringMatching(state)]);
                await expect.poll(() => again.count(), { timeout: 10_000 }).toBe(buttons);
              };
              const open = async () => {
                await page.goto(controlUiSessionUrl(suite.server.baseUrl, sender, "chat"));
                await waitForControlUiGatewayReady(page);
              };
              const restart = async () => {
                const child = instance.child!;
                const exited = once(child, "exit");
                child.kill("SIGKILL");
                await exited;
                await instance.stopGateway();
                await instance.startGateway();
              };
              const send = (sessionKey: string, message: string) =>
                callGateway(instance, "chat.send", {
                  sessionKey,
                  message,
                  deliver: false,
                  idempotencyKey: randomUUID(),
                });
              try {
                if (waits) {
                  holds.set(receiver, hold);
                  await create(sender);
                  await create(receiver);
                  await send(receiver, `HOLD-CHAT ${receiver}`);
                  await send(sender, `TELL-CHAT ${receiver}`);
                } else {
                  await seedNotSent(sender, receiver);
                }
                await page.goto(suite.server.baseUrl);
                await pairFixture(page, instance);
                await open();
                if (waits) {
                  await shows(/^Queued message/u);
                } else {
                  await shows(/^Message not sent/u, 1);
                  await again.click();
                  await shows(/^Sent message/u);
                }
                if (killed) {
                  await restart();
                  await open();
                  await shows(/^Queued message/u);
                }
                await expect
                  .poll(
                    () =>
                      callGateway(instance, "sessions.delete", {
                        key: receiver,
                        deleteTranscript: true,
                      }).then(
                        () => "deleted",
                        (error: unknown) => String(error),
                      ),
                    { timeout: 60_000, interval: 1_000 },
                  )
                  .toBe("deleted");
                hold.resolve();
                await shows(/^Chat deleted/u);
                await page.screenshot({ path: path.join(suite.artifactDir, `deleted-${id}.png`) });
                await open();
                await shows(/^Chat deleted/u);
                await create(receiver);
                await restart();
                await open();
                await shows(/^Chat deleted/u);
                const { messages } = JSON.parse(
                  await callGateway(instance, "chat.history", { sessionKey: receiver, limit: 50 }),
                ) as { messages: unknown[] };
                expect(messages, name).toEqual([]);
              } finally {
                hold.resolve();
              }
            },
          ),
      }),
    );
  });
});
