import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { wrapRunWithTestPreparedAdmission } from "./admitted-run-context.test-support.js";
import { disposeAllSessionMcpRuntimes } from "./agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "./agent-bundle-mcp-manager.test-support.js";
import { providerResponse } from "./embedded-agent-runner.wire.test-support.js";
import { runEmbeddedAgent } from "./embedded-agent-runner/run.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "./prepared-model-runtime.test-support.js";
import { createProviderLocalServiceTestFixture } from "./provider-local-service.test-support.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";

const fixture = createProviderLocalServiceTestFixture();
beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await fixture.cleanup();
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  vi.restoreAllMocks();
});

it("tries the configured fallback after one failed local-service start in an embedded turn", async () => {
  await withOpenClawTestState({ label: "local-service-fallback" }, async (state) => {
    installPrivateUpdateHandoffStore(state.root);
    const port = await fixture.claimPort();
    const starts = path.join(state.root, "starts");
    const script = path.join(state.root, "server.cjs");
    await fs.writeFile(
      script,
      `
      require("node:fs").appendFileSync(${JSON.stringify(starts)}, "start\\n");
      console.error("FALLBACK-PROOF: connection error loading model");
      process.exit(1);
    `,
    );
    let requests = 0;
    const fallback = await reserveTestPortListener({
      offsets: [0],
      createListener: () =>
        createServer((request, reply) => {
          request.resume();
          requests++;
          const { response } = providerResponse({
            api: "openai-completions",
            model: "proof-model",
            id: "fallback-response",
            messageId: "fallback-message",
            text: "Fallback answered",
            calls: [],
          });
          reply.writeHead(200, { "content-type": "text/event-stream" });
          void response.text().then((body) => reply.end(body));
        }),
    });
    try {
      const provider = (id: string, serverPort: number) => ({
        api: "openai-completions" as const,
        apiKey: "synthetic-key",
        baseUrl: `http://127.0.0.1:${serverPort}/v1`,
        models: [
          makeProviderModelFixture<"openai-completions">({
            id: "proof-model",
            provider: id,
            api: "openai-completions",
            baseUrl: `http://127.0.0.1:${serverPort}/v1`,
          }),
        ],
      });
      const config: OpenClawConfig = {
        agents: {
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
          defaults: {
            skipBootstrap: true,
            model: { primary: "proofsrv/proof-model", fallbacks: ["fallback/proof-model"] },
            models: {
              "proofsrv/proof-model": { agentRuntime: { id: "openclaw" } },
              "fallback/proof-model": { agentRuntime: { id: "openclaw" } },
            },
          },
        },
        models: {
          providers: {
            proofsrv: {
              ...provider("proofsrv", port),
              localService: {
                command: process.execPath,
                args: [script],
                healthUrl: `http://127.0.0.1:${port}/health`,
                readyTimeoutMs: 500,
              },
            },
            fallback: provider("fallback", fallback.claim.port),
          },
        },
        plugins: { slots: { memory: "none" } },
        skills: { load: { watch: false } },
        tools: { deny: ["*"] },
      };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const admittedRun = wrapRunWithTestPreparedAdmission(runEmbeddedAgent);
      const { result } = await runWithModelFallback({
        cfg: config,
        agentDir: state.agentDir(),
        provider: "proofsrv",
        model: "proof-model",
        run: (providerId, model) =>
          admittedRun({
            config,
            agentId: "main",
            agentDir: state.agentDir(),
            workspaceDir: state.workspaceDir,
            runId: "local-fallback-run",
            sessionId: "local-fallback-session",
            sessionKey: "agent:main:local-fallback",
            prompt: "Reply.",
            provider: providerId,
            model,
            timeoutMs: 30_000,
          }),
      });
      expect(result.payloads).toMatchObject([{ text: "Fallback answered" }]);
      expect(requests).toBe(1);
      expect(await fs.readFile(starts, "utf8")).toBe("start\n");
    } finally {
      fallback.listener.closeAllConnections();
      await fallback.releaseListener();
      await fallback.claim.release();
    }
  });
});
