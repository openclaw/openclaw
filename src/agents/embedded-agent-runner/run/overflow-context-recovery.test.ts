import { describe, expect, it, vi } from "vitest";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.types.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../../context-engine/host-compat.js";
import { buildContextEngineRuntimeSettings } from "../../../context-engine/runtime-settings.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { getAgentRunLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { clearBoundaryMaintenance, isEngineCompactionDeclined } from "../../context-pressure.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { buildEmbeddedRunnerAssistant } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { makeAttemptResult } from "../run.overflow-compaction.fixture.js";
import { createUsageAccumulator } from "../usage-accumulator.js";
import { readCompactionAccountingRecorder } from "./compaction-accounting-bridge.js";
import { createEmbeddedRunCompactionRuntime } from "./compaction-runtime.js";
import { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import {
  compactForEngineRequest,
  recoverEmbeddedRunOverflow,
} from "./overflow-context-recovery.js";
import { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";

type RecoveryParams = Parameters<typeof recoverEmbeddedRunOverflow>[0];
type RecoveryInput = Omit<RecoveryParams, "attempt" | "runParams"> & {
  runParams: RecoveryParams["runParams"] & { sessionTarget: SessionTranscriptRuntimeTarget };
};
type PromptState = Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>;

async function withRecovery(
  manager: SessionManager,
  runId: string,
  check: (input: RecoveryInput, promptState: PromptState) => Promise<void>,
  sessionKey = `agent:main:${manager.getSessionId()}`,
) {
  const sessionId = manager.getSessionId();
  const identity = { agentId: "main", sessionId, sessionKey };
  const admission = prepareSystemAgentRunAdmission({}, runId, "main", "recovery-test");
  try {
    const runParams = {
      admittedRunContext: await admission.admit("embedded"),
      runId,
      sessionId,
      sessionKey,
      sessionFile: sessionKey,
      sessionTarget: { ...identity, storePath: "/tmp/unused-in-memory-recovery.sqlite" },
      sessionManager: manager,
      config: {},
      workspaceDir: "/tmp/workspace",
      prompt: "continue",
      timeoutMs: 1_000,
    };
    await using sessionPromptState = await createEmbeddedRunSessionPromptState({
      runParams,
      sessionAgentId: "main",
      resolvedSessionKey: sessionKey,
      lifecycleGeneration: getAgentRunLifecycleGeneration(),
      onInterrupt: () => {},
    });
    const contextEngine: ContextEngine = {
      info: { id: "fixture", name: "Fixture engine" },
      ingest: async () => ({ ingested: true }),
      assemble: async ({ messages }) => ({ messages, estimatedTokens: 0 }),
      compact: async () => {
        throw new Error("compaction budget is exhausted");
      },
    };
    const promptError = new Error("Context window exceeded for this request");
    const input: RecoveryInput = {
      ...createEmbeddedRunCompactionRuntime({
        runParams,
        contextEngine,
        hookRunner: null,
        hookContext: { ...identity, workspaceDir: runParams.workspaceDir },
        sessionPromptState,
      }),
      runParams,
      state: createEmbeddedRunContextRecoveryState(),
      contextEngine,
      contextTokenBudget: 200_000,
      genericCompactionRecoveryAllowed: true,
      aborted: false,
      signalOwnedInterruption: false,
      promptError,
      attemptCompactionCount: 0,
      runtimeAuthPlan: undefined,
      resolvedSessionKey: sessionKey,
      sessionAgentId: "main",
      agentDir: "/tmp/agent",
      workspaceDir: runParams.workspaceDir,
      modelSelection: {
        provider: "fixture-provider",
        model: "fixture-model",
        authProfileIdSource: "auto",
      },
      harnessRuntime: "openclaw",
      thinkLevel: "off",
      resolveContextEnginePluginId: () => undefined,
      buildRuntimeSettings: ({ tokenBudget, degradedReason }) =>
        buildContextEngineRuntimeSettings({
          contextEngineHost: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
          promptTokenBudget: tokenBudget,
          degradedReason,
        }),
      getActiveSession: () => ({
        id: sessionPromptState.sessionId,
        file: sessionPromptState.sessionFile,
        target: sessionPromptState.sessionTarget,
      }),
      prepareCurrentTranscriptRetry: () => {},
      prepareCompactedTranscriptRetry: async () => {},
      markOwnedTranscriptRetry: () => {},
      usageAccumulator: createUsageAccumulator(),
    };
    await check(input, sessionPromptState);
  } finally {
    admission.close();
  }
}

it("rejects a changed active transcript without losing a known compaction", async () => {
  const adoptCompactionTranscript = vi.fn(async () => undefined);
  const afterHook = vi.fn(async () => {});
  const prepareCurrentTranscriptRetry = vi.fn();
  await withRecovery(
    SessionManager.inMemory("/tmp/workspace"),
    "run-owner-change",
    async (input, sessionPromptState) => {
      input.contextEngine.compact = async () => {
        sessionPromptState.capturePreparedCompactionTarget({
          sessionId: "session-2",
          sessionFile: "agent:main:session-2",
          sessionTarget: {
            ...input.runParams.sessionTarget,
            sessionId: "session-2",
          },
        });
        return {
          ok: true,
          compacted: true,
          result: { summary: "done", tokensBefore: 200_001, tokensAfter: 80_000 },
        };
      };

      await expect(
        recoverEmbeddedRunOverflow({
          ...input,
          prepareRecoverySession: async () => {
            throw new Error("unexpected transcript rewrite");
          },
          attempt: makeAttemptResult({
            promptError: input.promptError,
            promptErrorSource: "precheck",
            replayMetadata: { replaySafe: false, hadPotentialSideEffects: true },
          }),
          runOwnsCompactionAfterHook: afterHook,
          adoptCompactionTranscript,
          prepareCurrentTranscriptRetry,
        }),
      ).rejects.toThrow("active session changed after recovery transcript preparation");

      expect(input.state).toMatchObject({
        autoCompactionCount: 1,
        lastCompactionTokensAfter: 80_000,
      });
      expect(adoptCompactionTranscript).not.toHaveBeenCalled();
      expect(afterHook).not.toHaveBeenCalled();
      expect(prepareCurrentTranscriptRetry).not.toHaveBeenCalled();
    },
    "agent:main:session-1",
  );
});

describe("earlier-history rejection", () => {
  const rejection = (rejectedEarlierItem?: string) =>
    buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage:
        "400 messages.1.content.0.tool_result: all content must be type `text` if `is_error` is true",
      content: [],
      ...(rejectedEarlierItem ? { rejectedEarlierItem } : {}),
    });
  const replaySafe = { replaySafe: true, hadPotentialSideEffects: false };

  it("compacts once to the minimum tail, tells the person, and retries; a second rejection stays terminal", async () => {
    await withRecovery(SessionManager.inMemory("/tmp/workspace"), "run-rejected", async (input) => {
      const recorders: unknown[] = [];
      const compact = vi.fn(async (params: Parameters<typeof input.contextEngine.compact>[0]) => {
        recorders.push(readCompactionAccountingRecorder(params.runtimeContext));
        return {
          ok: true,
          compacted: true,
          result: { summary: "done", tokensBefore: 20_000, tokensAfter: 2_000 },
        };
      });
      input.contextEngine.compact = compact;
      const onCompactionHookMessages = vi.fn();
      const prepareCompactedTranscriptRetry = vi.fn(async () => {});
      const recovery = {
        ...input,
        promptError: null,
        assistantOverflowCandidate: { message: rejection("messages.1"), classification: null },
        attempt: makeAttemptResult({ replayMetadata: replaySafe }),
        onCompactionHookMessages,
        prepareCompactedTranscriptRetry,
      };

      const first = await recoverEmbeddedRunOverflow(recovery);
      const second = await recoverEmbeddedRunOverflow(recovery);

      expect([first, second]).toEqual([{ action: "retry" }, { action: "none" }]);
      expect(compact).toHaveBeenCalledOnce();
      // The rejected row usually sits in the configured tail; this compaction summarizes it.
      expect(recorders[0]).toMatchObject({ minimumTail: true });
      expect(onCompactionHookMessages).toHaveBeenCalledExactlyOnceWith({
        phase: "after",
        messages: [expect.stringContaining("including the recent turns")],
      });
      expect(prepareCompactedTranscriptRetry).toHaveBeenCalledOnce();
    });
  });

  it("does not compact a rejection the transport did not attribute to earlier history", async () => {
    await withRecovery(
      SessionManager.inMemory("/tmp/workspace"),
      "run-unattributed",
      async (input) => {
        const compact = vi.fn();
        input.contextEngine.compact = compact;
        await expect(
          recoverEmbeddedRunOverflow({
            ...input,
            promptError: null,
            assistantOverflowCandidate: { message: rejection(), classification: null },
            attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          }),
        ).resolves.toEqual({ action: "none" });
        expect(compact).not.toHaveBeenCalled();
      },
    );
  });

  it("stays terminal when compaction cannot remove anything", async () => {
    await withRecovery(
      SessionManager.inMemory("/tmp/workspace"),
      "run-unshrinkable",
      async (input) => {
        const compact = vi.fn(async () => ({
          ok: true,
          compacted: false,
          reason: "Nothing to compact (session too small)",
        }));
        input.contextEngine.compact = compact;
        const onCompactionHookMessages = vi.fn();
        await expect(
          recoverEmbeddedRunOverflow({
            ...input,
            promptError: null,
            assistantOverflowCandidate: { message: rejection("messages.1"), classification: null },
            attempt: makeAttemptResult({ replayMetadata: replaySafe }),
            onCompactionHookMessages,
          }),
        ).resolves.toEqual({ action: "none" });
        expect(compact).toHaveBeenCalledOnce();
        expect(onCompactionHookMessages).not.toHaveBeenCalled();
      },
    );
  });
});

