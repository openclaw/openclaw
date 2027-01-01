import { randomUUID } from "node:crypto";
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

const admission = vi.hoisted(() => ({
  beforeChecks: async (_runId: string) => {},
  beforeRun: async (_runId: string) => {},
}));

vi.mock("./server-methods/chat-send-pre-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./server-methods/chat-send-pre-admission.js")>();
  return {
    ...actual,
    runChatSendPreAdmission: async (
      params: Parameters<typeof actual.runChatSendPreAdmission>[0],
    ) => {
      await admission.beforeChecks(params.session.clientRunId);
      return actual.runChatSendPreAdmission(params);
    },
  };
});
vi.mock("./server-methods/chat-send-interrupt-admission.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./server-methods/chat-send-interrupt-admission.js")>();
  return {
    ...actual,
    prepareChatSendInterruptAdmission: async (
      params: Parameters<typeof actual.prepareChatSendInterruptAdmission>[0],
    ) => {
      await admission.beforeRun(params.operator.runId);
      return actual.prepareChatSendInterruptAdmission(params);
    },
  };
});

it.each(["before either creates it", "while the first creates it", "while the second normalizes"])(
  "runs every concurrent first message for a new session %s",
  async (timing) => {
    const state = await createProductState("absent-session-race");
    const sessionKey = `agent:main:absent-session-race-${randomUUID()}`;
    const runIds: string[] = [randomUUID(), randomUUID()];
    const firstRequest = createDeferred();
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
    const entered = new Map(runIds.map((runId) => [runId, createDeferred()]));
    const [first, second] = runIds as [string, string];
    const overlapping = timing === "while the first creates it";
    admission.beforeChecks = async (runId) => {
      if (overlapping && runId === second) {
        await entered.get(first)!.promise;
      }
    };
    admission.beforeRun = async (runId) => {
      entered.get(runId)!.resolve();
      if (overlapping) {
        await (runId === first ? entered.get(second)! : terminals.get(first)!).promise;
      }
    };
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
    if (timing === "while the second normalizes") {
      const secondStarted = createDeferred();
      const normalize = chatRequest.normalizeChatSendRequest;
      const spy = vi
        .spyOn(chatRequest, "normalizeChatSendRequest")
        .mockImplementation(async (input) => {
          const normalized = await normalize(input);
          if (input.params.idempotencyKey === first) {
            await secondStarted.promise;
          } else if (input.params.idempotencyKey === second) {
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
  },
  120_000,
);
