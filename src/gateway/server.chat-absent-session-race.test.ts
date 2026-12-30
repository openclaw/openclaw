import { createServer } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  loadExactSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import * as chatRequest from "./server-methods/chat-send-request.js";
import { createProductState, productModelConfig } from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "runs every concurrent first message for a session that does not exist yet",
  () => runConcurrentFirstMessages(false),
  120_000,
);

it(
  "adopts a concurrent first message while the second send is normalizing",
  () => runConcurrentFirstMessages(true),
  120_000,
);

async function runConcurrentFirstMessages(orderCreation: boolean) {
  const scenario = orderCreation ? "ordered-absent-session-race" : "absent-session-race";
  const state = await createProductState(scenario);
  const sessionKey = `agent:main:${scenario}`;
  const runIds = [`${scenario}-first`, `${scenario}-second`];
  const firstRequest = createDeferred<void>();
  let requests = 0;
  const providerServer = createServer((request, response) => {
    void (async () => {
      await readRequestText(request);
      requests += 1;
      firstRequest.resolve();
      writeOpenAiResponsesText(response, {
        text: `Reply ${requests}.`,
        messageId: `race-message-${requests}`,
        responseId: `race-response-${requests}`,
      });
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  const terminals = new Map(runIds.map((runId) => [runId, createDeferred<string>()]));
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  cleanup.defer(() => closeProvider(providerServer));
  const provider = buildMockOpenAiResponsesProvider(
    await listenProvider(providerServer),
    "absent-race",
  );
  const modelConfig = productModelConfig(state.workspaceDir, provider);
  const cfg = {
    cron: { enabled: false },
    agents: { defaults: modelConfig.defaults },
    models: modelConfig.models,
    messages: { queue: { mode: "followup" } },
    plugins: { slots: { memory: "none" } },
    tools: { profile: "minimal" },
    gateway: { auth: { mode: "token", token: "absent-race-test" } },
  } satisfies OpenClawConfig;
  const gateway = await startGatewayWithClient({
    cfg,
    configPath: state.configPath,
    token: "absent-race-test",
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: (event) => {
      const payload = event.payload;
      if (event.event !== "chat" || !isRecord(payload) || typeof payload.runId !== "string") {
        return;
      }
      if (payload.state === "final" || payload.state === "error" || payload.state === "aborted") {
        terminals.get(payload.runId)?.resolve(payload.state);
      }
    },
  });
  cleanup.defer(async () => {
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "absent session race test cleanup" });
  });
  expect(loadExactSessionEntryReadOnly({ sessionKey })?.entry).toBeUndefined();
  const client = gateway.client;
  if (orderCreation) {
    const secondStarted = createDeferred<void>();
    const normalize = chatRequest.normalizeChatSendRequest;
    const spy = vi
      .spyOn(chatRequest, "normalizeChatSendRequest")
      .mockImplementation(async (input) => {
        const normalized = await normalize(input);
        if (input.params.idempotencyKey === runIds[0]) {
          await secondStarted.promise;
        } else if (input.params.idempotencyKey === runIds[1]) {
          secondStarted.resolve();
          await firstRequest.promise;
        }
        return normalized;
      });
    cleanup.defer(() => {
      spy.mockRestore();
    });
  }
  const acks = await Promise.all(
    runIds.map((runId, index) =>
      client.request("chat.send", {
        sessionKey,
        message: `Concurrent first message ${index + 1}.`,
        idempotencyKey: runId,
      }),
    ),
  );
  expect(acks).toEqual(runIds.map((runId) => expect.objectContaining({ runId })));
  const outcomes = await Promise.all(runIds.map((runId) => terminals.get(runId)!.promise));
  expect(outcomes).toEqual(["final", "final"]);
  expect(requests).toBe(2);
  const sessionId = loadExactSessionEntryReadOnly({ sessionKey })?.entry.sessionId;
  expect(sessionId).toBeDefined();
  const messages = (
    await loadTranscriptEvents({ sessionKey, sessionId: sessionId!, agentId: "main" })
  )
    .map((event) => (isRecord(event) && isRecord(event.message) ? event.message : undefined))
    .filter((message) => message?.role === "user" || message?.role === "assistant");
  expect(messages.filter((message) => message?.role === "user")).toHaveLength(2);
  expect(messages.filter((message) => message?.role === "assistant")).toHaveLength(2);
}
