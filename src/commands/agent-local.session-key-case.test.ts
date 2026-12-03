import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resetConfigRuntimeState } from "../config/runtime-snapshot.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { agentCliCommand } from "./agent-via-gateway.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    resetConfigRuntimeState();
    vi.unstubAllEnvs();
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    cleanup();
  }),
);

// A cold release worktree can take longer to compile and load the embedded runner. A nested
// claim that waits on its own outer turn still never settles and hits this bounded deadline.
async function runLocalTurn(sessionKey: string) {
  const timeout = new AbortController();
  try {
    return await Promise.race([
      agentCliCommand(
        { local: true, sessionKey, message: "Reply OK.", json: true },
        createTestRuntime(),
      ),
      delay(120_000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`agent --local did not settle for ${sessionKey}`);
      }),
    ]);
  } finally {
    timeout.abort();
  }
}

it.each([
  ["Slack-style channel id", ["agent:main:slack:channel:C0123ABCDEF"]],
  ["mixed-case DM", ["agent:main:dm:Dana-Okafor"]],
  [
    "case-sensitive Signal peers",
    ["agent:main:signal:group:AbC123", "agent:main:signal:group:abc123"],
  ],
])("runs a local turn for a %s session key", async (_label, sessionKeys) => {
  const stateDir = tempDirs.make("openclaw-agent-local-key-case-");
  const configPath = path.join(stateDir, "openclaw.json");
  let requests = 0;
  await withServer(
    (request, response) => {
      requests += 1;
      request.resume();
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        "data: " +
          JSON.stringify({
            id: "chatcmpl_key_case",
            choices: [
              { index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" },
            ],
          }) +
          "\n\ndata: [DONE]\n\n",
      );
    },
    async (baseUrl) => {
      await fs.writeFile(
        configPath,
        JSON.stringify({
          plugins: { enabled: false },
          env: { shellEnv: { enabled: false } },
          agents: {
            entries: { main: {} },
            defaults: {
              workspace: path.join(stateDir, "workspace"),
              model: { primary: "key-case/test-model" },
              models: { "key-case/test-model": { agentRuntime: { id: "openclaw" } } },
              contextInjection: "never",
            },
          },
          tools: { deny: ["*"] },
          models: {
            providers: {
              "key-case": {
                api: "openai-completions",
                apiKey: "synthetic-unused-key",
                baseUrl: baseUrl + "/v1",
                request: { allowPrivateNetwork: true },
                models: [{ id: "test-model", name: "Key case fixture" }],
              },
            },
          },
        }),
      );
      vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
      vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
      resetConfigRuntimeState();

      const sessionIds = new Set<string | undefined>();
      for (const sessionKey of sessionKeys) {
        const result = await runLocalTurn(sessionKey);
        if (!result || !("meta" in result)) {
          throw new Error("expected an embedded run result");
        }
        expect(result.payloads[0]?.text).toBe("OK");
        sessionIds.add(result.meta.agentMeta?.sessionId);
      }
      expect(requests).toBe(sessionKeys.length);
      // Peers that differ only by case keep separate sessions.
      expect(sessionIds.size).toBe(sessionKeys.length);
    },
  );
});
