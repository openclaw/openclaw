import { once } from "node:events";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentHarnessAttemptParamsV2 } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, vi } from "vitest";
import { createMuseAgentHarness } from "./harness.js";

const harness = createTurnHistoryHarness<
  object,
  { abortSignal?: AbortSignal },
  { terminal: { kind: string }; assistantTexts: string[] }
>(async (run, play, options) => {
  const socketPath = join(run.workspaceDir, "script.sock");
  const server = createServer();
  server.listen(socketPath);
  await once(server, "listening");
  vi.stubEnv("MUSE_FIXTURE_SCRIPT", socketPath);
  const shown: unknown[] = [];
  const playing = once(server, "connection").then(async ([socket]) => {
    const send = async (step: object, sign?: string) => {
      socket.write(`${JSON.stringify(step)}\n`);
      if (sign) {
        await vi.waitFor(() => expect(shown).toContain(sign));
      }
    };
    await play({
      say: async (text) => await send({ say: text }, text),
      tool: async (id) => await send({ tool: id }, `result:${id}`),
      steer: async () => {
        throw new Error("Muse has no steering");
      },
    });
    await send({});
  });
  const muse = createMuseAgentHarness({
    binaryPath: fileURLToPath(new URL("./src/test-support/fake-muse.mjs", import.meta.url)),
    sessionStore: {
      lookup: async () => undefined,
      register: async () => {},
      delete: async () => true,
    },
  });
  const authStorage = AuthStorage.inMemory();
  const params: AgentHarnessAttemptParamsV2 = {
    runId: run.runId,
    sessionId: run.scope.sessionId,
    sessionKey: run.scope.sessionKey,
    sessionTarget: run.scope,
    sessionFile: "session.json",
    workspaceDir: run.workspaceDir,
    agentDir: run.workspaceDir,
    config: {},
    provider: "meta",
    modelId: "muse-spark-1.3",
    model: {
      id: "muse-spark-1.3",
      name: "Muse Spark",
      provider: "meta",
      api: "openai-responses",
      baseUrl: "https://api.meta.ai/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    },
    authStorage,
    modelRegistry: ModelRegistry.inMemory(authStorage),
    authProfileStore: { version: 1, profiles: {} },
    thinkLevel: "off",
    timeoutMs: 30_000,
    prompt: run.prompt,
    abortSignal: options?.abortSignal,
    userTurnTranscriptRecorder: run.promptRecorder,
    onAgentEvent: ({ stream, data }) => {
      shown.push(
        stream === "item" && data.phase === "end" ? `result:${data.toolCallId}` : data.text,
      );
    },
    hostCapabilities: {
      kind: "agent-harness-host-capability",
      version: 1,
      assertActive: () => {},
      bindToolSurface: (tools) => tools,
      runBeforeToolCall: async (request) => ({ blocked: false, params: request.params }),
      requestApproval: async () => ({ decision: "allow-once" }),
      waitForApproval: async () => undefined,
    },
  };
  try {
    const [result] = await Promise.all([
      runInHarnessToolAuthorityForTest(params, "muse", (admitted) => muse.runAttempt(admitted)),
      playing,
    ]);
    if (!("terminal" in result)) {
      throw new Error("Muse must return a canonical attempt terminal.");
    }
    return result;
  } finally {
    await muse.dispose?.();
    server.close();
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

registerTurnHistoryContract(harness, { steering: false });
