import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { expect, it } from "vitest";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../agents/sessions/compaction/checkpoint.test-support.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { createChatFixture } from "./gateway-chat-fixture.test-support.js";

type ChatFixtureConfigure = NonNullable<Parameters<typeof createChatFixture>[1]>["configure"] & {};

const sessionKey = "agent:main:main";

function writeEvent(response: ServerResponse, event: object) {
  response.write("data: " + JSON.stringify(event) + "\n\n");
}

function openMessageStream(response: ServerResponse, id: string) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  writeEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { id, type: "message", role: "assistant", status: "in_progress", content: [] },
  });
}

function writeDelta(response: ServerResponse, id: string, delta: string) {
  writeEvent(response, {
    type: "response.output_text.delta",
    item_id: id,
    output_index: 0,
    content_index: 0,
    delta,
  });
}

const configurePreflight =
  (compaction: Record<string, unknown>): ChatFixtureConfigure =>
  (config) => ({
    ...config,
    agents: {
      defaults: {
        ...config.agents?.defaults,
        timeoutSeconds: 900,
        compaction: { keepRecentTokens: 1, ...compaction },
      },
    },
    plugins: {
      allow: ["memory-core"],
      // The chat fixture intentionally starts with an empty bundled plugin directory.
      load: { paths: [path.resolve("extensions/memory-core")] },
      slots: { memory: "memory-core" },
      entries: { "memory-core": { enabled: true, config: { dreaming: { enabled: false } } } },
    },
  });

it(
  "cancels a stalled compaction on time and delivers the Control UI reply",
  { timeout: 180_000 },
  async () => {
    const silenceSeconds = 5;
    const requests: string[] = [];
    const held: ServerResponse[] = [];
    const chatEvents: Array<Record<string, unknown>> = [];
    let closedAfterMs: number | undefined;
    const fixture = createChatFixture("preflight-stall", {
      onEvent: ({ event, payload }) => {
        if (event === "chat" && payload && typeof payload === "object") {
          chatEvents.push(payload as Record<string, unknown>);
        }
      },
      configure: configurePreflight({
        timeoutSeconds: silenceSeconds,
        memoryFlush: { enabled: false },
      }),
      respond: async (body, _sessionId, response) => {
        const kind = body.includes(CHECKPOINT_INSTRUCTION_MARKER) ? "summary" : "reply";
        requests.push(kind);
        if (kind === "summary") {
          // Accept the request, emit one delta, then go silent while keeping the socket open.
          openMessageStream(response, "msg_stall");
          writeDelta(response, "msg_stall", "Partial");
          const lastOutputAt = performance.now();
          response.once("close", () => {
            closedAfterMs = performance.now() - lastOutputAt;
          });
          held.push(response);
          return undefined;
        }
        return "The foreground reply arrived.";
      },
    });
    try {
      await fixture.start();
      // Over the compaction threshold but inside the window, so a failed compaction still replies.
      await seedLongSession(110_000, "preflight-stall");
      const { runId } = await fixture.client.request<{ runId: string }>("chat.send", {
        sessionKey,
        message: "Answer after maintenance.",
        idempotencyKey: randomUUID(),
      });
      const wait = await fixture.client.request<{ status: string }>(
        "agent.wait",
        { runId, timeoutMs: 60_000 },
        { timeoutMs: 65_000 },
      );
      const delivered = JSON.stringify(chatEvents.filter((event) => event.runId === runId));
      // Bound the stalled request, not the work that delivers the foreground reply.
      await expect.poll(() => closedAfterMs).toBeDefined();
      expect(closedAfterMs).toBeGreaterThanOrEqual(silenceSeconds * 1000 - 250);
      expect(closedAfterMs).toBeLessThan(silenceSeconds * 1000 + 15_000);
      expect(delivered).not.toContain("stopped making progress");
      // Each silent summary attempt (warm, then cold) times out on its own before the reply
      // watchdog's backstop, and a prompt that still fits continues to the reply.
      expect(requests).toEqual(["summary", "summary", "reply"]);
      expect(wait.status).toBe("ok");
      expect(delivered).toContain("The foreground reply arrived.");
    } finally {
      for (const response of held) {
        response.destroy();
      }
      await fixture.close();
    }
  },
);

// Four answers of `totalTokens` chars each hold about `totalTokens` estimated tokens. Measured
// usage counts only for the model that produced it, so seed the fixture's own model.
async function seedLongSession(totalTokens: number, fixtureName: string) {
  const now = Date.now();
  const scope = {
    agentId: "main",
    sessionId: randomUUID(),
    sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: now,
    totalTokens,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  });
  for (let turn = 0; turn < 4; turn += 1) {
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "Historical request " + turn, timestamp: now },
    });
    await appendTranscriptMessage(scope, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Historical answer ${turn} ${"x".repeat(totalTokens)}` }],
        api: "openai-responses",
        provider: "mock-openai",
        model: `${fixtureName}-fixture`,
        usage: {
          input: totalTokens,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: totalTokens + 10,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now,
      },
    });
  }
  return scope;
}
