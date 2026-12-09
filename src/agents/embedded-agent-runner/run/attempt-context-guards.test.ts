import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { createDiagnosticTraceContext } from "../../../infra/diagnostic-trace-context.js";
import type { AssistantMessage } from "../../../llm/types.js";
import { createAssistantMessageEventStream } from "../../../llm/utils/event-stream.js";
import { forceFullGc } from "../../../test-utils/retention.js";
import { clearBoundaryMaintenance, declineBoundaryMaintenance } from "../../context-pressure.js";
import { createCoreCodingTools } from "../../core-coding-tools.js";
import type { AgentMessage } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import { agentSessionDeferThresholdCompaction } from "../../sessions/agent-session-types.js";
import { SessionManager, type AgentSession } from "../../sessions/index.js";
import { boundSessionToolResult } from "../../sessions/session-tool-result-preparation.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { wrapStreamFnWithDiagnosticModelCallEvents } from "./attempt.model-diagnostic-events.js";
import { MidTurnPrecheckSignal } from "./midturn-precheck.js";

const hoisted = vi.hoisted(() => ({
  installContextEngineLoopHook: vi.fn(),
  installToolResultContextGuard: vi.fn(),
  invalidateComputerFrameIfMissing: vi.fn(),
  isCacheTtlEligibleProvider: vi.fn(() => false),
  readLastCacheTtlTimestamp: vi.fn(() => null as number | null),
}));

vi.mock("../tool-result-context-guard.js", () => ({
  installContextEngineLoopHook: hoisted.installContextEngineLoopHook,
  installToolResultContextGuard: hoisted.installToolResultContextGuard,
}));
vi.mock("../../tools/computer-tool-shared.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tools/computer-tool-shared.js")>()),
  invalidateComputerFrameIfMissing: hoisted.invalidateComputerFrameIfMissing,
}));
vi.mock("../cache-ttl.js", () => ({
  readCacheTtlEntries: () => [],
  isCacheTtlEligibleProvider: hoisted.isCacheTtlEligibleProvider,
  readLastCacheTtlTimestamp: hoisted.readLastCacheTtlTimestamp,
}));

import { installEmbeddedAttemptContextGuards } from "./attempt-setup.js";

function createInput(overrides: Record<string, unknown> = {}) {
  const activeSession = {
    agent: { transformContext: undefined },
  } as unknown as AgentSession;
  const settingsManager = {
    getBlockImages: vi.fn(() => false),
    getCompactionReserveTokens: vi.fn(() => 64),
  } as unknown as AgentSession["settingsManager"];
  return {
    activeSession,
    attempt: {
      config: {
        agents: { defaults: { compaction: { midTurnPrecheck: { enabled: true } } } },
      },
      contextTokenBudget: 1_024,
      model: { api: "anthropic-messages", contextWindow: 2_048 },
      modelId: "model-1",
      provider: "provider-1",
      sessionFile: "/tmp/session.jsonl",
    },
    computerContextEpoch: { value: 3 },
    dropThinkingBlocksForEstimate: false,
    effectiveWorkspace: "/tmp/workspace",
    getCompactionReplayEnabled: () => false,
    getServerToolClearingEnabled: () => false,
    toolResultPromptProjectionState: createToolResultPromptProjectionState(),
    repairToolUseResultPairing: false,
    sessionAgentId: "main",
    sessionManager: SessionManager.inMemory(),
    settingsManager,
    ...overrides,
  };
}

const cacheModel = makeProviderModelFixture({
  id: "claude-sonnet-4-6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "http://127.0.0.1:1",
  contextWindow: 2_048,
  maxTokens: 1_024,
});

function assistant(
  text: string,
  stopReason: AssistantMessage["stopReason"] = "stop",
  timestamp = 1,
): AssistantMessage {
  return makeAgentAssistantMessage({
    content: [{ type: "text", text }],
    api: cacheModel.api,
    provider: cacheModel.provider,
    model: cacheModel.id,
    stopReason,
    timestamp,
  });
}

function prunableHistory(): AgentMessage[] {
  return [
    { role: "user", content: "first", timestamp: 1 },
    assistant("a1"),
    makeTextToolResult("old-tool", "read", "x".repeat(5_000), false, 1),
    assistant("a2"),
    assistant("a3"),
    assistant("a4"),
  ];
}

