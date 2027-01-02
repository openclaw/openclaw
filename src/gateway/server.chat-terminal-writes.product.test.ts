import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { settlesWithin } from "../shared/settle-within.js";
import { runOpenClawAgentWorkerWrite } from "../state/openclaw-agent-write-admission.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import * as transcriptBackfill from "./session-row-transcript-backfill.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "stops a streaming reply and finishes the next chat while the database queue stays busy",
  { timeout: 90_000 },
  async ({ signal }) => {
    const state = await createProductState("chat-terminal-writes");
    const sessionKey = "agent:main:terminal-writes";
    const streaming = createDeferred();
    const streamClosed = createDeferred();
    const successorStarted = createDeferred<number>();
    const successorFinished = createDeferred<string>();
    const errors: unknown[] = [];
    const providerServer = productProvider(errors, async (body, response) => {
      if (body.includes("Stop this streaming reply.") && !body.includes("Continue after Stop.")) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          'data: {"type":"response.output_text.delta","item_id":"stopped","output_index":0,"content_index":0,"delta":"Still working."}\n\n',
        );
        response.once("close", () => streamClosed.resolve());
        streaming.resolve();
      } else {
        if (body.includes("Continue after Stop.")) {
          successorStarted.resolve(performance.now());
        }
        writeOpenAiResponsesText(response, {
          text: "Follow-up finished.",
          messageId: "successor-message",
          responseId: "successor-response",
        });
      }
    });
    const pressureScope = new AsyncResource("TerminalWriteTestPressure");
    const pendingWriters = new Set<Promise<void>>();
    let pressureRunning = false;
    let pressureStarted = false;
    let reservations = 0;
    const reserve = () =>
      pressureScope.runInAsyncScope(() => {
        const reservation = runOpenClawAgentWorkerWrite({ agentId: "main" }, async () => {
          if (pressureRunning) {
            reservations += 1;
            reserve();
            await delay(15);
          }
        });
        pendingWriters.add(reservation);
        const settled = () => pendingWriters.delete(reservation);
        void reservation.then(settled, (error: unknown) => {
          errors.push(error);
          settled();
        });
      });
    const activity = transcriptBackfill.readVisibleSessionActivityAt;
    using _ = vi
      .spyOn(transcriptBackfill, "readVisibleSessionActivityAt")
      .mockImplementation((params) => {
        if (params.sessionKey === sessionKey && !pressureStarted) {
          pressureStarted = true;
          pressureRunning = true;
          reserve();
        }
        return activity(params);
      });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(
        await listenProvider(providerServer),
        "terminal-writes",
      );
      const model = productModelConfig(state.workspaceDir, provider);
      gateway = await startGatewayWithClient({
        cfg: {
          agents: { defaults: { ...model.defaults, utilityModel: "", sandbox: { mode: "off" } } },
          models: model.models,
          plugins: { enabled: false, slots: { memory: "none" } },
          tools: { profile: "minimal" },
          gateway: { auth: { mode: "token", token: "synthetic-terminal-writes" } },
        },
        configPath: state.configPath,
        token: "synthetic-terminal-writes",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        onEvent({ event, payload }) {
          const chat = payload as { runId?: string; state?: string } | undefined;
          if (
            event === "chat" &&
            chat?.runId === "chat-after-stop" &&
            (chat.state === "final" || chat.state === "aborted" || chat.state === "error")
          ) {
            successorFinished.resolve(chat.state);
          }
        },
      });
      await gateway.server.startupSettled;
      const { client } = gateway;
      await client.request("chat.send", {
        sessionKey,
        message: "Stop this streaming reply.",
        idempotencyKey: "chat-to-stop",
      });
      await withinTest(streaming.promise, signal);
      const stopSent = performance.now();
      const stop = client.request("sessions.abort", { key: sessionKey });
      void stop.catch(() => {});
      await withinTest(streamClosed.promise, signal);
      await client.request("chat.send", {
        sessionKey,
        message: "Continue after Stop.",
        idempotencyKey: "chat-after-stop",
        queueMode: "followup",
      });
      expect(await settlesWithin(successorStarted.promise, 12_000)).toBe(true);
      expect((await successorStarted.promise) - stopSent).toBeLessThan(15_000);
      expect(reservations).toBeGreaterThan(1);
      expect(await withinTest(stop, signal)).toMatchObject({ ok: true, status: "aborted" });
      expect(await withinTest(successorFinished.promise, signal)).toBe("final");
      expect(
        await client.request("agent.wait", { runId: "chat-after-stop", timeoutMs: 10_000 }),
      ).toMatchObject({ status: "ok" });
      pressureRunning = false;
      expect(errors).toEqual([]);
    } finally {
      pressureRunning = false;
      await Promise.allSettled(pendingWriters);
      pressureScope.emitDestroy();
      try {
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "terminal write proof complete" });
        }
      } finally {
        await closeProvider(providerServer);
        await state.cleanup();
      }
    }
  },
);

