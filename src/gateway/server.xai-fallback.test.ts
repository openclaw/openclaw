import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi, type TestContext } from "vitest";
import type { ChatEvent } from "../../packages/gateway-protocol/src/index.js";
import { createChatDisplay } from "../../test/helpers/gateway/chat-display-replay.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { loadPreparedModelRuntimeSnapshot } from "../agents/prepared-model-runtime.js";
import { clearRuntimeConfigSnapshot, loadConfig } from "../config/config.js";
import * as backoff from "../infra/backoff.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { readModelFallbackNotice } from "../shared/model-fallback-notice.js";
import { captureEnv, setTestEnvValue } from "../test-utils/env.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createTrackedProvider } from "./test-helpers.tracked-provider.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

const primaryModel = "grok-4.6";
const fallbackModel = "fallback-proof";
const marker = "XAI_FALLBACK_REPLY";
const prefix = "The answer is";
const continuation = "The answer is 42.";
const tokenGenerationError = "Internal error during token generation";
const authError = `Incorrect API key provided. ${tokenGenerationError}`;
const rejections = new Map<
  string,
  {
    status?: number;
    code?: string;
    type?: string;
    message: string;
    reason: "auth" | "billing" | "rate_limit" | "server_error";
  }
>([
  ...[400, 401, 403, 404, 410, 422].map(
    (status) => [`auth-${status}`, { status, message: authError, reason: "auth" }] as const,
  ),
  ["auth-code", { code: "credential_rejected", message: authError, reason: "auth" }],
  ["auth-type", { type: "upstream_error", message: authError, reason: "auth" }],
  ["auth-text", { message: authError, reason: "auth" }],
  [
    "token-generation-event",
    { type: "error", message: tokenGenerationError, reason: "server_error" },
  ],
  ["auth-event", { type: "error", message: authError, reason: "auth" }],
  [
    "billing",
    {
      status: 403,
      message: `You have run out of credits. ${tokenGenerationError}`,
      reason: "billing",
    },
  ],
  [
    "rate-limit",
    {
      status: 403,
      message: `Rate limit exceeded. ${tokenGenerationError}`,
      reason: "rate_limit",
    },
  ],
]);
const scenarios = [
  "fallback",
  "continuation",
  "visible-fallback",
  "no-fallback",
  "exhausted",
  ...rejections.keys(),
] as const;
const encodeEvent = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const responseMessage = (id: string, text: string) => ({
  type: "message",
  id,
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text, annotations: [] }],
});

function isAssistantReply(message: Record<string, unknown>): boolean {
  return message.role === "assistant" && !readModelFallbackNotice(message);
}

