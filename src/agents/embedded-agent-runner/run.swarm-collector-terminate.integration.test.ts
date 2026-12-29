import "../test-helpers/fast-coding-tools.js";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  findTranscriptEvent,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isVisibleAssistantResultEventForRun } from "../../sessions/transcript-visible-record.js";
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
import { sessionManagerReleaseTranscript } from "../sessions/session-manager-core.js";
import { SessionManager } from "../sessions/session-manager.js";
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
import { extractStoredAssistantText } from "../tools/chat-history-text.js";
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

async function prepareChild(shape: string, tools?: OpenClawConfig["tools"]) {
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
    ...(tools ? { tools } : {}),
    skills: { load: { watch: false } },
  };
  setRuntimeConfigSnapshot(config);
  await replaceSessionEntry(scope, { sessionId: identity.sessionId, updatedAt: 1 });

  return { identity, scope, config };
}

it.each([
  { reason: "toolUse", commentary: false },
  { reason: "stop", commentary: false },
  { reason: "toolUse", commentary: true },
] as const)(
  "publishes a child answer after a terminal-only repeat denial ($reason, commentary=$commentary)",
  async ({ reason, commentary }) => {
    const { identity, scope, config } = await prepareChild("repeat-" + reason + "-" + commentary, {
      loopDetection: { recoveryAttempts: 1 },
    });
    await writeFile(path.join(state.workspaceDir, "counter.txt"), "Use counter B.");
    const readCall = (index: number) => ({
      type: "toolCall" as const,
      id: "read_" + index,
      name: "read",
      arguments: { path: "counter.txt" },
    });
    const answer = "Use counter B.";
    providerStream.mockImplementation(() => {
      const step = providerStream.mock.calls.length;
      if (step > 2) {
        throw new Error("unexpected extra request");
      }
      const stopReason = step === 1 ? "toolUse" : reason;
      const message = buildEmbeddedRunnerAssistant({
        responseId: "resp_" + step,
        stopReason,
        endTurn: true,
        content:
          step === 1
            ? Array.from({ length: 19 }, (_, i) => readCall(i))
            : [
                { type: "text", text: "Checking again." },
                { ...readCall(19), ...(reason === "stop" ? { async: true as const } : {}) },
                ...(commentary
                  ? [
                      {
                        type: "text" as const,
                        text: "I checked the previous result.",
                        textSignature: JSON.stringify({
                          v: 1,
                          id: "msg_note",
                          phase: "commentary",
                        }),
                      },
                    ]
                  : []),
                {
                  type: "text",
                  text: answer,
                  textSignature: JSON.stringify({
                    v: 1,
                    id: "msg_answer",
                    phase: commentary ? undefined : "final_answer",
                  }),
                },
              ],
      });
      return createQueuedAssistantStream((push) =>
        push({ type: "done", reason: stopReason, message }),
      );
    });
    const admission = prepareSystemAgentRunAdmission(config, identity.runId, "main", "child");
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
        prompt: "Find the counter.",
        timeoutMs: 30_000,
        enqueue: immediateEnqueue,
      });
      expect(providerStream).toHaveBeenCalledTimes(2);
      expect(attemptResults).toHaveLength(1);
      expect(
        attemptResults[0]?.messagesSnapshot.filter(
          (row) => row.role === "toolResult" && row.isError,
        ),
      ).toMatchObject([{ toolCallId: "read_19", details: { deniedReason: "tool_repeat_limit" } }]);
      expect(result.meta.error).toBeUndefined();
      expect(result.payloads?.map((payload) => payload.text)).toEqual([answer]);
      const reopened = await SessionManager.openAsync(scope);
      try {
        const matches = reopened
          .getEntries()
          .filter((entry) => isVisibleAssistantResultEventForRun(entry, identity.runId));
        expect(matches).toHaveLength(1);
        const found = await findTranscriptEvent(scope, {
          kind: "visible-final",
          runId: identity.runId,
        });
        expect(found?.event).toMatchObject({
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [
              ...(commentary ? [{ type: "text", text: "I checked the previous result." }] : []),
              { type: "text", text: answer },
            ],
          },
        });
        expect(extractStoredAssistantText(asOptionalRecord(found?.event)?.message)).toBe(answer);
      } finally {
        reopened[sessionManagerReleaseTranscript]();
      }
    } finally {
      admission.close();
    }
  },
);

describe("swarm collector whose only response is structured_output", () => {
  it.each(["done-only", "streamed"] as const)(
    "ends the run ok after a recorded result (%s provider events)",
    async (shape) => {
      const { identity, scope, config } = await prepareChild(shape);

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