const PARTIAL = "Example Noodles ordered the most and it is still";
const cases = ["followup", "collect"].flatMap((queueMode) =>
  [false, true].map((incognito) => ({ queueMode, incognito })),
);

it(
  "keeps the text of a stopped reply once when its message waited in the queue",
  { timeout: 120_000 },
  async () => {
    await using cleanup = new AsyncDisposableStack();
    const state = await createProductState("chat-stop-queued");
    cleanup.defer(() => state.cleanup());
    const queued = createDeferred();
    const errors: unknown[] = [];
    const provider = productProvider(errors, async (body, response) => {
      if (!body.includes("Which customer ordered most?")) {
        await queued.promise;
        writeOpenAiResponsesText(response, {
          text: "Hello.",
          messageId: "first-message",
          responseId: "first-response",
        });
        return;
      }
      const item = { type: "message", id: "partial", role: "assistant", content: [] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [
        { type: "response.output_item.added", output_index: 0, item },
        {
          type: "response.output_text.delta",
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: PARTIAL,
        },
      ]) {
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    });
    cleanup.defer(() => closeProvider(provider));
    const model = productModelConfig(
      state.workspaceDir,
      buildMockOpenAiResponsesProvider(await listenProvider(provider), "stop-queued"),
    );
    const streamed = new Set<string>();
    const { client, server } = await startGatewayWithClient({
      cfg: {
        agents: {
          defaults: {
            ...model.defaults,
            maxConcurrent: cases.length,
            utilityModel: "",
            sandbox: { mode: "off" },
          },
        },
        models: model.models,
        plugins: { enabled: false, slots: { memory: "none" } },
        tools: { profile: "minimal" },
        gateway: { auth: { mode: "token", token: "synthetic-stop-queued" } },
      },
      configPath: state.configPath,
      token: "synthetic-stop-queued",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      onEvent({ event, payload }) {
        const { sessionKey } = (payload ?? {}) as { sessionKey?: string };
        if (event === "chat" && sessionKey && JSON.stringify(payload).includes(PARTIAL)) {
          streamed.add(sessionKey);
        }
      },
    });
    cleanup.defer(() => server.close({ reason: "stop queued proof complete" }));
    cleanup.defer(() => disconnectGatewayClient(client));
    await server.startupSettled;

    const chats = await Promise.all(
      cases.map(async ({ queueMode, incognito }) => {
        const { key } = await client.request<{ key: string }>("sessions.create", {
          agentId: "main",
          ...(incognito ? { incognito } : {}),
        });
        await client.request("sessions.messages.subscribe", { key });
        const send = (message: string, mode?: string) =>
          client.request("chat.send", {
            sessionKey: key,
            message,
            idempotencyKey: randomUUID(),
            ...(mode ? { queueMode: mode } : {}),
          });
        await send("Say hello.");
        await send("Which customer ordered most?", queueMode);
        if (queueMode === "collect") {
          await send("Reply in one sentence.", queueMode);
        }
        return key;
      }),
    );
    queued.resolve();
    await expect.poll(() => streamed.size, { timeout: 40_000 }).toBe(cases.length);

    const replies = async (sessionKey: string) => {
      const { messages } = await client.request<{ messages: Record<string, unknown>[] }>(
        "chat.history",
        { sessionKey },
      );
      return messages
        .filter(({ role }) => role === "assistant")
        .map(({ content, openclawAbort }) => ({
          partial: JSON.stringify(content).includes(PARTIAL),
          interrupted: Boolean(openclawAbort),
        }));
    };
    await Promise.all(
      chats.map(async (sessionKey) => {
        await client.request("chat.abort", { sessionKey });
        await expect
          .poll(() => replies(sessionKey), { timeout: 10_000 })
          .toEqual([
            { partial: false, interrupted: false },
            { partial: true, interrupted: true },
          ]);
      }),
    );
    expect(errors).toEqual([]);
  },
);
