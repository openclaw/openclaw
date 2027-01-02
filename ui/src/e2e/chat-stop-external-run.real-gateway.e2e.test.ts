import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { asOptionalRecord as record } from "@openclaw/normalization-core/record-coerce";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.ts";
import { reserveTestPortListener } from "../../../src/test-utils/port-claims.js";
import {
  writeOpenAiResponsesSse,
  writeOpenAiResponsesText,
} from "../../../test/helpers/openai-responses-sse.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { createBackgroundWorkInstance } from "./background-work.real-gateway.test-support.ts";
import { startChatGatewayServer } from "./chat-gateway-server.test-support.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { createChatGatewayFixture } from "./chat-real-gateway.test-support.ts";
import {
  createControlUiE2eContextOptions,
  createControlUiE2eSuite,
} from "./control-ui-e2e-suite.test-support.ts";

const sessionKey = "agent:main:stop-external-run";
const announceRunId = "announce:v1:stop-external-run";
const queuedText = "Run this after the current turn.";
const queuedReply = "The queued message ran next.";

function longExecCall() {
  const item = {
    type: "function_call",
    id: "fc_long_exec",
    call_id: "call_long_exec",
    name: "exec",
    arguments: JSON.stringify({ command: "sleep 120", host: "gateway", yieldMs: 120000 }),
  };
  return [
    { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: item.arguments,
    },
    {
      type: "response.function_call_arguments.done",
      output_index: 0,
      item_id: item.id,
      arguments: item.arguments,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "response_long_exec",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
}

async function startProvider() {
  const bodies: string[] = [];
  const reserved = await reserveTestPortListener({
    offsets: [0],
    createListener: () =>
      createServer((request, response) => {
        void text(request).then((body) => {
          if (request.method !== "POST" || request.url !== "/v1/responses") {
            response.writeHead(404).end();
            return;
          }
          bodies.push(body);
          if (bodies.length === 1) {
            writeOpenAiResponsesSse(response, longExecCall());
            return;
          }
          writeOpenAiResponsesText(response, {
            text: queuedReply,
            messageId: "msg_queued_" + bodies.length,
            responseId: "response_queued_" + bodies.length,
          });
        });
      }),
  });
  return {
    port: reserved.claim.port,
    bodies,
    close: () =>
      runQaGatewayFixture(
        async () => {
          reserved.listener.closeAllConnections();
          await reserved.releaseListener();
        },
        () => reserved.claim.release(),
      ),
  };
}

function observe(page: Page) {
  const frames: GatewayFrame[] = [];
  const requestIds = new Set<string>();
  const methods = new Set(["chat.send", "chat.abort", "sessions.abort"]);
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      const frame: GatewayFrame = JSON.parse(String(payload));
      if (frame.type === "req" && methods.has(frame.method)) {
        requestIds.add(frame.id);
        frames.push(frame);
      }
    });
    socket.on("framereceived", ({ payload }) => {
      const frame: GatewayFrame = JSON.parse(String(payload));
      if (
        (frame.type === "res" && requestIds.has(frame.id)) ||
        (frame.type === "event" &&
          frame.event === "chat" &&
          record(frame.payload)?.sessionKey === sessionKey)
      ) {
        frames.push(frame);
      }
    });
  });
  const requests = (method: string) =>
    frames.flatMap((frame) => (frame.type === "req" && frame.method === method ? [frame] : []));
  const response = (id: string) => frames.find((frame) => frame.type === "res" && frame.id === id);
  const chatStates = (runId: unknown) =>
    frames.flatMap((frame) =>
      frame.type === "event" && record(frame.payload)?.runId === runId
        ? [String(record(frame.payload)?.state)]
        : [],
    );
  return { requests, response, chatStates };
}

let instance: OpenClawTestInstance;
let provider: Awaited<ReturnType<typeof startProvider>>;
const { resources, getClient } = createChatGatewayFixture(() => instance);

async function pendingInputs(runId: unknown) {
  const history = record(
    await getClient().request("chat.history", { sessionKey, inputRunIds: [runId] }),
  );
  return record(history?.pendingInputs);
}

const suite = createControlUiE2eSuite({
  name: "Composer Stop reaches a run another source started through a real Gateway",
  startServerBeforeBrowser: true,
  resources,
  async startServer() {
    provider = await startProvider();
    const server = await startChatGatewayServer(
      () => createBackgroundWorkInstance(provider.port),
      [() => provider.close()],
    );
    instance = server.instance;
    return server;
  },
});

suite.define(() => {
  it(
    "stops the active announce run and holds the queued message until Resume",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            const wire = observe(page);
            await getClient().request("sessions.create", {
              key: sessionKey,
              agentId: "main",
              label: "Stop external run",
              toolOverrides: { webSearch: true },
            });
            await pairFixture(page, instance);
            await page.goto(controlUiSessionUrl(suite.server.baseUrl, sessionKey));
            await waitForControlUiGatewayReady(page);
            const { pane, composer, stop } = chatControls(page);
            await composer.waitFor();
            await assertServedUi(page, suite.server.baseUrl);

            await getClient().request("agent", {
              agentId: "main",
              sessionKey,
              message: "A helper finished; summarize its result.",
              idempotencyKey: announceRunId,
            });
            await expect.poll(() => provider.bodies.length).toBe(1);
            await stop.waitFor();

            await getClient().request("sessions.patch", {
              key: sessionKey,
              toolOverrides: { webSearch: false },
            });
            await composer.fill(queuedText);
            await composer.press("Enter");
            await expect.poll(() => wire.requests("chat.send").length).toBe(1);
            const sent = wire.requests("chat.send")[0]!;
            const queuedRunId = sent.type === "req" ? record(sent.params)?.idempotencyKey : null;
            await expect.poll(() => wire.response(sent.id)).toMatchObject({ ok: true });
            await expect.poll(() => pendingInputs(queuedRunId)).toMatchObject({ total: 1 });
            await page.reload();
            await waitForControlUiGatewayReady(page);
            await stop.waitFor();

            await stop.click();
            const aborts = () => [
              ...wire.requests("chat.abort"),
              ...wire.requests("sessions.abort"),
            ];
            await expect.poll(() => aborts().length).toBe(1);
            const abort = aborts()[0]!;
            expect(abort.method).toBe("sessions.abort");
            expect(abort.params).toEqual({
              key: sessionKey,
              userInitiated: true,
              pauseQueued: true,
            });
            await expect
              .poll(() => wire.response(abort.id))
              .toMatchObject({
                ok: true,
                payload: { status: "aborted", abortedRunId: announceRunId, queuePaused: true },
              });

            await expect.poll(() => wire.chatStates(announceRunId)).toContain("aborted");
            const queue = pane.locator(".chat-queue");
            await queue.getByText("Queue paused", { exact: true }).waitFor();
            expect(await pendingInputs(queuedRunId)).toMatchObject({
              total: 1,
              queuedCount: 1,
              items: [{ runId: queuedRunId, queued: true, paused: true }],
            });
            expect(provider.bodies).toHaveLength(1);
            await queue.getByRole("button", { name: "Resume", exact: true }).click();
            await pane.getByRole("paragraph").filter({ hasText: queuedReply }).first().waitFor();
            expect(provider.bodies).toHaveLength(2);
            expect(provider.bodies[1]).toContain(queuedText);
          }),
      }),
    120000,
  );
});