describe("engine-requested compaction", () => {
  it("calls the engine's compact for budget; one that compacts nothing declines later requests", async () => {
    const runId = "run-engine-request";
    await withRecovery(SessionManager.inMemory("/tmp/workspace"), runId, async (input) => {
      try {
        const compact = vi
          .fn<ContextEngine["compact"]>()
          .mockResolvedValueOnce({
            ok: true,
            compacted: true,
            result: { summary: "done", tokensBefore: 20_000, tokensAfter: 2_000 },
          })
          .mockResolvedValueOnce({ ok: true, compacted: false, reason: "nothing to compact" });
        input.contextEngine.compact = compact;
        const recovery = { ...input, attempt: makeAttemptResult({}) };

        await compactForEngineRequest(recovery);
        expect(compact).toHaveBeenCalledWith(
          expect.objectContaining({
            force: true,
            reason: "budget",
            runtimeContext: expect.objectContaining({ trigger: "budget" }),
          }),
        );
        expect(input.state.autoCompactionCount).toBe(1);
        expect(isEngineCompactionDeclined(runId)).toBe(false);

        await compactForEngineRequest(recovery);
        expect(compact).toHaveBeenCalledTimes(2);
        expect(isEngineCompactionDeclined(runId)).toBe(true);
      } finally {
        clearBoundaryMaintenance(runId);
      }
    });
  });
});
