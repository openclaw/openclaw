import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import * as cjk from "@openclaw/normalization-core/cjk-chars";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import {
  buildAgentMessageFromConversationEntries,
  type ConversationEntry,
} from "../../../gateway/agent-prompt.js";
import { withScheduledNoticePrompt } from "../../../infra/scheduled-notice.js";
import type { Context, ImageContent, Model } from "../../../llm/types.js";
import type { PluginHookBeforeAgentRunEvent } from "../../../plugins/hook-types.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { closeOpenClawAgentDatabasesForTest } from "../../../state/openclaw-agent-db.js";
import {
  prepareSystemAgentRunAdmission,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import type { AgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { prepareHarnessContextEnginePrompt } from "../../harness/context-engine-lifecycle.js";
import { createContextEngine } from "../../harness/context-engine-lifecycle.test-support.js";
import { AgentHarnessModelRequestPolicyError } from "../../harness/errors.js";
import { MemoryScribeWork } from "../../knowledge-memory-scribe.js";
import { promptCacheKeepWarmState } from "../../prompt-cache-keep-warm-candidates.js";
import type { AgentMessage } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { buildUsageWithNoCost } from "../../stream-message-shared.js";
import { clearProviderPromptState, getProviderPromptState } from "../provider-prompt-state.js";
import {
  createToolResultPromptProjectionState,
  retainEmbeddedSessionPromptState,
  clearEmbeddedSessionPromptStates,
  prepareSessionSystemPrompt,
  persistSessionSystemPrompt,
} from "../session-prompt-state.js";
import {
  resolveLiveToolResultAggregateMaxChars,
  resolveLiveToolResultMaxChars,
  truncateOversizedToolResultsInMessages,
} from "../tool-result-truncation.js";
import { runEmbeddedAttemptPromptPhase } from "./attempt-prompt-phase.js";
import type {
  PromptPreflightCall,
  PromptSubmissionCall,
} from "./attempt-prompt-phase.test-support.js";
import { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import * as forkContext from "./fork-working-context.js";
import * as requestBoundary from "./request-boundary-compaction.js";

const { createFixture, mocks } = await vi.hoisted(
  async () => await import("./attempt-prompt-phase.test-support.js"),
);

type PromptErrorCall = {
  error: unknown;
  markYieldAborted: () => void;
  yieldAbortSettled: Promise<void> | null;
  yieldDetected: boolean;
  yieldMessage: string | null;
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) {
    mock.mockReset();
  }
  mocks.applyPromptToolsAllow.mockReturnValue({
    activeToolNames: ["read"],
    callableToolNames: ["read"],
    effectiveTools: [{ name: "read" }],
    uncompactedEffectiveTools: [{ name: "read" }],
    tools: [{ name: "read" }],
  });
});

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  vi.unstubAllEnvs();
});

registerAgentSessionLoopTestLifecycle();
const imageDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => {
  clearEmbeddedSessionPromptStates([
    "phase-context-replay",
    "phase-system-update",
    "phase-finalization",
    "phase-server-threshold",
  ]);
});

