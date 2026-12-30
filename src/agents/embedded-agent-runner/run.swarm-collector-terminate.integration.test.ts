import "../test-helpers/fast-coding-tools.js";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { disposeAllSessionMcpRuntimes } from "../agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agent-bundle-mcp-manager.test-support.js";
import type { StreamFn } from "../runtime/index.js";
import { AuthStorage } from "../sessions/auth-storage.js";
import { ModelRegistry } from "../sessions/model-registry.js";
import { createQueuedAssistantStream } from "../test-helpers/assistant-event-stream.test-support.js";
import {
  buildEmbeddedRunnerAssistant,
  createEmbeddedAgentRunnerOpenAiConfig,
  createResolvedEmbeddedRunnerModel,
  immediateEnqueue,
} from "../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import {
  installEmbeddedRunnerBaseE2eMocks,
  installEmbeddedRunnerFastRunE2eMocks,
} from "../test-helpers/embedded-agent-runner-e2e-mocks.js";
import type { EmbeddedRunAttemptResult } from "./run/types.js";

const providerStream = vi.fn<StreamFn>();
const attemptResults: EmbeddedRunAttemptResult[] = [];
const recordStructured = vi.fn(async () => {});
let state: OpenClawTestState;

installEmbeddedRunnerBaseE2eMocks({ hookRunner: "full" });
installEmbeddedRunnerFastRunE2eMocks({
  runEmbeddedAttempt: async (params) => {
    const { runEmbeddedAttempt } =
      await vi.importActual<typeof import("./run/attempt.js")>("./run/attempt.js");
    const result = await runEmbeddedAttempt(params);
    attemptResults.push(result);
    return result;
  },
});
vi.doUnmock("../../context-engine/init.js");
vi.doUnmock("../../context-engine/registry.js");
vi.doUnmock("../harness/selection.js");
vi.doUnmock("../runtime-plan/build.js");
vi.doUnmock("../../plugins/provider-runtime.js");
vi.doUnmock("../../plugins/provider-hook-runtime.js");
vi.doMock("../provider-stream.js", async () => ({
  ...(await vi.importActual<typeof import("../provider-stream.js")>("../provider-stream.js")),
  registerProviderStreamForModel: () => providerStream,
}));
vi.doMock("./model.js", async () => ({
  ...(await vi.importActual<typeof import("./model.js")>("./model.js")),
  resolveModelAsync: async (provider: string, modelId: string) => {
    const authStorage = AuthStorage.inMemory();
    authStorage.setRuntimeApiKey(provider, "synthetic-fixture-key");
    return {
      ...createResolvedEmbeddedRunnerModel(provider, modelId),
      authStorage,
      modelRegistry: ModelRegistry.inMemory(authStorage),
    };
  },
}));
// mock-isolation: the collector registry row is out of scope; the runner's terminal path is under test.
vi.doMock("../subagents/registry/subagent-registry.js", async () => ({
  ...(await vi.importActual<typeof import("../subagents/registry/subagent-registry.js")>(
    "../subagents/registry/subagent-registry.js",
  )),
  recordSwarmStructuredOutput: recordStructured,
}));
const { runEmbeddedAgent } = await import("./run.js");

beforeEach(async () => {
  state = await createOpenClawTestState({ label: "swarm-collector-terminate" });
  await bindSessionMcpRuntimeTestScheduler();
  attemptResults.length = 0;
  providerStream.mockReset();
  recordStructured.mockClear();
});

afterEach(async () => {
  try {
    await disposeAllSessionMcpRuntimes();
  } finally {
    await state?.cleanup();
  }
});

describe("swarm collector whose only response is structured_output", () => {
  it.each(["done-only", "streamed"] as const)(
    "ends the run ok after a recorded result (%s provider events)",
    async (shape) => {
      const identity = {
        agentId: "main",
        runId: `run-collector-${shape}`,
        sessionId: `session-collector-${shape}`,
        sessionKey: `agent:main:subagent:collector-${shape}`,
      };
      const scope = {
        ...identity,
        storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
      };
      const config: OpenClawConfig = {
        ...createEmbeddedAgentRunnerOpenAiConfig(["mock-1"]),
        session: { store: scope.storePath },
        skills: { load: { watch: false } },
      };
      setRuntimeConfigSnapshot(config);
      await replaceSessionEntry(scope, { sessionId: identity.sessionId, updatedAt: 1 });

      const requests: string[][] = [];
      providerStream.mockImplementation((_model, context) => {
        requests.push((context.tools ?? []).map((tool) => tool.name));
        const toolCall = {
          type: "toolCall" as const,
          id: `call_${providerStream.mock.calls.length}`,
          name: "structured_output",
          arguments: { result: { answer: "42" } },
        };
        const message = buildEmbeddedRunnerAssistant({
          content: [toolCall],
          stopReason: "toolUse",
        });
        return createQueuedAssistantStream((push) => {
          if (shape === "streamed") {
            const partial = { ...message, content: [] as (typeof message)["content"] };
            push({ type: "start", partial });
            const withCall = { ...message, content: [toolCall] };
            push({ type: "toolcall_start", contentIndex: 0, partial: withCall });
            push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: withCall });
          }
          push({ type: "done", reason: "toolUse", message });
        });
      });

      const admission = prepareSystemAgentRunAdmission(config, identity.runId, "main", "collector");
      try {
        const result = await runEmbeddedAgent({
          ...identity,
          config,
          preparedRunAdmission: admission,
          sessionTarget: scope,
          workspaceDir: state.workspaceDir,
          agentDir: state.agentDir(),
          provider: "openai",
          model: "mock-1",
          agentHarnessId: "openclaw",
          prompt: "Collect the answer.",
          swarmCollector: true,
          swarmOutputSchema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
          },
          terminalReplyExpectation: "result-required",
          timeoutMs: 30_000,
          enqueue: immediateEnqueue,
        });

        const diagnostics = JSON.stringify(
          {
            error: result.meta.error,
            stopReason: result.meta.stopReason,
            requests,
            recordCalls: recordStructured.mock.calls.length,
            attempts: attemptResults.map((attempt) => ({
              terminal: attempt.terminal.kind,
              lastAssistant: attempt.lastAssistant?.stopReason ?? null,
              currentAttemptAssistant: attempt.currentAttemptAssistant?.stopReason ?? null,
              currentAttemptCompletedAssistant:
                attempt.currentAttemptCompletedAssistant?.stopReason ?? null,
              toolMetas: attempt.toolMetas,
              roles: attempt.messagesSnapshot.map((message) => message.role),
              itemLifecycle: attempt.itemLifecycle,
            })),
          },
          null,
          2,
        );
        console.log(`[collector-repro:${shape}] ${diagnostics}`);
        expect(requests[0], diagnostics).toContain("structured_output");
        expect(recordStructured, diagnostics).toHaveBeenCalledOnce();
        expect(attemptResults[0]?.toolMetas, diagnostics).toEqual([
          expect.objectContaining({ toolName: "structured_output", terminate: true }),
        ]);
        expect(result.meta.error, diagnostics).toBeUndefined();
        expect(providerStream, diagnostics).toHaveBeenCalledOnce();
      } finally {
        admission.close();
      }
    },
  );
});
