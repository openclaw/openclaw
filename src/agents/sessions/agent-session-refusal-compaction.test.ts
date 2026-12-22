import http from "node:http";
import type { Context, Model, SimpleStreamOptions } from "openclaw/plugin-sdk/llm";
import { describe, expect, it } from "vitest";
import { streamAnthropic } from "../../../packages/ai/src/providers/anthropic.js";
import type { AssistantHistoryMessage } from "../../llm/types.js";
import {
  appendHistory,
  collectCompactionEnds,
  createAssistant,
  createAutoCompactionSettings,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "./agent-session-loop-correctness.test-support.js";
import { SessionManager } from "./session-manager.js";

registerAgentSessionLoopTestLifecycle();

describe("AgentSession refusal compaction", () => {
  it.each<[string, { overlap?: boolean; later?: boolean }]>([
    ["refusal explanation resembles overflow", { overlap: true }],
    ["explicit later user turn after refusal", { later: true }],
  ])("%s", async (_name, { overlap, later }) => {
    const requests: Array<{ url: string | undefined; body: unknown }> = [];
    const explanation = overlap
      ? "This request is refused; prompt is too long."
      : "This request is not allowed.";
    const server = http.createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => {
        body += chunk;
      });
      request.on("end", () => {
        requests.push({ url: request.url, body: JSON.parse(body) });
        const refused = requests.length === 1;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(
          [
            {
              type: "message_start",
              message: { id: `msg_${requests.length}`, usage: { input_tokens: 2 } },
            },
            ...(refused
              ? []
              : [
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "Explicit next turn completed." },
                  },
                  { type: "content_block_stop", index: 0 },
                ]),
            {
              type: "message_delta",
              delta: refused
                ? {
                    stop_reason: "refusal",
                    stop_details: {
                      type: "refusal",
                      category: "reasoning_extraction",
                      explanation,
                    },
                  }
                : { stop_reason: "end_turn" },
              usage: { input_tokens: 2, output_tokens: refused ? 0 : 1 },
            },
            { type: "message_stop" },
          ]
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected loopback TCP server");
      }
      const model = {
        ...testModel,
        id: "claude-opus-5",
        name: "Claude Opus 5 SDK compaction proof",
        api: "anthropic-messages",
        provider: "anthropic",
        baseUrl: `http://127.0.0.1:${address.port}`,
        contextWindow: 65_536,
        maxTokens: 16,
      } satisfies Model<"anthropic-messages">;
      const sessionManager = SessionManager.inMemory();
      await appendHistory(sessionManager, createAssistant(model, "Earlier answer.", "stop", 10));
      streamMocks.streamSimple.mockImplementation(
        (_activeModel: Model, context: Context, options?: SimpleStreamOptions) =>
          streamAnthropic(model, context, { ...options, apiKey: "redacted-fixture-token" }),
      );
      const { session } = await createTestSession({
        model,
        sessionManager,
        settingsManager: createAutoCompactionSettings(),
      });
      const compactions = collectCompactionEnds(session);
      const assistants: AssistantHistoryMessage[] = [];
      session.subscribe((event) => {
        if (event.type === "message_end" && event.message.role === "assistant") {
          assistants.push(event.message);
        }
      });
      await session.prompt("current user request");
      expect(requests).toHaveLength(1);
      expect(assistants[0]?.stopReason).toBe("error");
      expect(assistants[0]?.diagnostics).toContainEqual(
        expect.objectContaining({ type: "provider_refusal" }),
      );
      if (later) {
        await session.prompt("explicit later user turn");
        expect(requests).toHaveLength(2);
        expect(JSON.stringify(requests[1]?.body)).toContain("explicit later user turn");
      }
      expect(requests.every(({ url }) => url === "/v1/messages")).toBe(true);
      expect(compactions).toEqual([]);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
