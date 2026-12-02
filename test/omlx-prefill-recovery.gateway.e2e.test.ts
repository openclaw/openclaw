import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { OpenClawConfig } from "../src/config/config.js";
import {
  appendTranscriptMessageSync,
  replaceSessionEntrySync,
} from "../src/config/sessions/session-accessor.js";
import { ensureGatewayOwnerProfile } from "../src/state/user-profiles.js";
import { expect, it, vi } from "vitest";
import { connectRestartClient, restartEnv } from "./gateway-restart.test-support.js";
import { createOpenClawTestInstance } from "./helpers/openclaw-test-instance.js";
import { withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const modelId = "synthetic-omlx";
const modelRef = `omlx/${modelId}`;
const errorForms = {
  abort:
    "oMLX memory guard aborted this request mid-prefill: process memory limit exceeded",
  reject: "400 oMLX prefill memory guard rejected this prompt",
} as const;

type ProviderRecord = { body: string; bytes: number; compaction: boolean; status: number };
type Scenario = {
  name: keyof typeof errorForms | "persistent";
  marker: string;
  error: string;
  persistent: boolean;
  sessionKey: string;
  agentCalls: number;
  compactionCalls: number;
  providerRejects: number;
  records: ProviderRecord[];
};

function writeChatCompletion(response: import("node:http").ServerResponse, text: string, id: number) {
  const chunks = [
    {
      id: `proof-${id}`,
      object: "chat.completion.chunk",
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    },
    {
      id: `proof-${id}`,
      object: "chat.completion.chunk",
      created: 1,
      model: modelId,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    },
  ];
  response.writeHead(200, {
    "cache-control": "no-store",
    connection: "keep-alive",
    "content-type": "text/event-stream",
  });
  response.end(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`);
}

it("recovers both oMLX prefill rejections through a real Gateway agent", async ({ signal }) => {
  const phase = process.env.OPENCLAW_OMLX_PROOF_PHASE === "base" ? "base" : "head";
  const scenarios: Scenario[] = [
    {
      name: "abort",
      marker: "OMLX_PREFILL_ABORT",
      error: errorForms.abort,
      persistent: false,
      sessionKey: "agent:main:omlx-prefill-abort",
      agentCalls: 0,
      compactionCalls: 0,
      providerRejects: 0,
      records: [],
    },
    {
      name: "reject",
      marker: "OMLX_PREFILL_REJECT",
      error: errorForms.reject,
      persistent: false,
      sessionKey: "agent:main:omlx-prefill-reject",
      agentCalls: 0,
      compactionCalls: 0,
      providerRejects: 0,
      records: [],
    },
    {
      name: "persistent",
      marker: "OMLX_PREFILL_PERSISTENT",
      error: errorForms.reject,
      persistent: true,
      sessionKey: "agent:main:omlx-prefill-persistent",
      agentCalls: 0,
      compactionCalls: 0,
      providerRejects: 0,
      records: [],
    },
  ];
  const fixtureErrors: string[] = [];
  let responseId = 0;
  const provider = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method === "GET" && url.pathname === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: modelId, object: "model" }] }));
        return;
      }
      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) {
        body += String(chunk);
      }
      const scenario = scenarios.find((candidate) => body.includes(candidate.marker));
      if (!scenario) {
        throw new Error("Provider request did not contain a seeded proof marker");
      }
      const compaction = body.toLowerCase().includes("context summarization assistant");
      const record: ProviderRecord = {
        body,
        bytes: Buffer.byteLength(body),
        compaction,
        status: 200,
      };
      scenario.records.push(record);
      if (compaction) {
        scenario.compactionCalls += 1;
        writeChatCompletion(response, `SUMMARY_KEEP_${scenario.marker}`, ++responseId);
        return;
      }
      scenario.agentCalls += 1;
      if (scenario.persistent || scenario.agentCalls === 1) {
        scenario.providerRejects += 1;
        record.status = 400;
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: scenario.error } }));
        return;
      }
      writeChatCompletion(response, `RECOVERED_${scenario.marker}`, ++responseId);
    })().catch((error: unknown) => {
      fixtureErrors.push(String(error));
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Loopback provider fixture failed" } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    provider.once("error", reject);
    provider.listen(0, "127.0.0.1", resolve);
  });
  const address = provider.address();
  if (!address || typeof address === "string") {
    throw new Error("Loopback provider fixture did not bind");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const config: OpenClawConfig = {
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
          mode: "default",
          keepRecentTokens: 1,
          recentTurnsPreserve: 0,
          memoryFlush: { enabled: false },
        },
      },
      entries: { main: {} },
    },
    models: {
      mode: "replace",
      providers: {
        omlx: {
          baseUrl: `${baseUrl}/v1`,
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
  const instance = await createOpenClawTestInstance({
    name: "omlx-prefill-recovery",
    signal,
    config,
    env: restartEnv,
  });
  let client: Awaited<ReturnType<typeof connectRestartClient>> | undefined;
  await runQaGatewayFixture(
    async () => {
      const owner = ensureGatewayOwnerProfile(null, { env: instance.env });
      for (const scenario of scenarios) {
        const scope = {
          agentId: "main",
          sessionKey: scenario.sessionKey,
          env: instance.env,
        };
        const sessionId = randomUUID();
        replaceSessionEntrySync(scope, {
          sessionId,
          updatedAt: Date.now(),
          createdActor: { type: "human", source: "profile", id: owner.id },
        });
        for (let turn = 0; turn < 5; turn += 1) {
          appendTranscriptMessageSync(
            { ...scope, sessionId },
            {
              message: {
                role: "user",
                content: `${scenario.marker}_PRIOR_${"older context detail ".repeat(220)}`,
              },
            },
          );
          appendTranscriptMessageSync(
            { ...scope, sessionId },
            { message: { role: "assistant", content: `Older answer for ${scenario.marker}` } },
          );
        }
      }
      await instance.startGateway();
      client = await connectRestartClient(instance, {}, signal);
      for (const scenario of scenarios) {
        expect(
          await client.request(
            "chat.send",
            {
              sessionKey: scenario.sessionKey,
              message: `Run the isolated prefill recovery case ${scenario.marker}`,
              idempotencyKey: randomUUID(),
            },
            { expectFinal: false },
          ),
        ).toMatchObject({ runId: expect.any(String) });
        const expectedProgress = () => {
          if (phase === "base") {
            return scenario.agentCalls >= 1 && scenario.compactionCalls === 0;
          }
          if (scenario.persistent) {
            return scenario.agentCalls >= 3 && scenario.compactionCalls >= 1;
          }
          return scenario.agentCalls >= 2 && scenario.compactionCalls >= 1;
        };
        const result = await withinTest(
          vi.waitFor(
            async () => {
              const history = await client!.request<{
                messages: unknown[];
                sessionInfo: { hasActiveRun: boolean };
              }>("chat.history", { sessionKey: scenario.sessionKey, limit: 100 });
              if (!expectedProgress() || history.sessionInfo.hasActiveRun) {
                throw new Error(`Waiting for ${scenario.marker} Gateway turn to finish`);
              }
              return history;
            },
            { timeout: 90_000, interval: 100 },
          ),
          signal,
        );
        const state = JSON.stringify(result.messages);
        expect(result.sessionInfo.hasActiveRun).toBe(false);
        if (phase === "base") {
          expect(scenario.agentCalls).toBe(1);
          expect(scenario.compactionCalls).toBe(0);
          expect(state).toContain("oMLX");
          continue;
        }
        if (!scenario.persistent) {
          expect(scenario.agentCalls).toBe(2);
          expect(scenario.providerRejects).toBe(1);
          expect(scenario.compactionCalls).toBeGreaterThan(0);
          expect(scenario.compactionCalls).toBeLessThanOrEqual(3);
          expect(state).toContain(`RECOVERED_${scenario.marker}`);
          const agentRequests = scenario.records.filter((record) => !record.compaction);
          expect(agentRequests).toHaveLength(2);
          expect(agentRequests[1]!.body).toContain(`SUMMARY_KEEP_${scenario.marker}`);
          expect(agentRequests[1]!.bytes).toBeLessThan(agentRequests[0]!.bytes);
          continue;
        }
        expect(scenario.providerRejects).toBe(scenario.agentCalls);
        expect(scenario.compactionCalls).toBeGreaterThan(0);
        expect(scenario.compactionCalls).toBeLessThanOrEqual(3);
        expect(scenario.agentCalls).toBeLessThanOrEqual(7);
        const terminal = JSON.stringify(result.messages.slice(-3));
        expect(terminal).toMatch(/Auto-compaction failed|Context overflow/i);
      }
      expect(fixtureErrors).toEqual([]);
      if (phase === "base") {
        process.stdout.write(
          "[omlx-prefill-gateway-proof] base: both HTTP 400 forms surfaced without compaction; no recovery retry\n",
        );
        return;
      }
      const recovered = scenarios
        .filter((scenario) => !scenario.persistent)
        .map((scenario) => {
          const requests = scenario.records.filter((record) => !record.compaction);
          return `${scenario.name}=compacted+retried (${requests[0]!.bytes}->${requests[1]!.bytes} bytes)`;
        });
      const persistent = scenarios.find((scenario) => scenario.persistent)!;
      process.stdout.write(
        `[omlx-prefill-gateway-proof] head: ${recovered.join("; ")}; persistent=${persistent.providerRejects} rejected requests/${persistent.compactionCalls} compactions; visible failure; run ended\n`,
      );
    },
    () => client?.stopAndWait(),
    () => instance.cleanup(),
    () =>
      new Promise<void>((resolve) => {
        provider.closeAllConnections();
        provider.close(() => resolve());
      }),
  );
});
