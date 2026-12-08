import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../src/config/config.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import { connectRestartClient, restartEnv } from "./gateway-restart.test-support.js";
import { isCompactionSummaryRequest } from "./helpers/compaction-summary-request.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const modelId = "synthetic-omlx";
const modelRef = `omlx/${modelId}`;
const sessionKey = "agent:main:omlx-prefill-recovery";
const prior = "older context detail ".repeat(220).trimEnd();
const summary = "SUMMARY_KEEP_OMLX_PREFILL";
const checkpoint = `## Goal
Continue the conversation.

## Pending asks
(none)

## In progress
(none)

## Next
(none)

## Done
- ${summary}

## Decisions
(none)

## Constraints
(none)

## Exact identifiers
(none)

## Unverified
(none)`;
const recovered = "RECOVERED_OMLX_PREFILL";

function writeChatCompletion(response: ServerResponse, text: string) {
  const chunk = (choice: object) => ({
    id: `proof-${randomUUID()}`,
    object: "chat.completion.chunk",
    created: 1,
    model: modelId,
    choices: [{ index: 0, ...choice }],
  });
  const message = chunk({ delta: { role: "assistant", content: text }, finish_reason: null });
  const end = { ...chunk({ delta: {}, finish_reason: "stop" }), id: message.id };
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(
    `data: ${JSON.stringify(message)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`,
  );
}

function createConfig(baseUrl: string): OpenClawConfig {
  return {
    update: { checkOnStart: false },
    browser: { enabled: false },
    discovery: { mdns: { mode: "off" } },
    gateway: { auth: { mode: "token" } },
    plugins: { enabled: false, slots: { memory: "none" } },
    tools: { profile: "minimal" },
    agents: {
      defaults: {
        model: { primary: modelRef },
        modelPolicy: { allow: [modelRef] },
        models: {
          [modelRef]: {
            agentRuntime: { id: "openclaw" },
            params: { transport: "sse", openaiWsWarmup: false },
          },
        },
        skipBootstrap: true,
        skills: [],
        timeoutSeconds: 120,
        contextPruning: { mode: "off" },
        compaction: {
          keepRecentTokens: 1,
          memoryFlush: { enabled: false },
        },
      },
      entries: { main: {} },
    },
    models: {
      mode: "replace",
      providers: {
        omlx: {
          baseUrl,
          apiKey: "synthetic-no-secret",
          api: "openai-completions",
          request: { allowPrivateNetwork: true },
          models: [
            {
              id: modelId,
              name: "Synthetic oMLX-compatible model",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 65_536,
              maxTokens: 2_048,
            },
          ],
        },
      },
    },
  };
}

it("compacts and retries a real Gateway turn after an oMLX HTTP 400 prefill rejection", async ({
  signal,
}) => {
  let seeding = true;
  const agentRequests: string[] = [];
  let summaryRequests = 0;
  let fixtureError: unknown;
  const provider = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      createServer((request, response) => {
        void (async () => {
          if (request.method === "GET" && request.url === "/v1/models") {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ data: [{ id: modelId, object: "model" }] }));
            return;
          }
          if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
            response.writeHead(404).end();
            return;
          }
          let body = "";
          for await (const chunk of request) {
            body += String(chunk);
          }
          if (seeding) {
            writeChatCompletion(response, "Earlier answer.");
          } else if (isCompactionSummaryRequest(body)) {
            summaryRequests += 1;
            writeChatCompletion(response, checkpoint);
          } else {
            agentRequests.push(body);
            if (agentRequests.length === 1) {
              response.writeHead(400, { "content-type": "application/json" });
              response.end(
                JSON.stringify({
                  error: {
                    code: "prefill_memory_exceeded",
                    message: "oMLX prefill memory guard rejected this prompt",
                  },
                }),
              );
            } else {
              writeChatCompletion(response, recovered);
            }
          }
        })().catch((error: unknown) => {
          fixtureError = error;
          response.writeHead(500).end();
        });
      }),
  });
  let instance: Awaited<ReturnType<typeof createOpenClawTestInstance>> | undefined;
  let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
  await runQaGatewayFixture(
    async () => {
      instance = await createOpenClawTestInstance({
        name: "omlx-prefill-recovery",
        signal,
        config: createConfig(`http://127.0.0.1:${provider.claim.port}/v1`),
        env: restartEnv,
      });
      await instance.startGateway();
      const gateway = await connectRestartClient(instance, {}, signal);
      client = gateway;
      for (let turn = 0; turn < 5; turn += 1) {
        const seeded = await gateway.request(
          "agent",
          { sessionKey, message: `Earlier turn ${turn}: ${prior}`, idempotencyKey: randomUUID() },
          { expectFinal: true, timeoutMs: 30_000 },
        );
        expect(seeded).toMatchObject({ status: "ok" });
      }
      seeding = false;
      expect(
        await gateway.request(
          "chat.send",
          { sessionKey, message: "Continue the conversation.", idempotencyKey: randomUUID() },
          { expectFinal: false },
        ),
      ).toMatchObject({ runId: expect.any(String) });

      const history = await withinTest(
        vi.waitFor(
          async () => {
            const state = await gateway.request<{
              messages: unknown[];
              sessionInfo: { hasActiveRun: boolean };
            }>("chat.history", { sessionKey, limit: 30 });
            if (agentRequests.length === 0 || state.sessionInfo.hasActiveRun) {
              throw new Error("Waiting for the Gateway turn to settle");
            }
            return state;
          },
          { timeout: 90_000, interval: 100 },
        ),
        signal,
      );
      expect(fixtureError).toBeUndefined();
      expect(summaryRequests).toBeGreaterThan(0);
      expect(agentRequests).toHaveLength(2);
      const [first = "", retry = ""] = agentRequests;
      expect(first.includes(prior), "initial request includes the seeded history").toBe(true);
      expect(retry.includes(summary), "retry includes the compaction summary").toBe(true);
      expect(Buffer.byteLength(retry)).toBeLessThan(Buffer.byteLength(first));
      expect(JSON.stringify(history.messages)).toContain(recovered);
    },
    () => client?.stopAndWait(),
    () => instance?.cleanup(),
    () => {
      provider.listener.closeAllConnections();
      return provider.releaseListener();
    },
    () => provider.claim.release(),
  );
});
