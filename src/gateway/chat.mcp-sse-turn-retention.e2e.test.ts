import { channel } from "node:diagnostics_channel";
import { createServer, type ServerResponse } from "node:http";
import type { DiagnosticsChannel } from "undici";
import { expect, it } from "vitest";
import { handleMcp } from "../../scripts/perf/live-run-heap-mcp-fixture.mjs";
import { listenLoopback } from "../../test/helpers/gateway-integration-fixtures.js";
import { isCompletionCheckRequest } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { closeProvider, writeToolCall } from "./gateway-provider-fixture.test-support.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it(
  "keeps shared SSE streams open without retaining the turns that opened them",
  {
    timeout: 120_000,
  },
  async ({ signal }) => {
    await withOpenClawTestState(kernelGatewayTestStateOptions("mcp-sse-retention"), async () => {
      const endpoint = "/live_heap/live_heap_draft7";
      const liveStreams = new Set<ServerResponse>();
      const mcp = createServer((request, response) => {
        void handleMcp(request, response)
          .then((handled) => {
            if (!handled) {
              response.writeHead(404).end();
            } else if (request.method === "GET" && request.url === endpoint) {
              liveStreams.add(response);
              response.once("close", () => liveStreams.delete(response));
            }
          })
          .catch(() => response.destroy());
      });
      let url: URL;
      let verifiedTurns = 0;
      let expectingToolResult = false;
      const bodyEvents = channel("undici:request:bodyChunkReceived");
      const countStreamTurnContexts = async () => {
        const streamCount = liveStreams.size;
        const scopes = new Set<NonNullable<ReturnType<typeof getGatewayToolCallerIdentity>>>();
        const seen = new Set<DiagnosticsChannel.RequestBodyChunkReceivedMessage["request"]>();
        const observed = createDeferred<void>();
        const observe = (message: unknown) => {
          const { request, chunk } = message as DiagnosticsChannel.RequestBodyChunkReceivedMessage;
          if (
            request.method !== "GET" ||
            request.origin !== url.origin ||
            request.path !== endpoint ||
            !chunk.includes("retention-checkpoint")
          ) {
            return;
          }
          const caller = getGatewayToolCallerIdentity();
          if (caller) {
            scopes.add(caller);
          }
          seen.add(request);
          if (seen.size === streamCount) {
            observed.resolve();
          }
        };
        bodyEvents.subscribe(observe);
        try {
          for (const response of liveStreams) {
            response.write(": retention-checkpoint\n\n");
          }
          await withinTest(observed.promise, signal);
          return scopes.size;
        } finally {
          bodyEvents.unsubscribe(observe);
        }
      };
      const chat = createChatFixture("mcp-sse-retention", {
        configure: (config) => ({
          ...config,
          agents: { ...config.agents, ownership: "explicit", entries: { main: {} } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "coding", codeMode: true },
          mcp: {
            servers: { live_heap_draft7: { transport: "sse", url: url.href, enabled: true } },
          },
        }),
        respond: async (body, _sessionId, response) => {
          if (isCompletionCheckRequest(body) || !body.includes("MCP-RETENTION-PROOF")) {
            return "NO_REPLY";
          }
          if (expectingToolResult) {
            expect(body).toContain("MCP-RESULT-VERIFIED");
            expectingToolResult = false;
            verifiedTurns++;
            return "Done.";
          }
          expectingToolResult = true;
          writeToolCall(response, "exec", {
            title: "Call the fixture tool",
            awaitResults: true,
            code: 'const result = await MCP.liveHeapDraft7.probe({}); if (!JSON.stringify(result).includes("live_heap-validated")) throw Error("Missing MCP result"); return "MCP-RESULT-VERIFIED";',
          });
          return undefined;
        },
      });
      await runQaGatewayFixture(
        async () => {
          url = new URL(endpoint, await listenLoopback(mcp));
          await chat.start();
          for (let index = 0; index < 6; index++) {
            await withinTest(
              sendChatAndWait(
                chat.client,
                `agent:main:sse-proof-${index % 2}`,
                "MCP-RETENTION-PROOF",
              ),
              signal,
            );
            expect(verifiedTurns).toBe(index + 1);
            if (index === 1 || index === 5) {
              expect(liveStreams.size).toBe(2);
              expect(await countStreamTurnContexts()).toBe(0);
            }
          }
        },
        () => chat.close(),
        () => closeProvider(mcp),
      );
    });
  },
);
