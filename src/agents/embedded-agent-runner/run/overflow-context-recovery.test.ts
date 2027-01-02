import { assert, describe, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { makeUserMessage } from "../../../../test/helpers/user-message.js";
import type { SessionTranscriptRuntimeTarget } from "../../../config/sessions/session-accessor.types.js";
import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../../context-engine/host-compat.js";
import { buildContextEngineRuntimeSettings } from "../../../context-engine/runtime-settings.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { getAgentRunLifecycleGeneration } from "../../../infra/agent-run-registry.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { clearBoundaryMaintenance, isEngineCompactionDeclined } from "../../context-pressure.js";
import { FailoverError } from "../../failover/error.js";
import { sessionManagerReadToolResultProjectionEntries } from "../../sessions/session-manager-view-types.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { buildEmbeddedRunnerAssistant } from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { makeAttemptResult } from "../run.overflow-compaction.fixture.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import {
  restoreCacheTtlToolResultProjections,
  truncateOversizedToolResultsInMessages,
} from "../tool-result-truncation.js";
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

  it.each([
    { owner: "OpenClaw", ownsCompaction: false },
    { owner: "the context engine", ownsCompaction: true },
  ])("after a failed compaction by $owner", async ({ ownsCompaction }) => {
    await withRecovery(SessionManager.inMemory("/tmp/workspace"), "run-owner", async (input) => {
      Object.assign(input.contextEngine.info, { ownsCompaction });
      input.contextEngine.compact = async () => ({
        ok: false,
        compacted: false,
        reason: "summary service unavailable",
      });
      const result = await recoverEmbeddedRunOverflow({
        ...input,
        attempt: makeAttemptResult({ replayMetadata: replaySafe }),
        prepareCompactedTranscriptRetry: async () => {},
      });
      expect(input.state.rejectedPrompt !== undefined).toBe(!ownsCompaction);
      expect(JSON.stringify(result).includes("Use /reset (or /new)")).toBe(ownsCompaction);
    });
  });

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

describe("summary hand-off", () => {
  it("passes the refused summary on and leaves engine requests open when nothing is written", async () => {
    const runId = "run-summary-hand-off";
    await withRecovery(SessionManager.inMemory("/tmp/workspace"), runId, async (input) => {
      try {
        const compact = vi
          .fn<ContextEngine["compact"]>()
          .mockResolvedValue({ ok: true, compacted: false, reason: "every model refused" });
        input.contextEngine.compact = compact;
        const boundarySummaryFailure = new FailoverError("limited", { reason: "rate_limit" });

        await expect(
          compactForEngineRequest({
            ...input,
            attempt: makeAttemptResult({ boundarySummaryFailure }),
          }),
        ).resolves.toBe(false);

        expect(
          readCompactionAccountingRecorder(compact.mock.calls[0]?.[0].runtimeContext)
            ?.primaryFailure,
        ).toBe(boundarySummaryFailure);
        expect(isEngineCompactionDeclined(runId)).toBe(false);
      } finally {
        clearBoundaryMaintenance(runId);
      }
    });
  });
});

describe("request body too large (#194854)", () => {
  const NGINX_413 =
    "413 <html>\r\n<head><title>413 Request Entity Too Large</title></head>\r\n<body>\r\n" +
    "<center><h1>413 Request Entity Too Large</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>";
  const replaySafe = { replaySafe: true, hadPotentialSideEffects: false };
  const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
  const visionModel: NonNullable<RecoveryParams["requestModel"]> = {
    id: "fixture-model",
    provider: "fixture-provider",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    input: ["text", "image"],
  };

  async function seedViewImage(manager: SessionManager, images: number) {
    await manager.appendMessageAsync(makeUserMessage("describe these frames", 1));
    await manager.appendMessageAsync({
      ...buildEmbeddedRunnerAssistant({ stopReason: "toolUse" }),
      content: [{ type: "toolCall", id: "call-1", name: "view_image", arguments: {} }],
    });
    await manager.appendMessageAsync({
      ...makeTextToolResult("call-1", "view_image", `Loaded ${images} images`, false, 3),
      content: [
        { type: "text", text: `Loaded ${images} images` },
        ...Array.from({ length: images }, () => ({ ...image })),
      ],
    });
  }

  function savedToolResults(manager: SessionManager) {
    return manager
      .buildSessionContext()
      .messages.filter((message) => message.role === "toolResult");
  }

  function sentToolResults(manager: SessionManager) {
    const projection = createToolResultPromptProjectionState();
    restoreCacheTtlToolResultProjections(
      projection,
      manager[sessionManagerReadToolResultProjectionEntries](),
    );
    return truncateOversizedToolResultsInMessages(
      manager.buildSessionContext().messages,
      1_000_000,
      undefined,
      undefined,
      projection,
    ).messages.filter((message) => message.role === "toolResult");
  }

  it.each([
    ["plain text", "413 request entity too large"],
    ["nginx HTML", NGINX_413],
    ["byte limit", "413 Request too large: request body exceeds the limit of 1048576 bytes"],
    ["standalone byte limit", "413 Request body exceeds the limit of 1048576 bytes"],
    ["standalone maximum size", "413 Request exceeds the maximum size of 1048576 bytes"],
    ["HTTP status", "HTTP 413 Request exceeds the maximum size of 1048576 bytes"],
    ["HTTP status with colon", "HTTP 413: Request body exceeds the limit of 1048576 bytes"],
  ])(
    "drops the images for a %s 413 and continues once without flushing or compacting",
    async (_label, errorMessage) => {
      const manager = SessionManager.inMemory("/tmp/workspace");
      await seedViewImage(manager, 7);
      await withRecovery(manager, "run-413", async (input) => {
        const compact = vi.fn();
        input.contextEngine.compact = compact;
        const beforeRecoveryCompaction = vi.fn();
        input.runParams.beforeRecoveryCompaction = beforeRecoveryCompaction;
        const prepareCompactedTranscriptRetry = vi.fn(async () => {});
        const recovery = {
          ...input,
          promptError: null,
          assistantOverflowCandidate: {
            message: buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage }),
            classification: null,
          },
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: visionModel,
          prepareCompactedTranscriptRetry,
        };

        const first = await recoverEmbeddedRunOverflow(recovery);
        const sentAfterFirst = sentToolResults(manager).at(-1);
        const second = await recoverEmbeddedRunOverflow(recovery);

        expect([first, second]).toEqual([{ action: "retry" }, { action: "none" }]);
        expect(sentAfterFirst?.content).toEqual([
          { type: "text", text: expect.stringContaining("Loaded 7 images") },
        ]);
        expect(JSON.stringify(sentAfterFirst?.content)).toContain("7 images not sent");
        expect(JSON.stringify(sentAfterFirst?.content)).toContain("HTTP 413");
        const saved = savedToolResults(manager).at(-1);
        expect(saved?.content.filter((block) => block.type === "image")).toHaveLength(7);
        expect(JSON.stringify(saved)).not.toContain("not sent");
        expect(prepareCompactedTranscriptRetry).toHaveBeenCalledOnce();
        expect(compact).not.toHaveBeenCalled();
        expect(beforeRecoveryCompaction).not.toHaveBeenCalled();
      });
    },
  );

  it("falls back to compaction in a later run once the batch's images are already omitted", async () => {
    const manager = SessionManager.inMemory("/tmp/workspace");
    await seedViewImage(manager, 3);
    const rejected = {
      promptError: new Error("413 request entity too large"),
      attempt: makeAttemptResult({ replayMetadata: replaySafe }),
      requestModel: visionModel,
    };
    await withRecovery(manager, "run-413-first", async (input) => {
      await expect(recoverEmbeddedRunOverflow({ ...input, ...rejected })).resolves.toEqual({
        action: "retry",
      });
    });
    await withRecovery(manager, "run-413-resumed", async (input) => {
      const compact = vi.fn(async () => ({
        ok: true,
        compacted: false,
        reason: "Nothing to compact (session too small)",
      }));
      input.contextEngine.compact = compact;
      await expect(recoverEmbeddedRunOverflow({ ...input, ...rejected })).resolves.toMatchObject({
        action: "surface",
        kind: "context_overflow",
      });
      expect(compact).toHaveBeenCalledOnce();
    });
    const sent = JSON.stringify(sentToolResults(manager));
    expect(sent).not.toContain('"type":"image"');
    expect(sent.split("3 images not sent")).toHaveLength(2);
  });

  it("drops images across the whole rejected tool batch", async () => {
    const manager = SessionManager.inMemory("/tmp/workspace");
    await seedViewImage(manager, 2);
    await manager.appendMessageAsync(makeTextToolResult("call-2", "read", "notes", false, 4));
    await manager.appendMessageAsync({
      ...makeTextToolResult("call-3", "view_image", "Loaded 3 images", false, 5),
      content: [{ type: "text", text: "Loaded 3 images" }, image, image, image],
    });
    await withRecovery(manager, "run-413-batch", async (input) => {
      await expect(
        recoverEmbeddedRunOverflow({
          ...input,
          promptError: new Error("413 request entity too large"),
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: visionModel,
        }),
      ).resolves.toEqual({ action: "retry" });
      const sent = sentToolResults(manager);
      expect(JSON.stringify(sent)).not.toContain('"type":"image"');
      expect(JSON.stringify(sent[0])).toContain("2 images not sent");
      expect(JSON.stringify(sent[2])).toContain("3 images not sent");
      expect(JSON.stringify(savedToolResults(manager)[0])).toContain('"type":"image"');
    });
  });

  it.each(["stop", "error"] as const)(
    "compacts instead of dropping an earlier turn's images when a later user message is rejected (%s)",
    async (stopReason) => {
      const manager = SessionManager.inMemory("/tmp/workspace");
      await seedViewImage(manager, 2);
      await manager.appendMessageAsync(
        buildEmbeddedRunnerAssistant({
          stopReason,
          ...(stopReason === "error" ? { errorMessage: "upstream connect error" } : {}),
        }),
      );
      await manager.appendMessageAsync(makeUserMessage("here is a big attachment", 5));
      await withRecovery(manager, "run-413-later-turn", async (input) => {
        const compact = vi.fn(async () => ({
          ok: true,
          compacted: true,
          result: { summary: "done", tokensBefore: 20_000, tokensAfter: 2_000 },
        }));
        input.contextEngine.compact = compact;
        await expect(
          recoverEmbeddedRunOverflow({
            ...input,
            promptError: new Error("413 request entity too large"),
            attempt: makeAttemptResult({ replayMetadata: replaySafe }),
            requestModel: visionModel,
            prepareCompactedTranscriptRetry: vi.fn(async () => {}),
          }),
        ).resolves.toEqual({ action: "retry" });
        expect(compact).toHaveBeenCalledOnce();
        expect(JSON.stringify(sentToolResults(manager)[0])).toContain('"type":"image"');
      });
    },
  );

  it.each([
    ["context wording in the message", "413 Request too large: prompt is too long", null],
    [
      "assistant-only overflow wording",
      "413 Request too large: input is too long for requested model",
      null,
    ],
    ["a context-overflow classification", "413 Request too large", { kind: "context_overflow" }],
  ] as const)(
    "leaves images alone for a 413 with %s",
    async (_label, errorMessage, classification) => {
      const manager = SessionManager.inMemory("/tmp/workspace");
      await seedViewImage(manager, 2);
      await withRecovery(manager, "run-413-context", async (input) => {
        await recoverEmbeddedRunOverflow({
          ...input,
          promptError: null,
          assistantOverflowCandidate: {
            message: buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage }),
            classification,
          },
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: visionModel,
        });
        expect(JSON.stringify(sentToolResults(manager)[0])).toContain('"type":"image"');
        expect(JSON.stringify(sentToolResults(manager))).not.toContain("not sent");
      });
    },
  );

  it.each([413, 400])("checks a structured %i before omitting tool images", async (status) => {
    const manager = SessionManager.inMemory("/work/fixture");
    await seedViewImage(manager, 2);
    await withRecovery(manager, "run-structured-size", async (input) => {
      const promptError = Object.assign(
        new Error("Request exceeds the maximum size of 1048576 bytes"),
        { status, type: "invalid_request_error" },
      );
      const result = await recoverEmbeddedRunOverflow({
        ...input,
        promptError,
        attempt: makeAttemptResult({ replayMetadata: replaySafe }),
        requestModel: visionModel,
      });
      expect(result.action).toBe(status === 413 ? "retry" : "none");
      expect(JSON.stringify(sentToolResults(manager)).includes("HTTP 413")).toBe(status === 413);
    });
  });

  it("uses image recovery for a thrown 413 with a Content-Length byte limit", async () => {
    const manager = SessionManager.inMemory("/work/fixture");
    await seedViewImage(manager, 2);
    await withRecovery(manager, "run-413-bytes", async (input) => {
      const compact = vi.spyOn(input.contextEngine, "compact");
      const outcome = await recoverEmbeddedRunOverflow({
        ...input,
        promptError: new Error(
          "413 Request too large: Content-Length exceeds the limit of 1048576 bytes",
        ),
        attempt: makeAttemptResult({ replayMetadata: replaySafe }),
        requestModel: visionModel,
      });
      expect(compact).not.toHaveBeenCalled();
      expect(outcome).toEqual({ action: "retry" });
      expect(JSON.stringify(sentToolResults(manager))).toContain("HTTP 413");
    });
  });

  it("keeps the tool images when a 413 explicitly rejects image input", async () => {
    const manager = SessionManager.inMemory("/work/fixture");
    await seedViewImage(manager, 2);
    await withRecovery(manager, "run-413-format", async (input) => {
      const outcome = await recoverEmbeddedRunOverflow({
        ...input,
        promptError: new Error("413 Unsupported image input: image too large"),
        attempt: makeAttemptResult({ replayMetadata: replaySafe }),
        requestModel: visionModel,
      });
      expect(outcome).toEqual({ action: "none" });
      expect(sentToolResults(manager)).toEqual(savedToolResults(manager));
    });
  });

  it.each([
    ["prompt error", new Error("413 Request too large: daily rate limit reached"), null],
    [
      "structured prompt-error code",
      Object.assign(new Error("413 Request too large"), { code: "RATE_LIMIT_EXCEEDED" }),
      null,
    ],
    [
      "classified assistant error",
      null,
      { kind: "reason", reason: "rate_limit", sameModelRetry: false },
    ],
  ] as const)(
    "leaves a rate-limited 413 to the failover owner (%s)",
    async (_label, promptError, classification) => {
      const manager = SessionManager.inMemory("/tmp/workspace");
      await seedViewImage(manager, 2);
      await withRecovery(manager, "run-413-rate-limit", async (input) => {
        const outcome = await recoverEmbeddedRunOverflow({
          ...input,
          promptError,
          assistantOverflowCandidate: {
            message: buildEmbeddedRunnerAssistant({
              stopReason: "error",
              errorMessage: "413 Request too large: daily rate limit reached",
            }),
            classification,
          },
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: visionModel,
        });
        expect(outcome).not.toEqual({ action: "retry" });
        expect(JSON.stringify(sentToolResults(manager))).not.toContain("not sent");
      });
    },
  );

  it("compacts instead of dropping images a text-only model never received", async () => {
    const manager = SessionManager.inMemory("/tmp/workspace");
    await seedViewImage(manager, 2);
    await withRecovery(manager, "run-413-text-model", async (input) => {
      const compact = vi.fn(async () => ({
        ok: true,
        compacted: true,
        result: { summary: "done", tokensBefore: 20_000, tokensAfter: 2_000 },
      }));
      input.contextEngine.compact = compact;
      const prepareCompactedTranscriptRetry = vi.fn(async () => {});
      await expect(
        recoverEmbeddedRunOverflow({
          ...input,
          promptError: new Error("413 request entity too large"),
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: { ...visionModel, input: ["text"] },
          prepareCompactedTranscriptRetry,
        }),
      ).resolves.toEqual({ action: "retry" });
      expect(compact).toHaveBeenCalledOnce();
      expect(prepareCompactedTranscriptRetry).toHaveBeenCalledOnce();
      expect(JSON.stringify(sentToolResults(manager)[0])).toContain('"type":"image"');
    });
  });

  it("does not compact when the continuation without images is rejected again", async () => {
    const manager = SessionManager.inMemory("/tmp/workspace");
    await seedViewImage(manager, 2);
    await withRecovery(manager, "run-413-again", async (input) => {
      const compact = vi.fn();
      input.contextEngine.compact = compact;
      const recovery = {
        ...input,
        promptError: new Error("413 request entity too large"),
        attempt: makeAttemptResult({ replayMetadata: replaySafe }),
        requestModel: visionModel,
      };
      await expect(recoverEmbeddedRunOverflow(recovery)).resolves.toEqual({ action: "retry" });
      await expect(recoverEmbeddedRunOverflow(recovery)).resolves.toEqual({ action: "none" });
      expect(compact).not.toHaveBeenCalled();
    });
  });

  it("compacts like main for a structured body-size 413 with no images to drop", async () => {
    const manager = SessionManager.inMemory("/tmp/workspace");
    await seedViewImage(manager, 0);
    await withRecovery(manager, "run-413-structured", async (input) => {
      const compact = vi.fn(async () => ({
        ok: true,
        compacted: true,
        result: { summary: "done", tokensBefore: 20_000, tokensAfter: 2_000 },
      }));
      input.contextEngine.compact = compact;
      await expect(
        recoverEmbeddedRunOverflow({
          ...input,
          promptError: new Error(
            '413 {"error":{"type":"invalid_request_error","message":"Request entity too large"}}',
          ),
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: visionModel,
          prepareCompactedTranscriptRetry: vi.fn(async () => {}),
        }),
      ).resolves.toEqual({ action: "retry" });
      expect(compact).toHaveBeenCalledOnce();
    });
  });

  it("compacts like any overflow when the newest tool result has no images", async () => {
    const manager = SessionManager.inMemory("/tmp/workspace");
    await seedViewImage(manager, 0);
    await withRecovery(manager, "run-413-text", async (input) => {
      const compact = vi.fn(async () => ({
        ok: true,
        compacted: true,
        result: { summary: "done", tokensBefore: 20_000, tokensAfter: 2_000 },
      }));
      input.contextEngine.compact = compact;
      const prepareCompactedTranscriptRetry = vi.fn(async () => {});
      await expect(
        recoverEmbeddedRunOverflow({
          ...input,
          promptError: new Error("413 request entity too large"),
          attempt: makeAttemptResult({ replayMetadata: replaySafe }),
          requestModel: visionModel,
          prepareCompactedTranscriptRetry,
        }),
      ).resolves.toEqual({ action: "retry" });
      expect(compact).toHaveBeenCalledOnce();
      expect(prepareCompactedTranscriptRetry).toHaveBeenCalledOnce();
      expect(JSON.stringify(sentToolResults(manager))).not.toContain("not sent");
    });
  });
});

