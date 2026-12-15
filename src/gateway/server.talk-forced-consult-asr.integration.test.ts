import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { json } from "node:stream/consumers";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withTestTimeout } from "../../test/helpers/promise.js";
import { rawDataToString } from "../infra/ws.js";
import { extractTextFromChatContent } from "../shared/chat-content.js";
import { deleteTestEnvValue, setTestEnvValue } from "../test-utils/env.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createGatewayConfigPath,
  removeGatewayTempHome,
  resetGatewayTestState,
  setupGatewayTempHome,
} from "./gateway.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { acquireGatewayE2ePortBlock } from "./test-helpers.listener.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

type ProviderRequest = {
  input: Array<{ role?: string; content?: unknown }>;
};

type TalkToolCallEvent = {
  type: "toolCall";
  callId: string;
  name: string;
  args: unknown;
  forced?: boolean;
};

type ChatFinalEvent = {
  runId?: string;
  state?: string;
  message?: { content?: unknown };
};

async function waitForCondition<T>(
  read: () => T | undefined,
  label: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("gateway talk forced-consult ASR coordination", () => {
  afterEach(() => {
    resetGatewayTestState();
  });

  it("routes a same-input ASR rewrite to one agent consult and preserves a newer fallback across a late delivered consult", async () => {
    const { envSnapshot, tempHome, workspaceDir } = await setupGatewayTempHome({
      prefix: "talk-forced-consult-asr-",
    });
    deleteTestEnvValue("OPENCLAW_DISABLE_BUNDLED_PLUGINS");
    setTestEnvValue("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
    const portClaim = await acquireGatewayE2ePortBlock();
    const agentPrompts: string[] = [];
    let responseCounter = 0;

    const llmServer = createServer((req, res) => {
      void (async () => {
        if (req.method !== "POST" || req.url !== "/v1/responses") {
          res.writeHead(404).end();
          return;
        }
        const body = (await json(req)) as ProviderRequest;
        const userText = JSON.stringify(
          body.input.filter((item) => item.role === "user").at(-1) ?? "",
        );
        const isTitlePrompt = JSON.stringify(
          body.input.filter((item) => item.role === "developer" || item.role === "system"),
        ).includes("Generate a concise session title");
        responseCounter += 1;
        if (isTitlePrompt) {
          writeOpenAiResponsesText(res, {
            text: "Talk Session",
            messageId: `msg-title-${responseCounter}`,
            responseId: `resp-title-${responseCounter}`,
          });
          return;
        }
        agentPrompts.push(userText);
        const reply = userText.includes("46 halls")
          ? "The quarterly summary letter was received."
          : userText.includes("check billing")
            ? "Billing is current."
            : userText.includes("check status")
              ? "All systems operational."
              : "Unexpected consult prompt.";
        writeOpenAiResponsesText(res, {
          text: reply,
          messageId: `msg-consult-${responseCounter}`,
          responseId: `resp-consult-${responseCounter}`,
        });
      })();
    });

    const realtimeHttp = createServer();
    const realtimeWss = new WebSocketServer({ server: realtimeHttp, maxPayload: 1024 * 1024 });
    const realtimeConnected = createDeferred<WebSocket>();
    const realtimeClientMessages: Array<Record<string, unknown>> = [];
    realtimeWss.on("connection", (ws) => {
      realtimeConnected.resolve(ws);
      ws.on("message", (raw) => {
        const parsed = JSON.parse(rawDataToString(raw)) as Record<string, unknown>;
        realtimeClientMessages.push(parsed);
        if (parsed.type === "session.update" && realtimeClientMessages.length === 1) {
          ws.send(JSON.stringify({ type: "session.updated" }));
        }
      });
    });

    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    let relaySessionId: string | undefined;
    try {
      const llmBaseUrl = await listenProvider(llmServer);
      realtimeHttp.listen(0, "127.0.0.1");
      await once(realtimeHttp, "listening");
      const realtimePort = (realtimeHttp.address() as AddressInfo).port;
      const mockProvider = buildMockOpenAiResponsesProvider(llmBaseUrl);

      const talkEvents: Array<Record<string, unknown>> = [];
      const finalChatByRunId = new Map<string, string>();
      const relayReady = createDeferred<void>();

      const configPath = await createGatewayConfigPath(tempHome);
      gateway = await startGatewayWithClient({
        portClaim,
        configPath,
        token: "talk-forced-consult-asr-token",
        scopes: [
          "operator.admin",
          "operator.read",
          "operator.write",
          "operator.talk",
          "operator.sessions.write",
        ],
        cfg: {
          models: {
            mode: "merge",
            providers: {
              [mockProvider.providerId]: mockProvider.config,
            },
          },
          agents: {
            defaults: {
              workspace: workspaceDir,
              model: { primary: mockProvider.modelRef },
              models: {
                [mockProvider.modelRef]: {
                  params: { transport: "sse", openaiWsWarmup: false },
                },
              },
              skipBootstrap: true,
            },
          },
          plugins: {
            allow: ["openai"],
            entries: {
              openai: { enabled: true },
            },
          },
          talk: {
            realtime: {
              provider: "openai",
              consultRouting: "force-agent-consult",
              providers: {
                openai: {
                  apiKey: "test-realtime-key",
                  model: "gpt-realtime",
                  baseUrl: `ws://127.0.0.1:${realtimePort}`,
                },
              },
            },
          },
        },
        onEvent: (evt) => {
          if (evt.event === "talk.event" && evt.payload && typeof evt.payload === "object") {
            const payload = evt.payload as Record<string, unknown>;
            talkEvents.push(payload);
            if (payload.type === "ready") {
              relayReady.resolve();
            }
          }
          if (evt.event === "chat" && evt.payload && typeof evt.payload === "object") {
            const chat = evt.payload as ChatFinalEvent;
            if (chat.state === "final" && typeof chat.runId === "string") {
              const text = extractTextFromChatContent(chat.message?.content)?.trim() ?? "";
              finalChatByRunId.set(chat.runId, text);
            }
          }
        },
      });
      await gateway.server.startupSettled;

      const created = await gateway.client.request<{
        sessionId: string;
        relaySessionId: string;
      }>("talk.session.create", {
        mode: "realtime",
        transport: "gateway-relay",
        brain: "agent-consult",
        sessionKey: "main",
      });
      relaySessionId = created.relaySessionId;

      const realtimeWs = await withTestTimeout(
        realtimeConnected.promise,
        10_000,
        "loopback OpenAI realtime websocket",
      );
      await withTestTimeout(relayReady.promise, 10_000, "gateway talk ready event");

      const sendServerEvent = (event: Record<string, unknown>) =>
        realtimeWs.send(JSON.stringify(event));
      const emittedToolCalls = () =>
        talkEvents.filter((event): event is TalkToolCallEvent => event.type === "toolCall");

      const executeTalkConsult = async (call: TalkToolCallEvent) => {
        const started = await gateway!.client.request<{ runId: string }>("talk.client.toolCall", {
          sessionKey: "main",
          relaySessionId: relaySessionId!,
          callId: call.callId,
          name: call.name,
          args: call.args,
        });
        const waitRes = await gateway!.client.request<{ status: string; error?: string }>(
          "agent.wait",
          {
            runId: started.runId,
            timeoutMs: 15_000,
          },
        );
        expect(waitRes, JSON.stringify(waitRes)).toMatchObject({ status: "ok" });
        const replyText = await waitForCondition(
          () => finalChatByRunId.get(started.runId),
          `final chat reply for ${call.callId}`,
        );
        await gateway!.client.request("talk.session.submitToolResult", {
          sessionId: relaySessionId!,
          callId: call.callId,
          result: { result: replyText },
        });
        return replyText;
      };

      const rewritten = "On 46 halls, verify whether the quarterly summary letter was received.";
      sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "So on 46 calls",
      });
      sendServerEvent({
        type: "response.created",
        response: { id: "resp-rewrite-1" },
      });
      sendServerEvent({
        type: "response.done",
        response: {
          id: "resp-rewrite-1",
          status: "completed",
          output: [
            {
              type: "function_call",
              id: "item-rewrite-1",
              call_id: "native-rewrite-call",
              name: "openclaw_agent_consult",
              arguments: JSON.stringify({ question: rewritten }),
            },
          ],
        },
      });

      const rewriteCall = await waitForCondition(() => emittedToolCalls()[0], "native rewrite");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(emittedToolCalls()).toHaveLength(1);
      expect(rewriteCall.forced).toBeUndefined();
      expect(rewriteCall.args).toEqual({ question: rewritten });

      const rewriteReply = await executeTalkConsult(rewriteCall);
      expect(rewriteReply).toBe("The quarterly summary letter was received.");
      expect(agentPrompts).toHaveLength(1);
      expect(agentPrompts[0]).toContain(rewritten);
      expect(agentPrompts[0]).not.toContain("forcing the consult");

      await waitForCondition(
        () =>
          realtimeClientMessages.find(
            (msg) =>
              msg.type === "conversation.item.create" &&
              JSON.stringify(msg.item).includes("The quarterly summary letter was received."),
          ),
        "native rewrite result sent to realtime provider",
      );

      sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "check billing",
      });
      const billingCall = await waitForCondition(
        () => emittedToolCalls().find((call) => call.forced === true),
        "forced billing consult",
      );
      expect(billingCall.args).toMatchObject({ question: "check billing" });
      const billingReply = await executeTalkConsult(billingCall);
      expect(billingReply).toBe("Billing is current.");
      expect(agentPrompts).toHaveLength(2);
      await waitForCondition(
        () =>
          realtimeClientMessages.find(
            (msg) =>
              msg.type === "conversation.item.create" &&
              JSON.stringify(msg.item).includes("Billing is current."),
          ),
        "billing fallback result sent to realtime provider",
      );

      sendServerEvent({
        type: "conversation.item.input_audio_transcription.completed",
        transcript: "check status",
      });
      sendServerEvent({
        type: "response.created",
        response: { id: "resp-late-billing" },
      });
      sendServerEvent({
        type: "response.done",
        response: {
          id: "resp-late-billing",
          status: "completed",
          output: [
            {
              type: "function_call",
              id: "item-late-billing",
              call_id: "late-billing-call",
              name: "openclaw_agent_consult",
              arguments: JSON.stringify({ question: "check billing" }),
            },
          ],
        },
      });

      const deliveredAck = await waitForCondition(
        () =>
          realtimeClientMessages.find(
            (msg) =>
              msg.type === "conversation.item.create" &&
              (msg.item as { call_id?: string } | undefined)?.call_id === "late-billing-call",
          ),
        "already_delivered ack for late billing call",
      );
      expect(JSON.parse(String((deliveredAck.item as { output?: string }).output))).toMatchObject({
        status: "already_delivered",
      });

      const statusCall = await waitForCondition(
        () =>
          emittedToolCalls().find(
            (call) =>
              call.forced === true &&
              (call.args as { question?: string } | undefined)?.question === "check status",
          ),
        "forced status consult fallback",
      );
      expect(emittedToolCalls().filter((call) => call.callId === "late-billing-call")).toHaveLength(
        0,
      );
      const statusReply = await executeTalkConsult(statusCall);
      expect(statusReply).toBe("All systems operational.");
      expect(agentPrompts).toHaveLength(3);
      expect(agentPrompts[2]).toContain("check status");

      await waitForCondition(
        () =>
          realtimeClientMessages.find(
            (msg) =>
              msg.type === "conversation.item.create" &&
              JSON.stringify(msg.item).includes("All systems operational."),
          ),
        "status fallback result sent to realtime provider",
      );
    } finally {
      if (gateway && relaySessionId) {
        await gateway.client
          .request("talk.session.close", { sessionId: relaySessionId })
          .catch(() => {});
      }
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close();
      }
      await new Promise<void>((resolve) => realtimeWss.close(() => resolve()));
      await new Promise<void>((resolve) => realtimeHttp.close(() => resolve()));
      await closeProvider(llmServer);
      await portClaim.release();
      envSnapshot.restore();
      await removeGatewayTempHome(tempHome);
    }
  }, 120_000);
});
