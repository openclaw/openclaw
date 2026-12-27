import fs from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../../test/helpers/image-fixtures.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import {
  buildAgentMessageFromConversationEntries,
  type ConversationEntry,
} from "../../../gateway/agent-prompt.js";
import type { Context, ImageContent, Model, SimpleStreamOptions } from "../../../llm/types.js";
import type { PluginHookBeforeAgentRunEvent } from "../../../plugins/hook-types.js";
import { createUserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.js";
import { closeOpenClawAgentDatabasesForTest } from "../../../state/openclaw-agent-db.js";
import {
  prepareSystemAgentRunAdmission,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import type { AgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { createContextEngine } from "../../harness/context-engine-lifecycle.test-support.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  createAssistantResultStream,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  streamMocks,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import type { CompactionRequestBudget } from "../../sessions/compaction/preparation.types.js";
import { estimateCompactionHistoryTokens } from "../../sessions/context-token-pressure.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import {
  createToolResultPromptProjectionState,
  retainEmbeddedSessionPromptState,
  clearEmbeddedSessionPromptStates,
  prepareSessionSystemPrompt,
  persistSessionSystemPrompt,
} from "../session-prompt-state.js";
import { runEmbeddedAttemptPromptPhase } from "./attempt-prompt-phase.js";
import type {
  PromptPreflightCall,
  PromptSubmissionCall,
} from "./attempt-prompt-phase.test-support.js";
import { prepareEmbeddedAttemptSessionBoundary } from "./attempt-session-prepare.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";

// Register the shared module mocks before importing any runtime dependency.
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
      input.attempt.sessionForkRequest = { ownOutputLimit: false };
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
    const entries = [
      { role: "user", entry: { sender: "User", body: kind === "edited" ? "Where?" : original } },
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
        // Approval binds prepared bytes, even if the source disappears or a hook edits its copy.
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

  it.each([
    { name: "direct", enabled: true, supportsStore: true, proxy: false, clientCompacts: false },
    { name: "disabled", enabled: false, supportsStore: true, proxy: false, clientCompacts: true },
    { name: "no store", enabled: true, supportsStore: false, proxy: false, clientCompacts: true },
    { name: "proxy", enabled: true, supportsStore: true, proxy: true, clientCompacts: true },
    {
      name: "checkpoint defaults",
      enabled: undefined,
      supportsStore: true,
      proxy: false,
      clientCompacts: false,
      seeded: true,
    },
    {
      name: "checkpoint client summary",
      enabled: false,
      supportsStore: true,
      proxy: false,
      clientCompacts: true,
      seeded: true,
    },
  ])("preserves Responses threshold ownership ($name)", async (test) => {
    const fixture = createFixture({ pendingImageCount: 0 });
    const model = {
      ...testModel,
      provider: "openai",
      baseUrl: test.proxy ? "https://example.test/v1" : "https://api.openai.com/v1",
      contextWindow: test.seeded ? 16_384 : 1_000_000,
      maxTokens: test.seeded ? 1_024 : testModel.maxTokens,
      compat: { supportsStore: test.supportsStore },
    };
    const seededManager = SessionManager.inMemory();
    if (test.seeded) {
      await seededManager.appendMessageAsync({
        role: "user",
        content: "Read the marker.",
        timestamp: 1,
      });
      await seededManager.appendMessageAsync(
        createAssistant(
          model,
          [{ type: "toolCall", id: "read-marker", name: "read", arguments: {} }],
          "toolUse",
        ),
      );
      await seededManager.appendMessageAsync({
        role: "toolResult",
        toolCallId: "read-marker",
        toolName: "read",
        content: [{ type: "text", text: "TOOL-MEMORY-1234 " + "source context ".repeat(1_000) }],
        isError: false,
        timestamp: 2,
      });
      // The live checkpoint fixture lowers its cap to saved total usage plus 1,024.
      await seededManager.appendMessageAsync(createAssistant(model, "STORED", "stop", 15_359));
    }
    const { session, settingsManager, sessionManager } = await createTestSession({
      model,
      sessionManager: seededManager,
      settingsManager: SettingsManager.inMemory({
        compaction: {
          enabled: true,
          reserveTokens: test.seeded ? 4_096 : 20_000,
          ...(test.seeded ? { keepRecentTokens: 1_024 } : {}),
        },
        retry: { enabled: false },
      }),
    });
    let clientCompactions = 0;
    session.subscribe((event) => {
      if (event.type === "compaction_start") {
        clientCompactions += 1;
      }
    });
    const runtime = fixture.input.prepared.sessionRuntime;
    runtime.agentSession.activeSession = session;
    runtime.agentSession.settingsManager = settingsManager;
    runtime.sessionManager = sessionManager;
    using promptStateLease = retainEmbeddedSessionPromptState("phase-server-threshold");
    runtime.sessionPromptState = promptStateLease.state;
    runtime.toolResultPromptProjectionState = promptStateLease.state.toolResults;
    runtime.state.systemPromptText = session.systemPrompt;
    runtime.transport.compactionReplayEnabled = true;
    runtime.transport.effectiveExtraParams = {
      responsesServerCompaction: test.enabled,
      responsesCompactEndpoint: false,
      responsesCompactThreshold: 900_000,
    };
    Object.assign(fixture.input.attempt, {
      model,
      provider: model.provider,
      modelId: model.id,
      config: {},
      sessionId: "phase-server-threshold",
    });
    fixture.input.preparedStreamRuntime.promptActiveSession = (prompt, options) =>
      session.prompt(prompt, options);
    const context = expectDefined(mocks.preparePromptContext.getMockImplementation(), "context");
    mocks.preparePromptContext.mockImplementation(() => ({
      ...context(),
      contextTokenBudget: model.contextWindow,
      runtimeContextMessageForCurrentTurn: buildRuntimeContextCustomMessage("Runtime facts"),
      systemPromptForHook: session.systemPrompt,
    }));
    const { submitEmbeddedAttemptPrompt } = await vi.importActual<
      typeof import("./attempt-prompt-submit.js")
    >("./attempt-prompt-submit.js");
    mocks.submitPrompt.mockImplementation(submitEmbeddedAttemptPrompt);
    let checkpointBeforeResponse = false;
    streamMocks.streamSimple.mockImplementation((requestModel: Model, requestContext: Context) => {
      const summarizing = requestContext.systemPrompt?.includes("context summarization assistant");
      if (!summarizing && test.seeded) {
        checkpointBeforeResponse = sessionManager
          .getBranch()
          .some(
            (entry) => entry.type === "compaction" && entry.summary.includes("TOOL-MEMORY-1234"),
          );
      }
      return createAssistantResultStream(
        createAssistant(
          requestModel,
          summarizing ? "The durable marker is TOOL-MEMORY-1234." : "Done.",
          "stop",
          test.seeded ? 100 : 800_000,
        ),
      );
    });

    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

    expect(mocks.handlePromptError.mock.calls.map(([input]) => input.error)).toEqual([]);
    expect(session.messages.filter((message) => message.role === "assistant")).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ stopReason: "error" })]),
    );
    if (test.seeded) {
      expect(checkpointBeforeResponse).toBe(test.clientCompacts);
      expect(
        sessionManager.getBranch().filter((entry) => entry.type === "compaction"),
      ).toHaveLength(test.clientCompacts ? 1 : 0);
    } else {
      expect(streamMocks.streamSimple).toHaveBeenCalledOnce();
    }
    expect(clientCompactions > 0).toBe(test.clientCompacts);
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

  it.each([
    { appendOnlyRuntimeContext: true, queued: false },
    { appendOnlyRuntimeContext: false, queued: false },
    { appendOnlyRuntimeContext: true, queued: true },
    { appendOnlyRuntimeContext: false, queued: true },
  ])(
    "budgets submitted context with a recorded carrier (appendOnly=$appendOnlyRuntimeContext, queued=$queued)",
    async ({ appendOnlyRuntimeContext, queued }) => {
      const fixture = createFixture({ pendingPrompt: "hello", pendingImageCount: 0 });
      const currentUser = {
        role: "user" as const,
        content: "hello",
        timestamp: 1,
        idempotencyKey: "current:user",
        __openclaw: { modelPromptProjection: { version: 1, text: "hello" } },
      };
      const oldCarrier = buildRuntimeContextCustomMessage("Previously recorded context");
      const nextCarrier = buildRuntimeContextCustomMessage(
        "New transient context. ".repeat(queued ? 1 : 200),
      );
      if (!oldCarrier || !nextCarrier) {
        throw new Error("Expected both runtime carriers");
      }
      const manager = SessionManager.inMemory();
      if (queued) {
        manager.appendMessage({
          role: "user",
          content: "Earlier project archive. ".repeat(1_500),
          timestamp: 1,
        });
        manager.appendMessage(
          createAssistant(testModel, [
            { type: "text", text: "Recorded project facts. ".repeat(900) },
          ]),
        );
        manager.appendMessage({
          role: "user",
          content: "Current project archive. ".repeat(1_500),
          timestamp: 3,
        });
        const priorInput = Math.ceil(
          JSON.stringify(
            manager.buildSessionContext().messages.map((message) => {
              if (message.role !== "user" && message.role !== "assistant") {
                throw new Error("Expected seeded user/assistant history");
              }
              return { role: message.role, content: message.content };
            }),
          ).length / 4,
        );
        const priorText = "Recorded current facts. ".repeat(800);
        const prior = createAssistant(
          testModel,
          [{ type: "text", text: priorText }],
          "stop",
          priorInput,
        );
        prior.usage.output = Math.ceil(priorText.length / 4);
        prior.usage.totalTokens = priorInput + prior.usage.output;
        prior.usage.contextUsage = {
          state: "available",
          promptTokens: priorInput,
          totalTokens: prior.usage.totalTokens,
        };
        expect(prior.usage.totalTokens).toBeGreaterThan(24_576);
        expect(prior.usage.totalTokens).toBeLessThan(testModel.contextWindow!);
        manager.appendMessage(prior);
      }
      manager.appendMessage(currentUser);
      manager.appendCustomMessageEntry(
        oldCarrier.customType,
        oldCarrier.content,
        oldCarrier.display,
        oldCarrier.details,
      );
      const { session, settingsManager } = await createTestSession({
        sessionManager: manager,
        ...(queued
          ? {
              settingsManager: SettingsManager.inMemory({
                compaction: { enabled: true, reserveTokens: 8_192, keepRecentTokens: 20_000 },
                retry: { enabled: false },
              }),
            }
          : {}),
      });
      const queuedContext = "Queued project material. ".repeat(1_120).trim();
      const queuedMessage = {
        role: "custom" as const,
        customType: "test.ordinary-queued-context",
        content: queuedContext,
        display: false,
        timestamp: 1,
      };
      if (queued) {
        await session.sendCustomMessage(queuedMessage, { deliverAs: "nextTurn" });
      }
      const recorder = createUserTurnTranscriptRecorder({
        message: currentUser,
        target: () => undefined,
      });
      recorder.markRuntimePersisted(currentUser);
      const { sessionRuntime } = fixture.input.prepared;
      sessionRuntime.agentSession.activeSession = session;
      sessionRuntime.agentSession.settingsManager = settingsManager;
      sessionRuntime.sessionManager = manager;
      sessionRuntime.preparedUserTurnMessage = currentUser;
      sessionRuntime.state.systemPromptText = session.systemPrompt;
      fixture.input.attempt = {
        ...fixture.input.attempt,
        model: testModel,
        provider: testModel.provider,
        modelId: testModel.id,
        config: {},
        userTurnTranscriptRecorder: recorder,
      };
      fixture.input.attempt.sessionId = "phase-context-replay";
      using promptStateLease = retainEmbeddedSessionPromptState(fixture.input.attempt.sessionId);
      const sessionPromptState = promptStateLease.state;
      sessionRuntime.sessionPromptState = sessionPromptState;
      sessionRuntime.toolResultPromptProjectionState = sessionPromptState.toolResults;
      sessionRuntime.transcriptPolicy.appendOnlyRuntimeContext = appendOnlyRuntimeContext;
      fixture.input.preparedStreamRuntime.promptActiveSession = (prompt, options) =>
        session.prompt(prompt, options);
      await prepareEmbeddedAttemptSessionBoundary({
        activeSession: session,
        appendOnlyRuntimeContext,
        attempt: fixture.input.attempt,
        getUserTranscriptContexts: () => undefined,
        isRawModelRun: false,
        preparedUserTurnMessage: currentUser,
        sessionManager: manager,
        setActiveSessionSystemPrompt: (prompt) => {
          session.agent.state.systemPrompt = prompt;
        },
      });
      const context = mocks.preparePromptContext.getMockImplementation()!;
      mocks.preparePromptContext.mockImplementation((...args) => ({
        ...context(...args),
        contextTokenBudget: testModel.contextWindow,
        runtimeContextMessageForCurrentTurn: nextCarrier,
        systemPromptForHook: session.systemPrompt,
      }));
      const budgets: CompactionRequestBudget[] = [];
      fixture.input.attempt.onCompactionRequestBudget = (budget) => {
        if (budget) {
          budgets.push(budget);
        }
      };
      const { submitEmbeddedAttemptPrompt } = await vi.importActual<
        typeof import("./attempt-prompt-submit.js")
      >("./attempt-prompt-submit.js");
      mocks.submitPrompt.mockImplementation(submitEmbeddedAttemptPrompt);
      const requests: string[] = [];
      const requestTokens: number[] = [];
      streamMocks.streamSimple.mockImplementation(
        (model: Model, providerContext: Context, options?: SimpleStreamOptions) => {
          const wire = JSON.stringify({
            system: providerContext.systemPrompt,
            tools: providerContext.tools,
            messages: providerContext.messages.map(({ role, content }) => ({ role, content })),
          });
          const tokens = Math.ceil(wire.length / 4);
          const foreground = !session.isCompacting;
          if (foreground) {
            requests.push(JSON.stringify(providerContext.messages));
            requestTokens.push(tokens);
          }
          const text = foreground
            ? "done"
            : "Project archive summary. "
                .repeat(700)
                .slice(0, (options?.maxTokens ?? model.maxTokens) * 4);
          const response = createAssistant(model, [{ type: "text", text }], "stop", tokens);
          response.usage.output = Math.ceil(text.length / 4);
          response.usage.totalTokens = tokens + response.usage.output;
          response.usage.contextUsage = {
            state: "available",
            promptTokens: tokens,
            totalTokens: response.usage.totalTokens,
          };
          expect(response.usage.totalTokens).toBeLessThanOrEqual(model.contextWindow!);
          return createAssistantResultStream(response);
        },
      );

      await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

      expect(mocks.handlePromptError.mock.calls.map(([input]) => input.error)).toEqual([]);
      expect(fixture.readState().promptError).toBeNull();
      expect(requests).toHaveLength(1);
      if (queued) {
        const captured = budgets[0]!;
        const completePendingTokens =
          captured.pendingTokens + estimateCompactionHistoryTokens([queuedMessage]);
        expect(
          captured.contextWindow -
            captured.reserveTokens -
            captured.fixedTokens -
            completePendingTokens,
        ).toBeGreaterThan(0);
        expect(requests[0]).toContain(queuedContext);
        expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
        expect(requestTokens[0], JSON.stringify({ requestTokens, budgets })).toBeLessThanOrEqual(
          testModel.contextWindow! - settingsManager.getCompactionReserveTokens(),
        );
      }
      expect(requests[0]).toContain(
        appendOnlyRuntimeContext ? "Previously recorded context" : "New transient context.",
      );
      expect(requests[0]).not.toContain(
        appendOnlyRuntimeContext ? "New transient context." : "Previously recorded context",
      );
      if (appendOnlyRuntimeContext) {
        expect(budgets[0]?.pendingTokens).toBeLessThan(nextCarrier.content.length / 4);
      } else {
        expect(budgets[0]?.pendingTokens).toBeGreaterThan(nextCarrier.content.length / 4);
      }
      expect(budgets.at(-1)).toMatchObject({ pendingTokens: 0, pendingQueuedContextTokens: 0 });
    },
  );

  it.each([
    {
      persisted: true,
      skip: false,
      pendingPrompt: "",
      pendingImageCount: 1,
      expectedKey: "current:user",
    },
  ])(
    "captures pending text/images and exact ingress identity (persisted=$persisted, skip=$skip, images=$pendingImageCount)",
    async ({ persisted, skip, pendingPrompt, pendingImageCount, expectedKey }) => {
      const fixture = createFixture({ pendingPrompt, pendingImageCount });
      const { activeSession } = fixture.input.prepared.sessionRuntime.agentSession;
      const currentUser = {
        role: "user" as const,
        content: pendingPrompt,
        timestamp: 1,
        idempotencyKey: "current:user",
      };
      const recorder = createUserTurnTranscriptRecorder({
        message: { ...currentUser, idempotencyKey: "draft:user" },
        target: async () => undefined,
      });
      if (persisted) {
        recorder.markRuntimePersisted(currentUser);
      }
      fixture.input.attempt.userTurnTranscriptRecorder = recorder;
      fixture.input.attempt.skipPreparedUserTurnMessage = skip;
      const budgets: CompactionRequestBudget[] = [];
      fixture.input.attempt.onCompactionRequestBudget = (budget) => {
        if (budget) {
          budgets.push(budget);
        }
      };
      const tool = {
        name: "read",
        label: "Read",
        description: "Read a file",
        parameters: Type.Object({ path: Type.String() }),
        execute: async () => ({ content: [], details: {} }),
      };
      activeSession.agent.state.tools = [tool];
      let compacting = false;
      Object.defineProperty(activeSession, "isCompacting", { get: () => compacting });
      mocks.preparePromptPreflight.mockImplementation(async (input: PromptPreflightCall) => {
        expect(budgets).toHaveLength(1);
        expect(budgets[0]).toMatchObject({ contextWindow: 32_000, reserveTokens: 77 });
        expect(budgets[0]?.pendingTokens).toBeGreaterThan(0);
        expect(budgets[0]?.pendingUserIdempotencyKey).toBe(expectedKey);
        return input.state;
      });
      mocks.submitPrompt.mockImplementation(async (submission: PromptSubmissionCall) => {
        expect(submission.compactionRequestBudget).toBe(budgets[0]);
        const context = {
          systemPrompt: "Current foreground context. ".repeat(200),
          messages: [],
          tools: [{ ...tool, description: "Complete schema guidance. ".repeat(100) }],
        };
        submission.prepareRequestTokenPressure!(context);
        expect(budgets).toHaveLength(2);
        expect(budgets[1]).toMatchObject({
          contextWindow: 32_000,
          reserveTokens: 77,
          pendingTokens: 0,
        });
        expect(budgets[1]?.fixedTokens).toBeGreaterThan(budgets[0]?.fixedTokens ?? 0);
        expect(budgets[1]?.pendingUserIdempotencyKey).toBeUndefined();
        compacting = true;
        submission.prepareRequestTokenPressure!({
          systemPrompt: "Separate summarizer",
          messages: [],
          tools: [],
        });
        expect(budgets).toHaveLength(2);
        compacting = false;
      });

      await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);

      expect(mocks.handlePromptError.mock.calls.map(([input]) => input.error)).toEqual([]);
      expect(fixture.readState().promptError).toBeNull();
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
          error: expect.objectContaining({ message: "admitted run authority is no longer active" }),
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
    runtime.transcriptPolicy.inHistorySystemUpdates = true;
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