it.each([
  ["gateway_credential_missing", "credential gateway couldn't find credentials"],
  ["api_key_expired", "API key has expired"],
])("points to the right place when a summary fails with %s", async (code, expected) => {
  await withRecovery(
    SessionManager.inMemory("/tmp/workspace"),
    "run-summary-access",
    async (input) => {
      input.contextEngine.compact = vi.fn(async () => ({
        ok: false,
        compacted: false,
        reason: "401 status code",
        failure: { reason: "auth", provider: "summary-login", status: 401, code },
      }));
      const outcome = await recoverEmbeddedRunOverflow({
        ...input,
        promptError: new Error(
          "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.",
        ),
        attempt: makeAttemptResult({}),
      });
      assert(outcome.action === "surface");
      expect(outcome.userText).toContain(expected);
      expect(outcome.userText).not.toContain("sign in again");
      expect(outcome.loginFailure).toMatchObject({ reason: "auth", code });
    },
  );
});

it.each([
  ["direct", "agent:main:main", "with summary-login"],
  [undefined, "agent:main:main", "with summary-login"],
  ["group", "agent:main:main", "with your model provider"],
  ["channel", "agent:main:main", "with your model provider"],
  ["direct", "agent:main:discord:channel:123", "with your model provider"],
] as const)("fits an expired summary key to a %s chat in %s", async (chatType, key, expected) => {
  await withRecovery(
    SessionManager.inMemory("/tmp/workspace"),
    "run-summary-expired-key",
    async (input) => {
      input.contextEngine.compact = vi.fn(async () => ({
        ok: false,
        compacted: false,
        reason: "401 status code",
        failure: {
          reason: "auth",
          provider: "summary-login",
          status: 401,
          code: "api_key_expired",
        },
      }));
      const outcome = await recoverEmbeddedRunOverflow({
        ...input,
        runParams: { ...input.runParams, chatType, sessionKey: key },
        promptError: new Error(
          "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.",
        ),
        attempt: makeAttemptResult({}),
      });
      assert(outcome.action === "surface");
      expect(outcome.userText).toContain(expected);
    },
  );
});

