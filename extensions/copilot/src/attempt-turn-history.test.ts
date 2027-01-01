import {
  queueAgentHarnessMessage,
  type AgentHarnessAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, beforeEach, expect } from "vitest";
import * as selectors from "./attempt-selectors.test-support.js";
import type { AttemptParamsLike } from "./attempt-types.js";
import * as copilot from "./attempt.test-support.js";
import { createCopilotTestHostCapabilities } from "./host-capability.test-support.js";

beforeEach(() => setRuntimeConfigSnapshot({}));
afterEach(() => {
  clearRuntimeConfigSnapshot();
  selectors.resetCopilotAttemptOverrides();
});

const harness = createTurnHistoryHarness(
  async (run, play, options?: { abortSignal?: AbortSignal }) => {
    selectors.copilotAttemptOverrides.createToolBridge = async () => ({
      sourceTools: [],
      promptToolPolicy: { apply: () => ({ tools: [], callableToolNames: [] }) },
    });
    let played: Promise<void> | undefined;
    const sdk = copilot.makeFakeSdk((session) => {
      let messages = 0;
      let last: copilot.SessionEventShape | undefined;
      const assistant = (data: Record<string, unknown>) => {
        const id = `assistant-${++messages}`;
        last = { ...copilot.makeAssistantMessageEvent("", { messageId: id, ...data }), id };
        session.emit(last.type, { __eventId: id, ...last.data });
      };
      session.sendAndWait.mockImplementationOnce(async () => {
        session.emit("user.message", { __eventId: "initial-user", content: run.prompt });
        played = play({
          say: async (content) => assistant({ content }),
          tool: async (toolCallId) => {
            const call = { toolCallId, toolName: "read", arguments: {} };
            assistant({ toolRequests: [{ ...call, name: call.toolName }] });
            session.emit("tool.execution_start", call);
            session.emit("tool.execution_complete", {
              __eventId: `result-${toolCallId}`,
              toolCallId,
              success: true,
              result: { content: "done" },
            });
          },
          steer: async (text) => {
            session.send.mockImplementationOnce(async () => {
              setTimeout(() => session.emit("user.message", { __eventId: text, content: text }), 0);
              return text;
            });
            const settled = createDeferred<void>();
            expect(
              queueAgentHarnessMessage(run.scope.sessionId, text, {
                userTurnTranscriptRecorder: run.steerRecorder(text),
                waitForTranscriptCommit: true,
                onQueueSettled: () => settled.resolve(),
              }),
            ).toBe(true);
            await settled.promise;
            expect(await harness.rows()).toContain(`user:${text}`);
          },
        });
        await played;
        session.emit("session.idle", {});
        return last;
      });
    });
    const authStorage = AuthStorage.inMemory();
    const params = {
      authStorage,
      authProfileStore: { version: 1, profiles: {} },
      modelRegistry: ModelRegistry.inMemory(authStorage),
      thinkLevel: "off",
      runId: run.runId,
      sessionId: run.scope.sessionId,
      sessionKey: run.scope.sessionKey,
      sessionTarget: run.scope,
      sessionFile: "session.json",
      workspaceDir: run.workspaceDir,
      agentDir: run.workspaceDir,
      agentId: run.scope.agentId,
      config: {},
      auth: { useLoggedInUser: true },
      provider: "github-copilot",
      modelId: "gpt-5",
      model: copilot.makeCopilotModel(),
      prompt: run.prompt,
      promptMode: "none",
      disableTools: true,
      timeoutMs: 30_000,
      abortSignal: options?.abortSignal,
      userTurnTranscriptRecorder: run.promptRecorder,
      hostCapabilities: createCopilotTestHostCapabilities(),
    } satisfies AgentHarnessAttemptParamsV2 & Pick<AttemptParamsLike, "auth">;
    const result = await copilot.runCopilotAttempt(params, { pool: copilot.makeFakePool(sdk) });
    await played;
    return result;
  },
);

registerTurnHistoryContract(harness);
