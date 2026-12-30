import { createServer } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../../test/helpers/private-update-handoff-store.js";
import { wrapRunWithTestPreparedAdmission } from "../../agents/admitted-run-context.test-support.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../../agents/agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "../../agents/embedded-agent-runner.wire.test-support.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent-runner/run.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../../agents/prepared-model-runtime.test-support.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../../test-utils/port-claims.js";
import type { GetReplyOptions } from "../types.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { createAgentRunEventHandler } from "./agent-runner-event-handler.js";
import type { AgentTurnParams } from "./agent-runner-execution.types.js";

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  vi.restoreAllMocks();
});

it("shows a fixed retry headline when the model connection drops mid-request", async () => {
  await withOpenClawTestState(
    { label: "socket-retry", env: { OPENAI_API_KEY: undefined } },
    async (state) => {
      installPrivateUpdateHandoffStore(state.root);
      let requests = 0;
      const server = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          createServer((request, reply) => {
            request.resume();
            requests += 1;
            if (requests === 1) {
              reply.writeHead(200, { "content-type": "text/event-stream" });
              reply.write(
                `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: { role: "assistant" } }] })}\n\n`,
                () => request.socket.destroy(),
              );
              return;
            }
            const response = providerResponse({
              api: "openai-completions",
              model: "fixture",
              id: "ok",
              messageId: "ok",
              text: "Recovered answer",
              calls: [],
            }).response;
            reply.writeHead(200, { "content-type": "text/event-stream" });
            void response.text().then((body) => reply.end(body));
          }),
      });
      try {
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              skipBootstrap: true,
              model: { primary: "mock/fixture" },
              models: { "mock/fixture": { agentRuntime: { id: "openclaw" } } },
            },
          },
          models: {
            providers: {
              mock: {
                baseUrl: `http://127.0.0.1:${server.claim.port}/v1`,
                apiKey: "synthetic-key",
                agentRuntime: { id: "openclaw" },
                api: "openai-completions",
                models: [
                  {
                    id: "fixture",
                    api: "openai-completions" as const,
                    name: "fixture",
                    reasoning: false,
                    input: ["text" as const],
                    contextWindow: 128_000,
                    maxTokens: 1024,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  },
                ],
              },
            },
          },
          plugins: { enabled: false, slots: { memory: "none" } },
          skills: { load: { watch: false } },
          tools: { deny: ["*"] },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        const statuses: unknown[] = [];
        const modelWaits: unknown[] = [];
        const handler = createAgentRunEventHandler({
          turn: {
            opts: {
              onItemEvent: (payload) => {
                if (payload.kind === "model-wait") {
                  modelWaits.push({ phase: payload.phase, progressText: payload.progressText });
                }
              },
            } satisfies GetReplyOptions,
            sessionCtx: {},
            typingSignals: { signalToolStart: async () => {} },
          } as unknown as AgentTurnParams,
          lifecycleBackstop: createAgentLifecycleTerminalBackstop({
            runId: "socket-drop",
            getLifecycleGeneration: () => "generation",
            resolveTerminationFields: () => ({}),
          }),
          prepareAgentRunStart: () => {},
          notifyAgentRunStart: () => {},
          sourceRepliesAreToolOnly: false,
          provider: "mock",
          model: "fixture",
          compactionNotices: { enabled: false },
          onCompactionCompleted: () => 0,
          messageToolDeliveryState: { toolCallIds: new Set(), completed: false },
        });
        const result = await wrapRunWithTestPreparedAdmission(runEmbeddedAgent)({
          config: cfg,
          agentId: "main",
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          runId: "socket-drop",
          sessionId: "session-socket-drop",
          sessionKey: "agent:main:socket-drop",
          prompt: "Reply.",
          provider: "mock",
          model: "fixture",
          timeoutMs: 30_000,
          onAgentEvent: async (evt) => {
            if (evt.stream === "run_status") {
              statuses.push(evt.data);
            }
            await handler(evt);
          },
        });
        const evidence = JSON.stringify({ requests, statuses });
        expect(requests, evidence).toBe(2);
        expect(modelWaits, evidence).toEqual([
          { phase: "update", progressText: "Connection dropped, retrying…" },
          { phase: "end", progressText: undefined },
        ]);
        expect(result.payloads).toMatchObject([{ text: "Recovered answer" }]);
      } finally {
        server.listener.closeAllConnections();
        await server.releaseListener();
        await server.claim.release();
      }
    },
  );
});