describe("runEmbeddedAttemptPromptPhase", () => {
  const chats = [
    "replayed",
    "edited",
    "remapped",
    "projected",
    "forked",
    "engine",
    "large",
    "measured",
    "unmeasured",
  ];
  it.each(chats)("%s chat", async (kind) => {
    const { input, promptState } = createFixture({ pendingImageCount: 0 });
    if (kind === "engine") {
      input.activeContextEngine = createContextEngine({
        info: { id: "recent", name: "Recent history", ownsCompaction: true },
      });
    }
    if (kind === "forked") {
      input.preparedStreamRuntime.history.explicitChatFork = true;
    }
    const runtime = input.prepared.sessionRuntime;
    runtime.agentSession.compactionEnabled = true;
    input.attempt.contextTokenBudget = 32_768;
    input.attempt.model = { ...testModel, input: ["text", "image"] };
    const answer = "The preview is at ./preview.png";
    const reply = createAssistant(testModel, answer, "stop", kind === "measured" ? 27_809 : 1);
    if (kind === "unmeasured") {
      reply.usage.contextUsage = { state: "unavailable" };
    }
    const original = kind === "large" ? "Batch of apples. ".repeat(3_000).trim() : "Which file?";
    runtime.agentSession.activeSession.agent.state.messages = [
      {
        role: "user",
        content: original,
        timestamp: 1,
        ...(kind === "projected"
          ? { __openclaw: { modelPromptProjection: { version: 1, text: "Review inventory." } } }
          : {}),
      },
      reply,
    ];
    const question = "Read /host/demo/SKILL.md";
    const first = kind === "edited" ? "Where?" : original;
    const entries = [
      { role: "user", entry: { sender: "User", body: first } },
      { role: "assistant", entry: { sender: "Assistant", body: answer } },
      { role: "user", entry: { sender: "User", body: question } },
    ] satisfies ConversationEntry[];
    const full = buildAgentMessageFromConversationEntries(entries);
    const prompt = kind === "remapped" ? full.replace("/host/", "/workspace/") : full;
    const recorder = createUserTurnTranscriptRecorder({
      input: { text: full },
      target: () => undefined,
    });
    input.attempt.clientConversation = entries;
    input.attempt.prompt = prompt;
    input.attempt.transcriptPrompt = full;
    input.attempt.userTurnTranscriptRecorder = recorder;
    runtime.preparedUserTurnMessage = await recorder.resolveMessage();

    await runEmbeddedAttemptPromptPhase(input, promptState);

    if (kind === "replayed") {
      expect(mocks.preparePromptExecution).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: expect.stringContaining("./preview.png") }),
      );
    }
    const saved = kind === "replayed" ? question : full;
    expect(runtime.preparedUserTurnMessage?.content).toBe(saved);
    expect((await recorder.resolveMessage())?.content).toBe(saved);
    expect(mocks.preparePromptAssembly.mock.calls[0]?.[0].attempt.prompt).toBe(
      kind === "replayed" ? question : prompt,
    );
  });

  it("installs automatic request-boundary compaction on an enabled user turn", async () => {
    const { input, promptState } = createFixture({ pendingImageCount: 0 });
    input.prepared.sessionRuntime.agentSession.compactionEnabled = true;
    input.attempt.trigger = "user";

    await runEmbeddedAttemptPromptPhase(input, promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    expect(mocks.submitPrompt).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ compactBeforeRequest: expect.any(Function) }),
    );
  });

  it("remembers the speed of the last request when automatic fast mode ends before its answer", async () => {
    const { input, promptState } = createFixture({ pendingImageCount: 0 });
    input.prepared.sessionRuntime.agentSession.compactionEnabled = true;
    input.attempt.trigger = "user";
    input.attempt.sessionKey = "agent:main:auto-speed";
    let fast = true;
    input.attempt.fastMode = () => fast;
    mocks.submitPrompt.mockImplementation(async ({ onForegroundRequest }: PromptSubmissionCall) => {
      onForegroundRequest?.();
      fast = false;
    });
    promptCacheKeepWarmState.served.clear();
    onTestFinished(() => promptCacheKeepWarmState.served.clear());

    await runEmbeddedAttemptPromptPhase(input, promptState);

    expect([...promptCacheKeepWarmState.served.values()]).toMatchObject([
      { route: { fastMode: true } },
    ]);
  });

  it.each(["whole", "limited", "forked", "engine"])(
    "tells request-boundary compaction whether the live chat is complete (%s)",
    async (kind) => {
      const { input, promptState } = createFixture({ pendingImageCount: 0 });
      const runtime = input.prepared.sessionRuntime;
      runtime.agentSession.compactionEnabled = true;
      input.attempt.trigger = "user";
      input.attempt.contextTokenBudget = 32_768;
      input.attempt.model = testModel;
      runtime.agentSession.activeSession.agent.state.messages = [
        { role: "user", content: "Older request", timestamp: 1 },
        createAssistant(testModel, "Older answer"),
      ];
      if (kind === "limited") {
        input.preparedStreamRuntime.history.windowedHistory = true;
      }
      if (kind === "engine") {
        input.preparedStreamRuntime.history.historyShortened = true;
      }
      using bounded = vi.spyOn(forkContext, "boundForkWorkingContext");
      if (kind === "forked") {
        input.preparedStreamRuntime.history.explicitChatFork = true;
        bounded.mockImplementationOnce((messages) => messages.slice(1));
        const context = mocks.preparePromptContext();
        mocks.preparePromptContext.mockReturnValue({
          ...context,
          previewHistoryForCurrentPrompt: (messages: unknown) => messages,
          projectHistoryForCurrentPrompt: (messages: unknown) => messages,
        });
      }
      using boundary = vi.spyOn(requestBoundary, "createRequestBoundaryCompaction");

      await runEmbeddedAttemptPromptPhase(input, promptState);
      expect(boundary).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ shortenedHistory: kind !== "whole" }),
      );
    },
  );

  it.each([
    { enabled: false, trigger: "user", operation: "attempt" },
    { enabled: true, trigger: "memory", operation: "attempt" },
    { enabled: true, trigger: "user", operation: "settled-tool-finalization" },
  ] as const)(
    "omits automatic compaction for $trigger with enabled=$enabled and operation=$operation",
    async ({ enabled, trigger, operation }) => {
      const { input, promptState } = createFixture({ pendingImageCount: 0 });
      input.prepared.sessionRuntime.agentSession.compactionEnabled = enabled;
      input.attempt.trigger = trigger;
      input.attempt.operation = operation;

      await runEmbeddedAttemptPromptPhase(input, promptState);

      expect(mocks.handlePromptError).not.toHaveBeenCalled();
      expect(mocks.submitPrompt).toHaveBeenCalledOnce();
      expect(mocks.submitPrompt.mock.calls[0]?.[0]).not.toHaveProperty("compactBeforeRequest");
    },
  );

  type FixtureInput = ReturnType<typeof createFixture>["input"];
  type FixtureTransport = FixtureInput["prepared"]["sessionRuntime"]["transport"];
  type FixtureAgent =
    FixtureInput["prepared"]["sessionRuntime"]["agentSession"]["activeSession"]["agent"];

  function setupDetachedMemoryFlush(params: {
    api?: FixtureInput["attempt"]["model"]["api"];
    contextTokenBudget: number;
    copiedCount: number;
    extraParams?: Record<string, unknown>;
    maxTokens: number;
    messages: AgentMessage[];
    preview: (messages: AgentMessage[]) => AgentMessage[];
    reserveTokens?: number;
    resolveOutputTokens?: FixtureTransport["resolveOutputTokens"];
    thinkingBudgets?: FixtureAgent["thinkingBudgets"];
    thinkingLevel?: FixtureAgent["state"]["thinkingLevel"];
  }) {
    const fixture = createFixture({ pendingImageCount: 0 });
    const { input } = fixture;
    input.attempt.trigger = "memory";
    input.attempt.sessionPersistence = "detached";
    input.attempt.model = {
      ...input.attempt.model,
      ...(params.api ? { api: params.api } : {}),
      contextWindow: params.contextTokenBudget,
      maxTokens: params.maxTokens,
    };
    if (params.reserveTokens !== undefined) {
      input.prepared.sessionRuntime.agentSession.settingsManager.getCompactionReserveTokens = () =>
        params.reserveTokens!;
    }
    const activeSession = input.prepared.sessionRuntime.agentSession.activeSession;
    activeSession.agent.state.tools = [];
    activeSession.agent.state.thinkingLevel = params.thinkingLevel ?? "off";
    activeSession.agent.thinkingBudgets = params.thinkingBudgets;
    if (params.extraParams) {
      input.prepared.sessionRuntime.transport.effectiveExtraParams = params.extraParams;
    }
    activeSession.agent.state.messages = forkContext.projectCopiedForkMessages(
      params.messages,
      new WeakSet(params.messages.slice(0, params.copiedCount)),
    );
    input.prepared.sessionRuntime.transport.resolveOutputTokens = params.resolveOutputTokens;
    const context = mocks.preparePromptContext();
    mocks.preparePromptContext.mockReturnValue({
      ...context,
      contextTokenBudget: params.contextTokenBudget,
      previewHistoryForCurrentPrompt: params.preview,
      projectHistoryForCurrentPrompt: (messages: AgentMessage[]) => messages,
    });
    return { ...fixture, activeSession };
  }

  function productionPreview(contextTokenBudget: number) {
    const perResultMaxChars = resolveLiveToolResultMaxChars({
      contextWindowTokens: contextTokenBudget,
    });
    return (history: AgentMessage[]) =>
      truncateOversizedToolResultsInMessages(
        history,
        contextTokenBudget,
        perResultMaxChars,
        resolveLiveToolResultAggregateMaxChars({
          contextWindowTokens: contextTokenBudget,
          perResultMaxChars,
        }),
        createToolResultPromptProjectionState(),
        true,
      ).messages;
  }

  function toolTurn(id: string, text: string, timestamp: number): AgentMessage[] {
    return [
      createAssistant(
        testModel,
        [{ type: "toolCall" as const, id, name: "read", arguments: {} }],
        "toolUse",
      ),
      makeTextToolResult(id, "read", text, false, timestamp),
    ];
  }

  it("keeps a fitting tool-heavy flush whole by sizing the truncated preview", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "Keep this decision.", timestamp: 1 },
      ...toolTurn("call-1", "x".repeat(48_000), 2),
      ...toolTurn("call-2", "y".repeat(48_000), 3),
      ...toolTurn("call-3", "z".repeat(48_000), 4),
      { role: "user", content: "Remember the recent decision.", timestamp: 5 },
      createAssistant(testModel, "Recent answer."),
    ];
    const fixture = setupDetachedMemoryFlush({
      contextTokenBudget: 32_000,
      copiedCount: 7,
      maxTokens: 1_024,
      messages,
      preview: productionPreview(32_000),
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    expect(fixture.activeSession.agent.state.messages).toHaveLength(messages.length);
    expect(JSON.stringify(fixture.activeSession.agent.state.messages)).toContain(
      "Keep this decision.",
    );
  });

  it("sizes a flush with the transport output reservation, not the catalog maximum", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "word ".repeat(80_000), timestamp: 1 },
      createAssistant(testModel, "Old answer."),
      { role: "user", content: "Remember the recent decision.", timestamp: 2 },
      createAssistant(testModel, "Recent answer."),
    ];
    const resolveOutputTokens = vi.fn(async () => 32_000);
    const fixture = setupDetachedMemoryFlush({
      contextTokenBudget: 200_000,
      copiedCount: 2,
      maxTokens: 128_000,
      messages,
      preview: (history) => history,
      resolveOutputTokens,
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    expect(resolveOutputTokens).toHaveBeenCalledWith(
      expect.objectContaining({ maxTokens: 128_000 }),
      {
        maxTokens: undefined,
        reasoning: "off",
        thinkingBudgets: undefined,
        hasTools: false,
      },
    );
    expect(fixture.activeSession.agent.state.messages).toHaveLength(messages.length);
  });

  it("keeps a fitting flush whole when the managed transport clamps the reply cap", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "word ".repeat(16_000), timestamp: 1 },
      createAssistant(testModel, "Old answer."),
      { role: "user", content: "Remember the recent decision.", timestamp: 2 },
      createAssistant(testModel, "Recent answer."),
    ];
    const resolveOutputTokens = vi.fn(async () => ({
      contextWindow: 31_999,
      maxTokens: 16_000,
      outputClamp: { contextWindow: 31_999, minimumTokens: 2_048 },
    }));
    const fixture = setupDetachedMemoryFlush({
      contextTokenBudget: 32_000,
      copiedCount: 2,
      maxTokens: 16_000,
      messages,
      preview: (history) => history,
      reserveTokens: 8_000,
      resolveOutputTokens,
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    expect(fixture.activeSession.agent.state.messages).toHaveLength(messages.length);
  });

  it("still applies the compaction reserve to an explicit chat fork", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "word ".repeat(16_000), timestamp: 1 },
      createAssistant(testModel, "Old answer."),
      { role: "user", content: "Remember the recent decision.", timestamp: 2 },
      createAssistant(testModel, "Recent answer."),
    ];
    const resolveOutputTokens = vi.fn(async () => ({
      contextWindow: 31_999,
      maxTokens: 16_000,
      outputClamp: { contextWindow: 31_999, minimumTokens: 2_048 },
    }));
    const fixture = setupDetachedMemoryFlush({
      contextTokenBudget: 32_000,
      copiedCount: 2,
      maxTokens: 16_000,
      messages,
      preview: (history) => history,
      reserveTokens: 8_000,
      resolveOutputTokens,
    });
    fixture.input.attempt.trigger = "user";
    fixture.input.attempt.sessionPersistence = undefined;
    fixture.input.preparedStreamRuntime.history.explicitChatFork = true;

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    expect(JSON.stringify(fixture.activeSession.agent.state.messages)).not.toContain("Old answer.");
    expect(JSON.stringify(fixture.activeSession.agent.state.messages)).toContain(
      "Remember the recent decision.",
    );
  });

  it("reserves the Anthropic thinking budget dispatch will add to the reply cap", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "word ".repeat(16_000), timestamp: 1 },
      createAssistant(testModel, "Old answer."),
      { role: "user", content: "Remember the recent decision.", timestamp: 2 },
      createAssistant(testModel, "Recent answer."),
    ];
    const resolveOutputTokens = vi.fn(
      async (
        _model: Parameters<NonNullable<FixtureTransport["resolveOutputTokens"]>>[0],
        options: Parameters<NonNullable<FixtureTransport["resolveOutputTokens"]>>[1],
      ) => ({
        maxTokens:
          (options.maxTokens ?? 0) +
          (options.reasoning === "high" && options.thinkingBudgets ? 16_384 : 0),
      }),
    );
    const fixture = setupDetachedMemoryFlush({
      api: "anthropic-messages",
      contextTokenBudget: 32_000,
      copiedCount: 2,
      extraParams: { maxTokens: 8_192 },
      maxTokens: 128_000,
      messages,
      preview: (history) => history,
      resolveOutputTokens,
      thinkingBudgets: { high: 16_384 },
      thinkingLevel: "high",
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    expect(resolveOutputTokens).toHaveBeenCalledWith(
      expect.objectContaining({ api: "anthropic-messages" }),
      {
        maxTokens: 8_192,
        reasoning: "high",
        thinkingBudgets: { high: 16_384 },
        hasTools: false,
      },
    );
    expect(JSON.stringify(fixture.activeSession.agent.state.messages)).not.toContain("Old answer.");
    expect(JSON.stringify(fixture.activeSession.agent.state.messages)).toContain(
      "Remember the recent decision.",
    );
  });

  it("re-sizes the retained suffix after aggregate tool-result projection grows it back", async () => {
    const messages: AgentMessage[] = [
      { role: "user", content: "ledger ".repeat(6_000), timestamp: 1 },
      ...toolTurn("call-1", "x".repeat(48_000), 2),
      { role: "user", content: "Middle decision. " + "note ".repeat(8_800), timestamp: 3 },
      ...toolTurn("call-2", "y".repeat(48_000), 4),
      { role: "user", content: "Later decision.", timestamp: 5 },
      ...toolTurn("call-3", "z".repeat(48_000), 6),
      ...toolTurn("call-4", "z".repeat(48_000), 7),
      ...toolTurn("call-5", "z".repeat(48_000), 8),
      { role: "user", content: "Remember the recent decision.", timestamp: 9 },
      createAssistant(testModel, "Recent answer."),
    ];
    const preview = (history: AgentMessage[]) => {
      const ledgerPresent = history.some(
        (message) => message.role === "toolResult" && message.toolCallId === "call-1",
      );
      return history.map((message) => {
        if (message.role !== "toolResult") {
          return message;
        }
        const kept = ledgerPresent && message.toolCallId === "call-2" ? 0 : 16_000;
        return {
          ...message,
          content: [{ type: "text" as const, text: "x".repeat(kept) }],
        };
      });
    };
    const fixture = setupDetachedMemoryFlush({
      contextTokenBudget: 32_000,
      copiedCount: messages.length - 2,
      maxTokens: 1_024,
      messages,
      preview,
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError).not.toHaveBeenCalled();
    const retained = fixture.activeSession.agent.state.messages;
    expect(JSON.stringify(retained)).not.toContain("Middle decision.");
    expect(JSON.stringify(retained)).toContain("Later decision.");
    expect(JSON.stringify(retained)).toContain("Remember the recent decision.");
  });

  it.each(["", "Required engine instructions. 中文。"])(
    "reuses assembly pressure through foreground preparation (%s)",
    async (systemPromptAddition) => {
      const fixture = createFixture({ pendingImageCount: 0 });
      const scan = vi.spyOn(cjk, "estimateStringTokenPressure");
      onTestFinished(() => scan.mockRestore());
      const systemPrompt = "Required instructions. 中文。".repeat(1000);
      const warn = vi.fn();
      const prepared = await prepareHarnessContextEnginePrompt({
        sessionId: "pressure-carry",
        modelId: "synthetic",
        promptBudget: { contextTokens: 100_000, reserveTokens: 77, systemPrompt, prompt: "hello" },
        messages: [],
        contextEngine: createContextEngine({
          info: { id: "legacy", name: "Synthetic assembly" },
          assemble: async () => ({ messages: [], estimatedTokens: 0, systemPromptAddition }),
        }),
        repairToolUseResultPairing: false,
        isOpenAIResponsesApi: false,
        warn,
      });
      expect(warn).not.toHaveBeenCalled();
      if (systemPromptAddition) {
        expect(prepared.systemPrompt).toContain(systemPromptAddition);
      }
      fixture.input.preparedStreamRuntime.history = prepared;
      fixture.input.prepared.sessionRuntime.state.systemPromptText = prepared.systemPrompt;
      const context = mocks.preparePromptContext();
      mocks.preparePromptContext.mockReturnValue({
        ...context,
        systemPromptForHook: prepared.systemPrompt,
      });
      await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);
      expect(mocks.handlePromptError.mock.calls.map(([input]) => input.error)).toEqual([]);
      expect(mocks.submitPrompt).toHaveBeenCalledOnce();
      expect(scan.mock.calls.filter(([text]) => text === systemPrompt)).toHaveLength(1);
      if (systemPromptAddition) {
        expect(scan.mock.calls.filter(([text]) => text === prepared.systemPrompt)).toHaveLength(1);
      }
    },
  );
  it.each([false, true])(
    "gates prepared prompt-path images before inference (block: %s)",
    async (block) => {
      const workspace = imageDirs.make("openclaw-image-gate-");
      const imagePath = path.join(workspace, "picture.png");
      const bytes = createSolidPngBuffer(2, 2, { r: 17, g: 33, b: 49 });
      await fs.writeFile(imagePath, bytes);
      const image: ImageContent = {
        type: "image",
        data: bytes.toString("base64"),
        mimeType: "image/png",
      };
      const fixture = createFixture();
      const model: Model = { ...testModel, input: ["text", "image"] };
      const { session, settingsManager, sessionManager } = await createTestSession({ model });
      const runtime = fixture.input.prepared.sessionRuntime;
      runtime.agentSession.activeSession = session;
      runtime.agentSession.settingsManager = settingsManager;
      runtime.sessionManager = sessionManager;
      runtime.toolResultPromptProjectionState = createToolResultPromptProjectionState();
      fixture.input.setup.effectiveWorkspace = workspace;
      fixture.input.setup.effectiveFsWorkspaceOnly = true;
      Object.assign(fixture.input.attempt, { model, workspaceDir: workspace });
      fixture.input.preparedStreamRuntime.promptActiveSession = (prompt, options) =>
        session.prompt(prompt, options);
      const context = expectDefined(mocks.preparePromptContext.getMockImplementation(), "context");
      mocks.preparePromptContext.mockImplementation(() => ({
        ...context(),
        promptForModel: "Inspect ./picture.png",
        promptForSession: "Inspect ./picture.png",
        runtimeContextMessageForCurrentTurn: undefined,
        promptSubmission: { prompt: "Inspect ./picture.png", runtimeOnly: false },
      }));
      const preparation = await vi.importActual<typeof import("./prompt-image-preparation.js")>(
        "./prompt-image-preparation.js",
      );
      mocks.preparePromptExecution.mockImplementation(
        preparation.prepareEmbeddedAttemptPromptExecution,
      );
      const submission = await vi.importActual<typeof import("./attempt-prompt-submit.js")>(
        "./attempt-prompt-submit.js",
      );
      mocks.submitPrompt.mockImplementation(submission.submitEmbeddedAttemptPrompt);
      let inspected: ImageContent[] | undefined;
      mocks.beforeAgentRun.mockImplementation(async (event: PluginHookBeforeAgentRunEvent) => {
        inspected = structuredClone(event.images);
        if (event.images?.length && block) {
          return { outcome: "block", reason: "Image policy", message: "Image blocked." };
        }
        await fs.unlink(imagePath);
        if (event.images?.[0]) {
          Object.assign(event.images[0], { data: "modified by hook" });
        }
        return { outcome: "pass" };
      });
      let submittedImages: unknown[] = [];
      streamMocks.streamSimple.mockImplementation((requestModel: Model, request: Context) => {
        submittedImages = request.messages.flatMap((message) =>
          Array.isArray(message.content)
            ? message.content.filter((part) => part.type === "image")
            : [],
        );
        return createAssistantResultStream(createAssistant(requestModel, "Done."));
      });

      mocks.handlePromptError.mockImplementation(async ({ error }: { error: unknown }) => {
        throw error;
      });
      await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

      expect(inspected).toEqual([image]);
      expect(streamMocks.streamSimple).toHaveBeenCalledTimes(block ? 0 : 1);
      expect(submittedImages).toEqual(block ? [] : [image]);
      if (block) {
        expect(fixture.input.state.beforeAgentRunBlockedBy).toBe("policy");
        expect(JSON.stringify(sessionManager.buildSessionContext().messages)).not.toContain(
          image.data,
        );
      }
    },
  );

  it("keeps the selected import runtime and writes measured usage to the transcript", async () => {
    const { input, promptState } = createFixture({ pendingImageCount: 0 });
    const manager = guardSessionManager(SessionManager.inMemory());
    input.prepared.sessionRuntime.sessionManager = manager;
    Object.assign(input.preparedStreamRuntime.stream, { subscription: { assistantTexts: [] } });
    const work = new MemoryScribeWork(["daily-notes"]);
    input.attempt.completionCheck = { unfinishedPlan: false, memoryScribe: work };
    input.attempt.agentHarnessRuntimeOverride = "openclaw";
    const run = vi.spyOn(work, "runSelected").mockResolvedValue({
      text: "Scribe status: done",
      usage: { input: 30, output: 5 },
      transcriptUsage: buildUsageWithNoCost({ input: 30, output: 5 }),
      modelIterations: 1,
    });
    await runEmbeddedAttemptPromptPhase(input, promptState);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ agentHarnessRuntimeOverride: "openclaw" }),
    );
    expect(manager.buildSessionContext().messages.at(-1)).toMatchObject({
      role: "assistant",
      usage: { totalTokens: 35 },
    });
  });

  it("submits an unchanged turn without a registered policy gate", async () => {
    const fixture = createFixture();
    const manager = guardSessionManager(SessionManager.inMemory());
    fixture.input.prepared.sessionRuntime.sessionManager = manager;
    fixture.input.prepared.sessionRuntime.agentSession.hookRunner = null;
    const write = vi.spyOn(fixture.input.sessionLock, "withOwnedTranscriptWrite");

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(fixture.readState().promptError).toBeNull();
    expect(mocks.submitPrompt).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
    expect(manager.buildSessionContext().messages).toEqual([]);
  });

  it("releases the hook history after the final preflight and before submitting the prompt", async () => {
    const fixture = createFixture();
    const history = [{ role: "user", content: "previous turn", timestamp: 1 }];
    const context = { ...mocks.preparePromptContext(), hookMessagesForCurrentPrompt: history };
    const projectionCounts: number[] = [];
    mocks.preparePromptContext.mockClear().mockReturnValue(context);
    mocks.preparePromptPreflight.mockImplementationOnce(async (call: PromptPreflightCall) => {
      projectionCounts.push(context.hookMessagesForCurrentPrompt.length);
      return call.state;
    });
    mocks.submitPrompt.mockImplementationOnce(async () => {
      projectionCounts.push(context.hookMessagesForCurrentPrompt.length);
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.beforeAgentRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ messages: history }),
      expect.anything(),
    );
    expect(mocks.preparePromptPreflight).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ hookMessagesForCurrentPrompt: history }),
    );
    expect(mocks.preparePromptContext).toHaveBeenCalledOnce();
    expect(mocks.submitPrompt).toHaveBeenCalledOnce();
    expect(projectionCounts).toEqual([1, 0]);
    expect(history).toHaveLength(1);
  });

  it("reuses the attempt during context assembly", async () => {
    const fixture = createFixture();
    const attemptFragments = [{ kind: "runtime-instruction" as const, text: "Turn instruction" }];
    fixture.input.attempt.runtimeContextFragments = attemptFragments;
    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    const [contextInput] = mocks.preparePromptContext.mock.calls[0]!;
    expect(contextInput.attempt).toBe(fixture.input.attempt);
    expect(fixture.input.attempt.runtimeContextFragments).toBe(attemptFragments);
    expect(mocks.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it("passes cloned prompt context to a policy without mutating a passing turn", async () => {
    const fixture = createFixture();
    const { activeSession } = fixture.input.prepared.sessionRuntime.agentSession;
    activeSession.agent.state.messages = [
      { role: "user", content: [{ type: "text", text: "original prompt" }], timestamp: 1 },
    ];
    Object.assign(fixture.input.attempt, {
      agentAccountId: "account-1",
      senderId: "sender-1",
      senderIsOwner: true,
    });
    const context = expectDefined(mocks.preparePromptContext.getMockImplementation(), "context");
    mocks.preparePromptContext.mockReturnValue({
      ...context(),
      hookMessagesForCurrentPrompt: activeSession.messages,
      promptForModel: "[media attached: /tmp/a.png (image/png)]\ninspect this",
      systemPromptForHook: "system prompt",
    });
    mocks.beforeAgentRun.mockImplementation(async (event: PluginHookBeforeAgentRunEvent) => {
      const first = event.messages[0];
      if (!isRecord(first) || first.role !== "user") {
        throw new Error("expected the fixture user message");
      }
      first.content = "mutated by hook";
      return { outcome: "pass" as const };
    });
    const write = vi.spyOn(fixture.input.sessionLock, "withOwnedTranscriptWrite");

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.beforeAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "[media attached: /tmp/a.png (image/png)]\ninspect this",
        systemPrompt: "system prompt",
        channelId: undefined,
        accountId: "account-1",
        senderId: "sender-1",
        senderIsOwner: true,
      }),
      expect.objectContaining({ runId: "run-1", agentId: "main", sessionId: "session-1" }),
    );
    expect(activeSession.messages[0]).toMatchObject({
      content: [{ type: "text", text: "original prompt" }],
    });
    expect(write).not.toHaveBeenCalled();
    expect(mocks.submitPrompt).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("persists a safe blocked turn (policy throws: %s)", async (throws) => {
    const fixture = createFixture();
    const manager = guardSessionManager(SessionManager.inMemory());
    fixture.input.prepared.sessionRuntime.sessionManager = manager;
    if (throws) {
      mocks.beforeAgentRun.mockRejectedValue(new Error("policy unavailable"));
    } else {
      mocks.beforeAgentRun.mockResolvedValue({
        outcome: "block",
        reason: "unsafe input",
        message: "Request blocked.",
      });
    }
    const write = vi.spyOn(fixture.input.sessionLock, "withOwnedTranscriptWrite");
    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);
    if (!throws) {
      await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);
    }
    const blockedBy = throws ? "before_agent_run" : "policy";
    const message = throws
      ? "Your message could not be sent: blocked by before_agent_run"
      : "Your message could not be sent: Request blocked. (blocked by policy)";
    expect(fixture.input.state.beforeAgentRunBlockedBy).toBe(blockedBy);
    expect(fixture.readState().promptError).toBeInstanceOf(Error);
    expect(fixture.readState().promptError).toHaveProperty("message", message);
    expect(mocks.beforeAgentRun).toHaveBeenCalledTimes(throws ? 1 : 2);
    expect(write).toHaveBeenCalledTimes(1);
    expect(mocks.submitPrompt).not.toHaveBeenCalled();
    const messages = manager.buildSessionContext().messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: message }],
      idempotencyKey: "hook-block:before_agent_run:user:run-1",
      __openclaw: { beforeAgentRunBlocked: { blockedBy, blockedAt: expect.any(Number) } },
    });
    expect(fixture.input.prepared.sessionRuntime.agentSession.activeSession.messages).toEqual(
      messages,
    );
  });

  it.each([true, false])(
    "retains only the latest foreground overflow facts (system hook: %s)",
    async (hooked) => {
      const { input, promptState } = createFixture({ pendingImageCount: 0 });
      const state = createEmbeddedRunContextRecoveryState();
      const accounting = state.beginAttempt(undefined);
      input.attempt.onCompactionRequestBudget = accounting.onCompactionRequestBudget;
      input.attempt.authProfileId = "one";
      if (hooked) {
        const assemble = expectDefined(
          mocks.preparePromptAssembly.getMockImplementation(),
          "prompt assembly",
        );
        mocks.preparePromptAssembly.mockImplementationOnce(async (...args) => ({
          ...(await assemble(...args)),
          hasSystemPromptHook: true as const,
        }));
      }
      mocks.submitPrompt.mockImplementationOnce(async (call: PromptSubmissionCall) => {
        expect(state.readOverflowSystemPrompt?.(input.attempt.model, "one")).toBe(
          hooked ? "system" : undefined,
        );
        const pressure = expectDefined(call.prepareRequestTokenPressure, "foreground pressure");
        pressure({ messages: [], systemPrompt: "After refresh" }, testModel);
        const budget = state.compactionRequestBudget;
        expect(budget).toBeDefined();
        pressure({ messages: [], systemPrompt: "Nested checkpoint" });
        expect(state.compactionRequestBudget).toBe(budget);
      });
      await runEmbeddedAttemptPromptPhase(input, promptState);
      expect(mocks.handlePromptError).not.toHaveBeenCalled();
      expect(mocks.submitPrompt).toHaveBeenCalledOnce();
      const read = state.readOverflowSystemPrompt;
      expect(read?.(testModel, "one")).toBe(hooked ? "After refresh" : undefined);
      expect(read?.(testModel, "two")).toBeUndefined();
      expect(read?.({ ...testModel, id: "fallback" }, "one")).toBeUndefined();
      expect(read?.({ ...testModel, provider: "other" }, "one")).toBeUndefined();
      expect(read?.({ ...testModel, baseUrl: "https://other.invalid" }, "one")).toBeUndefined();
      expect(
        read?.(
          {
            ...testModel,
            api: testModel.api === "openai-responses" ? "openai-completions" : "openai-responses",
          },
          "one",
        ),
      ).toBeUndefined();

      accounting.close();
      const controller = new AbortController();
      const next = state.beginAttempt(controller.signal);
      accounting.onCompactionRequestBudget(undefined, read);
      controller.abort();
      next.onCompactionRequestBudget(undefined, read);
      expect(state.readOverflowSystemPrompt).toBeUndefined();
    },
  );

  it("withholds prompt hooks and submission after its owner retires during context lookup", async () => {
    const fixture = createFixture();
    const admission = prepareSystemAgentRunAdmission({}, "prompt-owner", "main", "prompt-session");
    try {
      const admitted = await admission.admit("embedded");
      const prepareAssembly = expectDefined(
        mocks.preparePromptAssembly.getMockImplementation(),
        "prompt assembly fixture",
      );
      mocks.preparePromptAssembly.mockImplementationOnce(async (...args) => ({
        ...(await prepareAssembly(...args)),
        assertHostActive: resolveAdmittedRunActiveAssertion(admitted),
      }));
      const prepareContext = expectDefined(
        mocks.preparePromptContext.getMockImplementation(),
        "prompt context fixture",
      );
      const context = prepareContext();
      const lookup = createDeferred<typeof context>();
      const entered = createDeferred();
      mocks.preparePromptContext.mockImplementationOnce(() => {
        entered.resolve();
        return lookup.promise;
      });
      const pending = runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);
      await entered.promise;
      admission.close();
      lookup.resolve(context);
      await pending;
      expect(mocks.beforeAgentRun).not.toHaveBeenCalled();
      expect(mocks.submitPrompt).not.toHaveBeenCalled();
      expect(mocks.handlePromptError).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({
            message: "This agent run is no longer active. Start a new turn to retry.",
          }),
        }),
      );
    } finally {
      admission.close();
    }
  });

  it("keeps ordinary prompt state and ambient hooks out of settled-turn finalization", async () => {
    const fixture = createFixture();
    fixture.input.attempt.operation = "settled-tool-finalization";
    const sessionManager = SessionManager.inMemory();
    using promptStateLease = retainEmbeddedSessionPromptState("phase-finalization");
    const state = promptStateLease.state;
    const project = (systemPrompt: string) =>
      prepareSessionSystemPrompt({
        state,
        routeKey: "anthropic/claude-opus-5/anthropic-messages",
        systemPrompt,
        entries: sessionManager.getBranch(),
      });
    project("## Tools\nread, write").commit();
    await persistSessionSystemPrompt(state, (customType, data) =>
      sessionManager.appendCustomEntryAsync(customType, data),
    );
    project("## Tools\nread").commit();
    const before = structuredClone({
      series: state.systemPrompt,
      pending: state.pendingSystemPrompt,
    });
    const runtime = fixture.input.prepared.sessionRuntime;
    runtime.sessionManager = sessionManager;
    runtime.sessionPromptState = state;
    runtime.toolResultPromptProjectionState = state.toolResults;
    const submit = expectDefined(
      mocks.submitPrompt.getMockImplementation(),
      "prompt submission fixture",
    );
    mocks.submitPrompt.mockImplementation(async (input: PromptSubmissionCall) => {
      await input.persistToolResultProjections();
      return submit(input);
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(fixture.readState().promptError).toBeNull();
    expect(mocks.beforeAgentRun).not.toHaveBeenCalled();
    expect({ series: state.systemPrompt, pending: state.pendingSystemPrompt }).toEqual(before);
    expect(
      sessionManager
        .getBranch()
        .filter(
          (entry) => entry.type === "custom" && entry.customType === "openclaw.system-prompt",
        ),
    ).toHaveLength(1);
    expect(fixture.order).toEqual([
      "assembly",
      "context",
      "images",
      "google-cache",
      "observe",
      "preflight",
      "submit",
      "stop-steering",
    ]);
  });

  it("withholds llm_input and model submission when the notice handoff fails", async () => {
    const { input, promptState } = createFixture();
    const { observeEmbeddedAttemptPrompt } = await vi.importActual<
      typeof import("./attempt-prompt-support.js")
    >("./attempt-prompt-support.js");
    mocks.observePrompt.mockImplementationOnce(observeEmbeddedAttemptPrompt);
    const reader = vi.fn();
    input.prepared.sessionRuntime.agentSession.hookRunner = createHookRunner(
      createMockPluginRegistry([{ hookName: "llm_input", handler: reader }]),
    );
    const failure = new Error("Notice inbox is busy");
    await withScheduledNoticePrompt(
      input.attempt.runId,
      () => Promise.reject(failure),
      () => runEmbeddedAttemptPromptPhase(input, promptState),
    );
    expect(mocks.handlePromptError).toHaveBeenCalledWith(
      expect.objectContaining({ error: failure }),
    );
    expect(reader).not.toHaveBeenCalled();
    expect(mocks.submitPrompt).not.toHaveBeenCalled();
  });

  it("honors a tool-policy failure published during prompt assembly", async () => {
    const fixture = createFixture();
    const failure = new Error("explicit tool allowlist is empty");
    mocks.applyPromptToolsAllow.mockImplementationOnce(() => {
      fixture.input.prepared.toolCatalog.emptyExplicitToolAllowlistError = failure;
      return fixture.input.prepared.promptToolPolicy.current;
    });
    mocks.observePrompt.mockImplementationOnce((input: { skipPromptSubmission: boolean }) => ({
      skipPromptSubmission: input.skipPromptSubmission,
    }));

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(fixture.readState().promptError).toBe(failure);
    expect(fixture.readState().promptErrorSource).toBe("precheck");
    expect(mocks.submitPrompt).not.toHaveBeenCalled();
    expect(mocks.beforeAgentRun).not.toHaveBeenCalled();
  });

  it("reads yield state after submission fails and publishes abort state before recovery", async () => {
    const fixture = createFixture();
    const submissionError = new Error("submission failed");
    const yieldAbortSettled = Promise.resolve();
    mocks.submitPrompt.mockImplementation(async () => {
      fixture.order.push("submit");
      fixture.yieldState.yieldDetected = true;
      fixture.yieldState.yieldAbortSettled = yieldAbortSettled;
      fixture.yieldState.yieldMessage = "yield context";
      throw submissionError;
    });
    mocks.handlePromptError.mockImplementation(async (input: PromptErrorCall) => {
      fixture.order.push("prompt-error");
      expect(input.yieldDetected).toBe(true);
      expect(input.yieldAbortSettled).toBe(yieldAbortSettled);
      expect(input.yieldMessage).toBe("yield context");
      input.markYieldAborted();
      expect(fixture.readState()).toMatchObject({ aborted: false, cleanupYieldAborted: true });
      return {};
    });

    await expect(
      runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState),
    ).resolves.toEqual({
      promptStartedAt: expect.any(Number),
      transcriptLeafId: "leaf-1",
    });

    expect(fixture.order.slice(-3)).toEqual(["submit", "prompt-error", "stop-steering"]);
    expect(fixture.promptState.yieldAborted).toBe(true);
  });

  it.each([
    { kind: "timeout", phase: "prompt", source: "external" },
    { kind: "aborted", source: "external" },
  ] satisfies AgentRunAttemptTerminal[])(
    "preserves an external $kind when yield cleanup observes the same unwind",
    async (terminal) => {
      const fixture = createFixture();
      fixture.input.state.terminal = terminal;
      mocks.submitPrompt.mockRejectedValueOnce(new Error("yield unwind"));
      mocks.handlePromptError.mockImplementationOnce(async (input: PromptErrorCall) => {
        input.markYieldAborted();
        expect(fixture.input.state.terminal).toEqual(terminal);
        return {};
      });

      await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

      expect(fixture.input.state.terminal).toEqual(terminal);
      expect(fixture.promptState.yieldAborted).toBe(true);
    },
  );

  it("keeps a run-budget timeout failure-free for partial-output salvage", async () => {
    const fixture = createFixture();
    fixture.input.state.terminal = { kind: "timeout", phase: "prompt", source: "run_budget" };
    fixture.input.runAbortController.abort(new Error("request timed out"));
    mocks.handlePromptError.mockImplementationOnce(async (input: PromptErrorCall) => ({
      promptFailure: { error: input.error, source: "prompt" },
    }));

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.submitPrompt).not.toHaveBeenCalled();
    expect(fixture.readState().promptError).toBeNull();
    expect(fixture.readState().promptErrorSource).toBeNull();
  });

  it("records a provider failure that races a run-budget timeout", async () => {
    const fixture = createFixture();
    const providerError = new Error("provider failed");
    mocks.submitPrompt.mockImplementationOnce(async () => {
      fixture.input.state.terminal = { kind: "timeout", phase: "prompt", source: "run_budget" };
      fixture.input.runAbortController.abort(new Error("request timed out"));
      throw providerError;
    });
    mocks.handlePromptError.mockResolvedValueOnce({
      promptFailure: { error: providerError, source: "prompt" },
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(fixture.readState().promptError).toBe(providerError);
    expect(fixture.readState().promptErrorSource).toBe("prompt");
  });

  it("surfaces a plugin denial even when the transport consumes the error", async () => {
    const fixture = createFixture();
    const { runId } = fixture.input.attempt;
    onTestFinished(() => clearProviderPromptState(runId));
    const denial = new AgentHarnessModelRequestPolicyError();
    mocks.submitPrompt.mockImplementationOnce(async () => {
      getProviderPromptState(runId).policyDenial = denial;
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(fixture.readState().promptError).toBe(denial);
  });

  it("records a prompt assembly failure before context preparation", async () => {
    const fixture = createFixture();
    const invalidationError = new Error("prompt preparation failed");
    const prepareAssembly = expectDefined(
      mocks.preparePromptAssembly.getMockImplementation(),
      "prompt assembly fixture",
    );
    mocks.preparePromptAssembly.mockImplementationOnce(async (...args) => {
      await prepareAssembly(...args);
      throw invalidationError;
    });
    mocks.handlePromptError.mockImplementationOnce(async (input: PromptErrorCall) => {
      fixture.order.push("prompt-error");
      return { promptFailure: { error: input.error, source: "prompt" } };
    });

    await expect(
      runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState),
    ).resolves.toEqual({
      promptStartedAt: expect.any(Number),
      transcriptLeafId: null,
    });

    expect(fixture.readState().promptError).toBe(invalidationError);
    expect(mocks.preparePromptContext).not.toHaveBeenCalled();
    expect(mocks.submitPrompt).not.toHaveBeenCalled();
    expect(fixture.order).toEqual(["assembly", "prompt-error", "stop-steering"]);
  });
});