function messageText(message: unknown): string {
  if (!isRecord(message)) {
    return "";
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  if (!Array.isArray(message.content)) {
    return "";
  }
  return message.content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function withFallbackState(run: (state: OpenClawTestState, signal: AbortSignal) => Promise<void>) {
  return ({ signal, onTestFinished }: TestContext) => {
    const acquisition = createOpenClawTestState({
      prefix: "openclaw-xai-fallback-",
      layout: "state-only",
      applyEnv: false,
    });
    const work = acquisition.then((state) => run(state, signal));
    onTestFinished(async () => {
      await work.catch(() => undefined);
      vi.restoreAllMocks();
      const state = await acquisition.catch(() => undefined);
      await state?.cleanup();
    });
    return work;
  };
}

it(
  "chat.send preserves xAI rejection priority and recovers statusless failures",
  {
    timeout: 180_000,
  },
  withFallbackState(async (fixture, signal) => {
    const { root, stateDir: state, workspaceDir: workspace, configPath } = fixture;
    vi.spyOn(backoff, "sleepWithAbort").mockImplementation(async (_, sig) => sig?.throwIfAborted());
    for (const name of scenarios) {
      const agentDir = path.join(state, "agents", name, "agent");
      await fs.mkdir(agentDir, { recursive: true });
      await fs.writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ retry: { provider: { maxRetries: 1 } } }),
      );
    }
    const env = {
      OPENCLAW_STATE_DIR: state,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_SKIP_CHANNELS: "1",
      OPENCLAW_SKIP_GMAIL_WATCHER: "1",
      OPENCLAW_SKIP_CRON: "1",
      OPENCLAW_SKIP_CANVAS_HOST: "1",
      OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
      OPENCLAW_SKIP_PROVIDERS: "1",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("dist/extensions"),
    };
    const snapshot = captureEnv(Object.keys(env));
    for (const [key, value] of Object.entries(env)) {
      setTestEnvValue(key, value);
    }
    let scenario = "fallback";
    let requests: string[] = [];
    const events: ChatEvent[] = [];
    let activeDisplay: Awaited<ReturnType<typeof createChatDisplay>> | undefined;
    let firstResponse: { entered: () => void; release: Promise<void> } | undefined;
    const terminalEvents = new Map<string, (event: ChatEvent) => void>();
    const lastPublishedMessages = new Map<string, unknown>();
    const fallbackEvents: unknown[] = [];
    const provider = createTrackedProvider(
      async (body, response, request) => {
        if (request.method === "GET" && request.url === "/v1/models") {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ data: [{ id: primaryModel }, { id: fallbackModel }] }));
          return;
        }
        expect(request.method).toBe("POST");
        expect(request.url).toBe("/v1/responses");
        const payload: { model: string } = JSON.parse(body);
        requests.push(payload.model);
        const held = firstResponse;
        if (requests.length === 1 && held) {
          held.entered();
          await withinTest(held.release, signal);
        }
        const rejection = rejections.get(scenario);
        if (payload.model === primaryModel && rejection && rejection.type !== "error") {
          const error = {
            message: rejection.message,
            code: rejection.code,
            type: rejection.type,
          };
          if (rejection.status !== undefined) {
            response.writeHead(rejection.status, { "content-type": "application/json" });
            response.end(JSON.stringify({ error }));
          } else {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end(encodeEvent({ error }));
          }
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const writeEvent = (type: string, data: Record<string, unknown>) =>
          response.write(encodeEvent({ type, ...data }));
        const recovered = scenario === "continuation" && requests.length === 2;
        if ((payload.model === primaryModel && !recovered) || scenario === "exhausted") {
          const item = responseMessage(`failed-${requests.length}`, prefix);
          if (scenario !== "fallback") {
            writeEvent("response.output_item.added", {
              output_index: 0,
              item: { ...item, status: "in_progress", content: [] },
            });
            writeEvent("response.output_text.delta", {
              output_index: 0,
              item_id: item.id,
              content_index: 0,
              delta: prefix,
            });
            writeEvent("response.output_item.done", { output_index: 0, item });
          }
          response.end(
            encodeEvent(
              rejection?.type === "error"
                ? {
                    type: "error",
                    code: null,
                    sequence_number: 2,
                    message: rejection.message,
                  }
                : {
                    type: "response.failed",
                    response: {
                      id: `failure-${requests.length}`,
                      status: "failed",
                      error: { code: null, message: tokenGenerationError },
                      output: scenario === "fallback" ? [] : [item],
                      usage: { input_tokens: 21, output_tokens: 4, total_tokens: 25 },
                    },
                  },
            ),
          );
          return;
        }
        const message = responseMessage("fallback", recovered ? continuation : marker);
        response.end(
          [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: { ...message, status: "in_progress", content: [] },
            },
            { type: "response.output_item.done", output_index: 0, item: message },
            {
              type: "response.completed",
              response: {
                id: "fallback-response",
                status: "completed",
                output: [message],
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
              },
            },
          ]
            .map(encodeEvent)
            .join(""),
        );
      },
      { signal },
    );
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const baseUrl = await provider.listen();
      gateway = await startGatewayWithClient({
        cfg: {
          agents: {
            ownership: "explicit",
            defaults: {
              workspace,
              skipBootstrap: true,
              systemAgent: { agentId: "fallback" },
            },
            entries: Object.fromEntries(
              scenarios.map((name) => [
                name,
                {
                  model: {
                    primary: `xai/${primaryModel}`,
                    fallbacks: name === "no-fallback" ? [] : [`openai/${fallbackModel}`],
                  },
                },
              ]),
            ),
          },
          models: {
            mode: "replace",
            providers: {
              xai: {
                baseUrl,
                apiKey: "test",
                api: "openai-responses",
                models: [buildOpenAiResponsesTestModel(primaryModel, 128_000, 256)],
              },
              openai: {
                baseUrl,
                apiKey: "test",
                api: "openai-responses",
                models: [buildOpenAiResponsesTestModel(fallbackModel, 128_000, 256)],
              },
            },
          },
          plugins: {
            allow: ["xai", "openai"],
            slots: { memory: "none" },
            entries: { xai: { enabled: true }, openai: { enabled: true } },
          },
          logging: { file: path.join(root, "gateway.log") },
        },
        configPath,
        token: "xai-fallback-test",
        onEvent: (event) => {
          if (event.event === "chat") {
            const chatEvent = event.payload as ChatEvent;
            events.push(chatEvent);
            activeDisplay?.consume({ event: "chat", payload: chatEvent });
            terminalEvents.get(chatEvent.runId)?.(chatEvent);
          }
          if (event.event === "session.message" || event.event === "sessions.changed") {
            activeDisplay?.consume({ event: event.event, payload: event.payload });
          }
          if (
            event.event === "session.message" &&
            isRecord(event.payload) &&
            typeof event.payload.sessionKey === "string" &&
            isRecord(event.payload.message) &&
            isAssistantReply(event.payload.message)
          ) {
            lastPublishedMessages.set(event.payload.sessionKey, event.payload.message);
          }
          if (
            event.event === "agent" &&
            isRecord(event.payload) &&
            isRecord(event.payload.data) &&
            event.payload.data.phase === "fallback"
          ) {
            fallbackEvents.push(event.payload);
          }
        },
      });
      const installed = getActivePluginRegistry()?.providers.find(
        (entry) => entry.provider.id === "xai",
      );
      expect(installed?.pluginId).toBe("xai");
      expect(typeof installed?.provider.classifyFailoverReason).toBe("function");
      const cfg = loadConfig();
      for (const agentId of scenarios) {
        const owner = await loadPreparedModelRuntimeSnapshot({
          config: cfg,
          agentId,
          agentDir: path.join(state, "agents", agentId, "agent"),
        });
        await owner.loadFullModelCatalog?.({ refresh: true, wait: true });
      }
      for (const selected of scenarios) {
        scenario = selected;
        const check = (actual: unknown) => expect.soft(actual, scenario);
        requests = [];
        const rejection = rejections.get(scenario);
        const sessionKey = `agent:${scenario}:xai-fallback`;
        await gateway.client.request("sessions.messages.subscribe", { key: sessionKey });
        const expectedRunId = `xai-${scenario}`;
        const earlyHistory = Promise.withResolvers<unknown[]>();
        const providerEntered = Promise.withResolvers<void>();
        const releaseProvider = Promise.withResolvers<void>();
        const client = gateway.client;
        const displayConsumer =
          scenario === "no-fallback" || scenario === "exhausted"
            ? await createChatDisplay(sessionKey, expectedRunId, async (params, options) => {
                try {
                  const result = await client.request<{ messages: unknown[] }>(
                    "chat.history",
                    params,
                    options,
                  );
                  earlyHistory.resolve(result.messages);
                  return result;
                } catch (error) {
                  earlyHistory.reject(error);
                  throw error;
                }
              })
            : undefined;
        activeDisplay = displayConsumer;
        firstResponse = displayConsumer
          ? { entered: providerEntered.resolve, release: releaseProvider.promise }
          : undefined;
        try {
          const pending = Promise.all([
            gateway.client.request<{ runId: string }>("chat.send", {
              sessionKey,
              message: "Reply with the marker.",
              deliver: false,
              idempotencyKey: expectedRunId,
            }),
            displayConsumer ? earlyHistory.promise : Promise.resolve([]),
            displayConsumer ? providerEntered.promise : Promise.resolve(),
          ]);
          const [started, early] = await withinTest(
            displayConsumer ? displayConsumer.waitFor(pending) : pending,
            signal,
          );
          expect(started.runId).toBe(expectedRunId);
          if (displayConsumer) {
            expect(
              early.some(
                (message) =>
                  isRecord(message) &&
                  message.role === "user" &&
                  messageText(message).includes("Reply with the marker."),
              ),
            ).toBe(true);
            expect(
              early.some((message) => isRecord(message) && readModelFallbackNotice(message)),
            ).toBe(false);
            const initial = await displayConsumer.settleHistory();
            expect(
              initial.chatMessages.some(
                (message) =>
                  isRecord(message) &&
                  message.role === "user" &&
                  messageText(message).includes("Reply with the marker."),
              ),
            ).toBe(true);
            expect(
              initial.chatMessages.some(
                (message) => isRecord(message) && readModelFallbackNotice(message),
              ),
            ).toBe(false);
            releaseProvider.resolve();
          }
          const terminalReceived = createDeferred();
          const receiveTerminal = (event: ChatEvent) => {
            if (
              event.sessionKey === sessionKey &&
              ((event.state === "final" && event.stopReason === "stop") || event.state === "error")
            ) {
              terminalReceived.resolve();
            }
          };
          terminalEvents.set(started.runId, receiveTerminal);
          for (const event of events) {
            if (event.runId === started.runId) {
              receiveTerminal(event);
            }
          }
          const completed = await gateway.client.request<{
            status: string;
            error?: string;
            terminalReply?: { text?: string };
          }>(
            "agent.wait",
            {
              runId: started.runId,
              timeoutMs: 60_000,
            },
            { timeoutMs: 65_000 },
          );
          expect(completed.status, scenario).not.toBe("timeout");
          await withinTest(terminalReceived.promise, signal);
          terminalEvents.delete(started.runId);
          const history = await gateway.client.request<{
            messages: Array<{ role: string; content: unknown; stopReason?: string }>;
          }>("chat.history", { sessionKey, limit: 20 });
          const assistant = history.messages.findLast(isAssistantReply);
          const runEvents = events.filter((event) => event.runId === started.runId);
          check(requests[0]).toBe(primaryModel);
          check(requests.filter((requested) => requested === primaryModel)).toHaveLength(
            rejection && rejection.reason !== "rate_limit" && rejection.reason !== "server_error"
              ? 1
              : 2,
          );
          const terminal = runEvents
            .filter((event) => event.state === "final")
            .filter((event) => event.stopReason === "stop");
          if (rejection || ["fallback", "continuation", "visible-fallback"].includes(scenario)) {
            const expected = scenario === "continuation" ? continuation : marker;
            if (scenario === "continuation") {
              check(requests).not.toContain(fallbackModel);
            } else {
              check(requests).toContain(fallbackModel);
            }
            check(completed.status).toBe("ok");
            check(assistant?.stopReason).toBe("stop");
            check(messageText(assistant)).toBe(expected);
            check(completed.terminalReply?.text).toBe(expected);
            check(terminal).toHaveLength(1);
            check(messageText(terminal[0]?.message)).toBe(expected);
            if (rejection) {
              check(fallbackEvents).toContainEqual(
                expect.objectContaining({
                  runId: started.runId,
                  data: expect.objectContaining({
                    attempts: expect.arrayContaining([
                      expect.objectContaining({
                        provider: "xai",
                        model: primaryModel,
                        reason: rejection.reason,
                        ...(rejection.status === undefined ? {} : { status: rejection.status }),
                      }),
                    ]),
                  }),
                }),
              );
            }
          } else {
            check(completed.status).toBe("error");
            check(messageText(assistant)).toBe(prefix);
            check(messageText(lastPublishedMessages.get(sessionKey))).toBe(prefix);
            if (!displayConsumer) {
              throw new Error("Missing live display fixture");
            }
            const display = await withinTest(displayConsumer.settled(), signal);
            check(display.chatRunId).toBeNull();
            check(display.chatStream).toBeNull();
            check(display.chatStreamSegments).toEqual([]);
            check(
              display.chatMessages
                .filter(isRecord)
                .filter((message) => message.role === "assistant")
                .map(messageText),
            ).toEqual(
              history.messages.filter((message) => message.role === "assistant").map(messageText),
            );
            for (const messages of [history.messages, display.chatMessages]) {
              const switches = messages
                .map(readModelFallbackNotice)
                .filter((notice) => notice !== undefined);
              expect(switches).toEqual(
                scenario === "exhausted"
                  ? [
                      expect.objectContaining({
                        runId: started.runId,
                        fromModel: `xai/${primaryModel}`,
                        toModel: `openai/${fallbackModel}`,
                        reason: "server_error",
                      }),
                    ]
                  : [],
              );
            }
            if (scenario === "no-fallback") {
              check(requests).not.toContain(fallbackModel);
            } else {
              check(requests).toContain(fallbackModel);
            }
          }
        } finally {
          earlyHistory.resolve([]);
          releaseProvider.resolve();
          firstResponse = undefined;
          activeDisplay = undefined;
          await displayConsumer?.close();
        }
      }
    } finally {
      try {
        if (gateway) {
          try {
            await disconnectGatewayClient(gateway.client);
          } finally {
            await gateway.server.close();
          }
        }
      } finally {
        try {
          await provider.close();
        } finally {
          snapshot.restore();
          clearRuntimeConfigSnapshot();
        }
      }
    }
  }),
);
