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
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway } from "./chat-real-gateway.test-support.ts";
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

/** Only the model is scripted: the first turn starts a real long exec, later turns reply. */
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

/** Observe actual frames; never replace WebSocket or route responses. */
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
let client: Awaited<ReturnType<typeof connectChatGateway>>;

async function queuedInputCount(runId: unknown) {
  const history = record(
    await client.request("chat.history", { sessionKey, inputRunIds: [runId] }),
  );
  return record(history?.pendingInputs)?.queuedCount ?? 0;
}

const suite = createControlUiE2eSuite({
  name: "Composer Stop reaches a run another source started through a real Gateway",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) {
      client = await connectChatGateway(instance, signal);
    },
    async close() {
      await client?.stopAndWait();
    },
  },
  async startServer() {
    provider = await startProvider();
    const close = () =>
      runQaGatewayFixture(
        () => instance?.cleanup(),
        () => provider.close(),
      );
    try {
      instance = await createBackgroundWorkInstance(provider.port);
      await instance.startGateway();
      return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close };
    } catch (error) {
      return runQaGatewayFixture(async (): Promise<never> => {
        throw error;
      }, close);
    }
  },
});

suite.define(() => {
  it(
    "stops the active announce run and keeps the queued message to run next",
    (test) =>
      suite.runScenario(test, {
        retainedState: () => instance.stateDir,
        run: () =>
          suite.withPage(createControlUiE2eContextOptions(), async ({ page }) => {
            const wire = observe(page);
            // A changed tool fingerprint makes the running turn reject steering, so the
            // browser's message becomes a queued follow-up.
            await client.request("sessions.create", {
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

            // Another Gateway client starts the turn, as a completion announce does.
            await client.request("agent", {
              agentId: "main",
              sessionKey,
              message: "A helper finished; summarize its result.",
              idempotencyKey: announceRunId,
            });
            await expect.poll(() => provider.bodies.length).toBe(1);
            await stop.waitFor();

            await client.request("sessions.patch", {
              key: sessionKey,
              toolOverrides: { webSearch: false },
            });
            await composer.fill(queuedText);
            await composer.press("Enter");
            await expect.poll(() => wire.requests("chat.send").length).toBe(1);
            const sent = wire.requests("chat.send")[0]!;
            const queuedRunId = sent.type === "req" ? record(sent.params)?.idempotencyKey : null;
            await expect.poll(() => wire.response(sent.id)).toMatchObject({ ok: true });
            await expect.poll(() => queuedInputCount(queuedRunId)).toBe(1);
            // A fresh page adopts the session's in-flight run from history, as after the
            // reconnect in the reported incident.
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
            // The composer Stops the exact run it shows: chat.abort names that run, whatever
            // source started it, and leaves the queued follow-up in place.
            expect(abort).toMatchObject({
              method: "chat.abort",
              params: { sessionKey, runId: announceRunId },
            });
            await expect
              .poll(() => wire.response(abort.id))
              .toMatchObject({
                ok: true,
                payload: { aborted: true, runIds: [announceRunId] },
              });

            // The announce run ends; the preserved follow-up then starts the next turn.
            await expect.poll(() => wire.chatStates(announceRunId)).toContain("aborted");
            await pane.getByRole("paragraph").filter({ hasText: queuedReply }).first().waitFor();
            expect(provider.bodies).toHaveLength(2);
            expect(provider.bodies[1]).toContain(queuedText);
          }),
      }),
    120000,
  );
});