it.each(["summary-login", undefined])(
  "names only a known login when a summary cannot sign in: %s",
  async (provider) => {
    await withRecovery(
      SessionManager.inMemory("/tmp/workspace"),
      "run-summary-sign-in",
      async (input) => {
        input.contextEngine.compact = vi.fn(async () => ({
          ok: false,
          compacted: false,
          reason:
            "All models failed (2): 413 Request too large (TPM): Limit 8000, Requested 8098 | 401 Incorrect API key provided",
          failure: { reason: "auth", provider, status: 401 },
        }));
        const outcome = await recoverEmbeddedRunOverflow({
          ...input,
          promptError: new Error(
            "This model's maximum context length is 128000 tokens. However, your messages resulted in 190000 tokens.",
          ),
          attempt: makeAttemptResult({}),
        });
        const text = outcome.action === "surface" ? outcome.userText : "";
        expect(outcome).toMatchObject({ loginFailure: { reason: "auth" } });
        expect(outcome.action === "surface" && outcome.errorText).not.toMatch(
          /Limit 8000|All models failed/u,
        );
        expect(text).toContain(provider ?? "Couldn't sign in to summarize this conversation.");
        expect(text).toContain("Open Models in the OpenClaw app to sign in again");
        expect(text).not.toMatch(/contextWindow|contextTokens|fixture-provider/u);
      },
    );
  },
);