describe("installEmbeddedAttemptContextGuards", () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.installContextEngineLoopHook.mockReturnValue(vi.fn());
    hoisted.installToolResultContextGuard.mockReturnValue(vi.fn());
    hoisted.isCacheTtlEligibleProvider.mockReturnValue(false);
    hoisted.readLastCacheTtlTimestamp.mockReturnValue(null);
  });

  it("retained cache-touch callbacks do not keep completed attempt continuations", async () => {
    const completed = Array.from({ length: 20 }, () => {
      const input = createInput();
      const continuation = { prompt: "continue", messages: prunableHistory() };
      const guards = installEmbeddedAttemptContextGuards({
        ...input,
        attempt: { ...input.attempt, continuation },
      } as never);
      guards.remove();
      return { callback: guards.recordCacheTouch, continuation: new WeakRef(continuation) };
    });
    const control = new WeakRef({});
    await nextTurn();
    forceFullGc();
    expect(control.deref()).toBeUndefined();
    expect(completed.filter(({ continuation }) => continuation.deref())).toHaveLength(0);
    for (const { callback } of completed) {
      callback(1);
    }
  });

  it("tracks mid-turn requests and restores attempt-local transforms", async () => {
    const input = createInput();
    const originalTransform = input.activeSession.agent.transformContext;
    const guards = installEmbeddedAttemptContextGuards(input as never);
    const request = {
      context: { messages: [{ role: "user" as const, content: "x".repeat(8_000), timestamp: 1 }] },
    };
    input.activeSession[agentSessionDeferThresholdCompaction] = true;
    await expect(
      guards.checkMidTurnPrecheck({
        context: { messages: [{ role: "user", content: "x".repeat(3_200), timestamp: 1 }] },
      }),
    ).resolves.toBeLessThan(1_024);
    expect(guards.takePendingMidTurnPrecheckRequest()).toBeNull();
    await expect(guards.checkMidTurnPrecheck(request)).rejects.toThrow(MidTurnPrecheckSignal);
    expect(guards.takePendingMidTurnPrecheckRequest()?.promptBudgetBeforeReserve).toBe(1_024);
    input.activeSession[agentSessionDeferThresholdCompaction] = false;
    await expect(guards.checkMidTurnPrecheck(request)).rejects.toThrow(MidTurnPrecheckSignal);
    expect(guards.takePendingMidTurnPrecheckRequest()).toMatchObject({
      route: "compact_only",
      promptBudgetBeforeReserve: 960,
    });
    expect(guards.takePendingMidTurnPrecheckRequest()).toBeNull();

    const messages: AgentMessage[] = [
      { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 },
    ];
    await input.activeSession.agent.transformContext?.(messages, new AbortController().signal);
    expect(hoisted.invalidateComputerFrameIfMissing).toHaveBeenCalledWith({
      contextEpoch: input.computerContextEpoch,
      imagesBlocked: false,
      messages,
    });

    const removeToolResultGuard = hoisted.installToolResultContextGuard.mock.results[0]?.value;
    guards.remove();
    expect(input.activeSession.agent.transformContext).toBe(originalTransform);
    expect(removeToolResultGuard).toHaveBeenCalledOnce();
  });

  it("hydrates current images and their failure notice before context transforms", async () => {
    const message: AgentMessage & { __openclaw: unknown } = {
      role: "user",
      content: [
        { type: "text", text: "inspect" },
        { type: "image", data: "%%%", mimeType: "image/png" },
      ],
      timestamp: 1,
      __openclaw: {
        media: [{ kind: "image" }],
        mediaImageLayout: { slots: [{ kind: "inline", factIndex: 0 }] },
      },
    };
    const original = JSON.stringify(message);
    const onCurrentTurnImageFailure = vi.fn();
    const input = createInput({
      onCurrentTurnImageFailure,
      attempt: {
        ...createInput().attempt,
        model: { ...cacheModel, input: ["text", "image"] },
      },
    });
    input.activeSession.agent.transformContext = async (messages) =>
      messages.map((entry) =>
        entry.role === "user" && Array.isArray(entry.content)
          ? {
              ...entry,
              content: entry.content.map((block) =>
                block.type === "text" ? { ...block, text: `transformed: ${block.text}` } : block,
              ),
            }
          : entry,
      );
    const guards = installEmbeddedAttemptContextGuards(input as never);
    try {
      const replay = await input.activeSession.agent.transformContext?.([message]);
      expect(onCurrentTurnImageFailure).toHaveBeenCalledWith(1);
      expect(replay?.[0]).toMatchObject({
        content: [
          { type: "text", text: "transformed: inspect" },
          {
            type: "text",
            text: expect.stringMatching(/^transformed: .*1.*image contents.*unavailable/s),
          },
        ],
      });
      expect(JSON.stringify(message)).toBe(original);
    } finally {
      guards.remove();
    }
  });

  it("composes context-engine and tool-result cleanup while exposing checkpoints", () => {
    const activeContextEngine = {
      info: { id: "test-engine", ownsCompaction: true },
    };
    const guards = installEmbeddedAttemptContextGuards(
      createInput({
        activeContextEngine,
        repairToolUseResultPairing: true,
      }) as never,
    );
    const loopOptions = hoisted.installContextEngineLoopHook.mock.calls[0]?.[0];
    loopOptions.onAfterTurnCheckpoint(17);

    expect(guards.getAfterTurnCheckpoint()).toBe(17);
    expect(loopOptions.modelId).toBe("model-1");
    expect(loopOptions.contextEngine).toBe(activeContextEngine);
    expect(loopOptions.repairAssembledMessages).toEqual(expect.any(Function));

    const removeLoopHook = hoisted.installContextEngineLoopHook.mock.results[0]?.value;
    const removeToolResultGuard = hoisted.installToolResultContextGuard.mock.results[0]?.value;
    guards.remove();
    expect(removeToolResultGuard).toHaveBeenCalledOnce();
    expect(removeLoopHook).toHaveBeenCalledOnce();
  });

  it("prices tool-loop assembly from the provider-measured request and honors it only after a settled batch", async () => {
    // Budget pricing reads only the agent's tool list from the session.
    const result = makeTextToolResult("t1", "read", "ok", false, 2);
    const activeSession = {
      agent: {
        transformContext: undefined,
        state: { tools: [], messages: [result], pendingToolCalls: new Set() },
      },
    } as unknown as AgentSession;
    const input = createInput({
      activeContextEngine: { info: { id: "test-engine", ownsCompaction: true } },
      activeSession,
      getSystemPrompt: () => "system",
      compactionEnabled: true,
    });
    input.attempt = { ...input.attempt, runId: "guards-run", model: cacheModel } as never;
    const guards = installEmbeddedAttemptContextGuards(input as never);
    const loop = hoisted.installContextEngineLoopHook.mock.calls[0]?.[0];
    const user = { role: "user" as const, content: "go", timestamp: 1 };
    const reply = assistant("reply");
    const measured = {
      ...reply,
      usage: {
        ...reply.usage,
        input: 900,
        output: 100,
        totalTokens: 1_000,
        contextUsage: { state: "available" as const, promptTokens: 900, totalTokens: 1_000 },
      },
    };

    expect(loop.getAssemblyBudget([user])).toMatchObject({
      contextWindowTokens: 1_024,
      reserveTokens: 64,
      source: "transcript_estimate",
      compactionDeclined: false,
    });
    const budget = loop.getAssemblyBudget([
      user,
      measured,
      makeTextToolResult("t1", "read", "ok", false, 2),
    ]);
    expect(budget).toMatchObject({ source: "provider_context_usage", measuredTokens: 1_000 });
    expect(budget.promptTokens).toBeGreaterThan(1_000);
    declineBoundaryMaintenance("guards-run");
    try {
      expect(loop.getAssemblyBudget([user]).compactionDeclined).toBe(true);
    } finally {
      clearBoundaryMaintenance("guards-run");
    }

    // This is the folded provider view. Settlement still uses host execution history.
    const context = { messages: [user] };
    loop.onCompactionRequest(true);
    await expect(
      guards.checkMidTurnPrecheck({ context, boundarySafe: () => false }),
    ).resolves.toBeLessThan(1_024);
    expect(guards.takePendingMidTurnPrecheckRequest()).toBeNull();
    await expect(
      guards.checkMidTurnPrecheck({ context, boundarySafe: () => true }),
    ).rejects.toThrow(MidTurnPrecheckSignal);
    expect(guards.takePendingMidTurnPrecheckRequest()).toMatchObject({
      pressure: "maintenance",
      engineCompactionRequested: true,
    });
    declineBoundaryMaintenance("guards-run");
    try {
      await expect(
        guards.checkMidTurnPrecheck({ context, boundarySafe: () => true }),
      ).resolves.toBeLessThan(1_024);
      expect(guards.takePendingMidTurnPrecheckRequest()).toBeNull();
      await expect(
        guards.checkMidTurnPrecheck({
          context: { messages: [{ ...user, content: "word ".repeat(4_000) }] },
          boundarySafe: () => true,
        }),
      ).rejects.toThrow(MidTurnPrecheckSignal);
      expect(guards.takePendingMidTurnPrecheckRequest()).toMatchObject({ pressure: "overflow" });
    } finally {
      clearBoundaryMaintenance("guards-run");
    }
  });

  it("spills bounded results where the attempt's read tool can open them", async () => {
    const huge = `${"row\n".repeat(30_000)}LAST`;
    const spillOwner = { agentId: "main", sessionKey: randomUUID() };
    const input = createInput({
      spillOwner,
      sessionManager: guardSessionManager(SessionManager.inMemory(), {
        contextWindowTokens: 200_000,
      }),
    });

    const guards = installEmbeddedAttemptContextGuards(input as never);
    const bounded = await boundSessionToolResult(input.sessionManager, {
      content: [{ type: "text", text: huge }],
      details: {},
    });
    guards.remove();

    const text = bounded.content[0]?.type === "text" ? bounded.content[0].text : "";
    const spill = isRecord(bounded.details) ? bounded.details.spill : undefined;
    const path = isRecord(spill) && typeof spill.path === "string" ? spill.path : "";
    onTestFinished(() => rm(path, { force: true }));
    expect(text.length).toBeLessThan(huge.length);
    expect(text).toMatch(/LAST$/u);
    expect(text).toContain(`Full output: ${path}`);
    const root = await mkdtemp(nodePath.join(tmpdir(), "spill-hook-workspace-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const read = createCoreCodingTools({
      codingRoot: root,
      containmentRoot: root,
      includeBaseCodingTools: true,
      shellTools: "disabled",
      workspaceOnly: true,
      readOnly: true,
      applyPatchEnabled: false,
      applyPatchWorkspaceOnly: true,
      execDefaults: {},
      processDefaults: {},
      spillOwner,
    }).find((tool) => tool.name === "read")!;
    const page = await read.execute("read-bounded-spill", { path, offset: 2, limit: 2 });
    expect(JSON.stringify(page.content)).toContain("row");
    expect(await boundSessionToolResult(input.sessionManager, page)).toBe(page);
  });

  it("does not inspect providers when attempt configuration is absent", () => {
    hoisted.isCacheTtlEligibleProvider.mockReturnValue(true);
    const input = createInput();
    input.attempt = { ...input.attempt, config: undefined as never };

    const guards = installEmbeddedAttemptContextGuards(input as never);

    expect(hoisted.isCacheTtlEligibleProvider).not.toHaveBeenCalled();
    expect(hoisted.readLastCacheTtlTimestamp).not.toHaveBeenCalled();
    guards.remove();
  });

  it("passes absent route opt-in to pruning eligibility", () => {
    const input = createInput();
    const model = {
      ...cacheModel,
      contextWindow: 2_048,
      provider: "openai",
      id: "gpt-4o",
      api: "openai-responses" as const,
      baseUrl: "https://proxy.example/v1",
      compat: { supportsPromptCacheKey: undefined },
      headers: { "x-test-private": "not-for-provider-hooks" },
    };
    input.attempt = {
      ...input.attempt,
      provider: "openai",
      modelId: model.id,
      model,
      config: { agents: { defaults: { contextPruning: { mode: "cache-ttl" } } } } as never,
    };
    const guards = installEmbeddedAttemptContextGuards(input as never);
    expect(hoisted.isCacheTtlEligibleProvider).toHaveBeenCalledExactlyOnceWith(
      "openai",
      "gpt-4o",
      "openai-responses",
      { baseUrl: model.baseUrl, supportsPromptCacheKey: undefined },
    );
    guards.remove();
  });

  it("refreshes pruning at successful request start, not stream completion", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const requestStart = 1_000_000;
    vi.setSystemTime(requestStart);
    hoisted.isCacheTtlEligibleProvider.mockReturnValue(true);
    hoisted.readLastCacheTtlTimestamp.mockReturnValue(requestStart - 310_000);
    const input = createInput();
    input.attempt = {
      ...input.attempt,
      contextTokenBudget: 10_000,
      config: { agents: { defaults: { contextPruning: { mode: "cache-ttl" } } } } as never,
    };
    const guards = installEmbeddedAttemptContextGuards(input as never);
    onTestFinished(guards.remove);
    const history = prunableHistory();
    const project = (messages: AgentMessage[]) =>
      input.activeSession.agent.transformContext!(messages, new AbortController().signal);
    expect(await project(history)).toEqual(history);
    const onSucceeded = vi.fn(guards.recordCacheTouch);
    const wrapped = wrapStreamFnWithDiagnosticModelCallEvents(
      () => {
        const stream = createAssistantMessageEventStream();
        vi.setSystemTime(Date.now() + 10_000);
        stream.push({ type: "done", reason: "toolUse", message: assistant("continue", "toolUse") });
        return stream;
      },
      {
        runId: "cache-ttl-clock",
        provider: cacheModel.provider,
        model: cacheModel.id,
        trace: createDiagnosticTraceContext(),
        nextCallId: () => "cache-ttl-request",
        onSucceeded,
      },
    );
    await (await wrapped(cacheModel, { messages: [] })).result();
    expect(onSucceeded).toHaveBeenCalledExactlyOnceWith(requestStart);
    vi.setSystemTime(requestStart + 20_000);
    const expanded = [
      ...history,
      makeTextToolResult("new-tool", "read", "y".repeat(10_000), false, Date.now()),
    ];
    expect(await project(expanded)).toEqual(expanded);
    await (await wrapped(cacheModel, { messages: [] })).result();
    expect(onSucceeded).toHaveBeenCalledTimes(2);
    expect(onSucceeded).toHaveBeenLastCalledWith(requestStart + 20_000);
    vi.setSystemTime(requestStart + 320_000);
    const expired = await project(expanded);
    expect(JSON.stringify(expired)).toContain("[Tool result trimmed:");
    expect(expired).not.toEqual(expanded);
    expect(JSON.stringify(history)).toContain("x".repeat(5_000));
  });

  it.each([false, true])(
    "keeps cache-TTL tool-loop bytes stable with server clearing=%s",
    async (serverClearing) => {
      const now = Date.now();
      hoisted.isCacheTtlEligibleProvider.mockReturnValue(true);
      hoisted.readLastCacheTtlTimestamp.mockReturnValue(now - 300_000);
      const input = createInput({
        activeContextEngine: { info: { id: "test-engine", ownsCompaction: true } },
        getServerToolClearingEnabled: () => serverClearing,
      });
      const earlierProjection = "[trimmed by an earlier client-side prune]";
      if (serverClearing) {
        // A projection made before this route took over (proxy/OAuth turn, or restored
        // from the transcript marker) must keep replaying under server clearing.
        const key = "tool:old-tool:1";
        input.toolResultPromptProjectionState.replacements.set(key, {
          content: [{ type: "text", text: earlierProjection }],
          cacheTtl: "soft",
        });
        input.toolResultPromptProjectionState.sourceHashByKey.set(
          key,
          createHash("sha256")
            .update(JSON.stringify(["x".repeat(5_000)]))
            .digest("base64url"),
        );
        input.toolResultPromptProjectionState.frozen.add(key);
      }
      input.attempt = {
        ...input.attempt,
        config: { agents: { defaults: { contextPruning: { mode: "cache-ttl" } } } } as never,
        model: { api: "anthropic-messages", contextWindow: 2_048 },
        modelId: "claude-sonnet-4-6",
        provider: "anthropic",
      };
      const originalTransform = vi.fn(async (messages: AgentMessage[]) => messages);
      input.activeSession.agent.transformContext = originalTransform;
      let engineMessages: AgentMessage[] | undefined;
      hoisted.installContextEngineLoopHook.mockImplementation(({ agent }) => {
        const previous = agent.transformContext;
        agent.transformContext = async (messages: AgentMessage[], signal: AbortSignal) => {
          const projected = await previous(messages, signal);
          engineMessages = projected;
          return projected;
        };
        return vi.fn(() => {
          agent.transformContext = previous;
        });
      });
      const messages = prunableHistory();

      const guards = installEmbeddedAttemptContextGuards(input as never);
      await input.activeSession.agent.transformContext?.(messages, new AbortController().signal);
      const firstTool = engineMessages?.find((message) => message.role === "toolResult");
      expect(firstTool?.content[0]).toMatchObject({
        type: "text",
        text: serverClearing ? earlierProjection : expect.stringContaining("[Tool result trimmed:"),
      });

      await input.activeSession.agent.transformContext?.(messages, new AbortController().signal);
      const secondTool = engineMessages?.find((message) => message.role === "toolResult");
      expect(secondTool?.content).toEqual(firstTool?.content);

      guards.remove();
      expect(input.activeSession.agent.transformContext).toBe(originalTransform);
    },
  );
});
