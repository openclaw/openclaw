import * as crypto from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, beforeEach, expect, it, vi } from "vitest";
import { model } from "../../../../packages/agent-core/src/agent-loop.test-support.js";
import { configureAiTransportHost, getAiTransportHost } from "../../../../packages/ai/src/host.js";
import {
  anthropicModel,
  anthropicEvents,
  createAnthropicResponse,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { createAnthropicMessagesTransportStreamFn } from "../../../../packages/ai/src/transports/anthropic-transport-stream.js";
import { createAssistantOutput } from "../../../../packages/ai/src/transports/assistant-output.js";
import { convertResponsesMessages } from "../../../../packages/ai/src/transports/openai-responses-replay-messages-internal.js";
import { awaitGateBeforeSettlement, createDeferred } from "../../../../test/helpers/promise.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { freezeTranscriptSnapshot } from "../../../config/sessions/transcript-snapshot.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { boundContextEngineAssembly } from "../../../context-engine/bounded-context.js";
import { LegacyContextEngine } from "../../../context-engine/legacy.js";
import * as engineRegistry from "../../../context-engine/registry.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
  isPlainData,
} from "../../../shared/immutable-data.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import { createContextEngine } from "../../harness/context-engine-lifecycle.test-support.js";
import { promptCacheKeepWarmState } from "../../prompt-cache-keep-warm-candidates.js";
import type { AgentMessage } from "../../runtime/index.js";
import { createCompactionRequestBudget } from "../../sessions/compaction/request-budget.js";
import { estimateVariableRequestTokens } from "../../sessions/context-token-pressure.js";
import { convertToLlm } from "../../sessions/messages.js";
import { buildInitialContext } from "../../sessions/session-manager-codec.js";
import { sessionManagerReadInitialContext } from "../../sessions/session-manager-current-turn.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { resolveTranscriptPolicy } from "../../transcript-policy.js";
import type { TranscriptPolicy } from "../../transcript-policy.types.js";
import { transformTransportMessages } from "../../transport-message-transform.js";
import {
  beginPromptCacheObservation,
  clearPromptCacheObservations,
} from "../prompt-cache-observability.js";
import { createPromptCacheRequestObserver } from "../prompt-cache-request-observer.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptHistory } from "./attempt-history-prepare.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import { boundForkWorkingContext } from "./fork-working-context.js";
import { shouldPreemptivelyCompactBeforePrompt } from "./preemptive-compaction.js";

// mock-isolation: Count repeated history hashing while preserving native digests.
vi.mock("node:crypto", { spy: true });

const mocks = vi.hoisted(() => ({
  readEntry:
    vi.fn<
      typeof import("../../../config/sessions/session-entry-read-runtime.js").readSessionEntryInWorker
    >(),
  readSummaries:
    vi.fn<
      typeof import("../../../config/sessions/session-entry-read-runtime.js").readSessionEntrySummariesInWorker
    >(),
  updateEntry:
    vi.fn<typeof import("../../../config/sessions/session-accessor.js").patchSessionEntryCore>(),
  /** Replay rewrites tool call ids, as strict provider id formats do. */
  rewriteCallIds: { on: false },
  /** Replay runs the production sanitizer and turn validation. */
  realReplay: { on: false },
}));
const rewriteCallId = (id: string) => id.replaceAll("_", "");

vi.mock("../../../config/sessions/session-entry-read-runtime.js", () => ({
  readSessionEntryInWorker: mocks.readEntry,
  readSessionEntrySummariesInWorker: mocks.readSummaries,
}));
vi.mock("../../../config/sessions/session-accessor.js", () => ({
  patchSessionEntryCore: mocks.updateEntry,
  loadSessionEntry: () => {
    throw new Error("main-thread entry read");
  },
  listSessionEntriesReadOnly: () => {
    throw new Error("main-thread hierarchy read");
  },
}));
// mock-isolation: Keep normalization real while isolating recovery-history setup.
vi.mock("../replay-history.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../replay-history.js")>();
  return {
    ...actual,
    sanitizeSessionHistory: async (params: Parameters<typeof actual.sanitizeSessionHistory>[0]) => {
      if (mocks.realReplay.on) {
        return await actual.sanitizeSessionHistory(params);
      }
      const { messages } = params;
      return mocks.rewriteCallIds.on
        ? messages.map((message) =>
            message.role === "toolResult"
              ? { ...message, toolCallId: rewriteCallId(message.toolCallId) }
              : message.role === "assistant"
                ? {
                    ...message,
                    content: message.content.map((part) =>
                      part.type === "toolCall" ? { ...part, id: rewriteCallId(part.id) } : part,
                    ),
                  }
                : message,
          )
        : [...messages];
    },
    validateReplayTurns: async (params: Parameters<typeof actual.validateReplayTurns>[0]) =>
      mocks.realReplay.on ? await actual.validateReplayTurns(params) : params.messages,
  };
});

function createFixture() {
  const messages: AgentMessage[] = [{ role: "user", content: "Continue", timestamp: 1 }];
  const agent = { state: { messages } };
  const entry: SessionEntry = {
    sessionId: "parent-session",
    updatedAt: 1,
    quotaSuspension: {
      schemaVersion: 1,
      suspendedAt: Date.now(),
      state: "resuming",
      reason: "quota_exhausted",
      failedProvider: "test-provider",
      failedModel: "test-model",
      summary: "Delegate the remaining work",
    },
  };
  const input = {
    attempt: {
      model: { api: "test", id: "test-model" },
      modelId: "test-model",
      provider: "test-provider",
      sessionId: entry.sessionId,
      sessionKey: "agent:main:main",
      config: { session: { store: "/tmp/s11-hierarchy/sessions.json" } },
    },
    prepared: {
      sessionRuntime: {
        agentSession: {
          activeSession: {
            agent,
            get messages() {
              return agent.state.messages;
            },
          },
          settingsManager: SettingsManager.inMemory(),
        },
        boundary: {},
        sessionManager: { getSessionTarget: () => undefined },
        toolResultPromptProjectionState: createToolResultPromptProjectionState(),
        transcriptPolicy: {},
        transport: {},
        state: { systemPromptText: "System prompt" },
      },
      toolCatalog: { toolSearchRunPlan: {} },
    },
    setup: {
      sessionAgentId: "main",
      effectiveWorkspace: "/tmp/s11-hierarchy",
      prepStages: createStageTimingTracker(() => 0),
    },
  } as Parameters<typeof prepareEmbeddedAttemptHistory>[0];
  const controller = new AbortController();
  const assertActive = () => controller.signal.throwIfAborted();
  mocks.readEntry.mockResolvedValue(entry);
  const summaries = [
    {
      sessionKey: "agent:main:subagent:child",
      entry: {
        sessionId: "child-session",
        updatedAt: 1,
        spawnedBy: entry.sessionId,
        subagentRole: "orchestrator" as const,
        status: "done" as const,
      },
    },
    {
      sessionKey: "agent:main:subagent:other",
      entry: { sessionId: "unrelated", updatedAt: 1, spawnedBy: "another-parent" },
    },
  ];
  mocks.readSummaries.mockResolvedValue(summaries);
  mocks.updateEntry.mockResolvedValue(entry);
  return { input, entry, summaries, agent, messages, controller, assertActive };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.rewriteCallIds.on = false;
  mocks.realReplay.on = false;
});

it.each(["operator", "channel", "spawn", "reset", "rewind"] as const)(
  "budgets only a copied prefix in a %s child without rewriting its transcript",
  async (via) => {
    const fixture = createFixture();
    fixture.input.attempt.sessionKey =
      via === "channel" ? "agent:main:fork:channel" : "agent:main:dashboard:child";
    const reply = createAssistantOutput(model);
    reply.content = [{ type: "text", text: "Blue was chosen." }];
    const original = [
      { role: "user" as const, content: "Archived ledger. ".repeat(2_000), timestamp: 1 },
      { role: "user" as const, content: "Choose blue.", timestamp: 2 },
      reply,
      { role: "user" as const, content: "Child-only follow-up", timestamp: 2 },
    ];
    const id = fixture.entry.sessionId;
    const manager = SessionManager.fromEntries([
      {
        type: "session",
        version: 3,
        id,
        parentSession: "parent",
        inheritedThrough: ["r2"],
        cwd: "/synthetic",
      },
      ...original.map((message, index) => ({
        type: "message",
        id: "r" + index,
        parentId: index ? "r" + (index - 1) : null,
        message,
      })),
    ]);
    if (via === "reset") {
      await manager.appendResetBoundaryAsync("reset", "r3");
    }
    const before = JSON.stringify(manager.getPersistedEntries());
    fixture.agent.state.messages = (await manager[sessionManagerReadInitialContext]()).messages;
    Object.assign(fixture.input.prepared.sessionRuntime, { sessionManager: manager });
    mocks.readEntry.mockResolvedValue({
      sessionId: id,
      updatedAt: 1,
      forkSource: {
        sessionId: "p",
        sessionKey: "parent",
        ...(via === "rewind" ? { entryId: "cut" } : {}),
      },
      createdVia: via === "reset" || via === "rewind" ? "operator" : via,
    });
    const prepared = await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const budget = createCompactionRequestBudget({
      contextWindow: 2_048,
      reserveTokens: 0,
      systemPrompt: "Instructions",
      pendingPrompt: "Continue",
      tools: [{ name: "read", description: "Read", parameters: {} }],
    });
    const history = prepared.explicitChatFork
      ? boundForkWorkingContext(fixture.agent.state.messages, budget, 512)
      : fixture.agent.state.messages;
    if (via === "spawn" || via === "rewind") {
      expect(history).toHaveLength(4);
    } else if (via === "reset") {
      expect(prepared.explicitChatFork).toBeUndefined();
      expect(history).toMatchObject([original[3]]);
    } else {
      expect(history).toMatchObject(original.slice(1));
    }
    expect(JSON.stringify(manager.getPersistedEntries())).toBe(before);
  },
);

it("publishes restored assistant history without rehashing it on later model requests", async () => {
  const fixture = createFixture();
  mocks.readEntry.mockResolvedValue(undefined);
  const restored = createAssistantOutput(model);
  restored.content = [
    {
      type: "toolCall",
      id: "call_restored",
      name: "lookup",
      arguments: { nested: { key: "saved" } },
    },
  ];
  fixture.messages.push(restored);
  const wire = (message: Extract<AgentMessage, { role: "assistant" }>) =>
    JSON.stringify(convertResponsesMessages(model, { messages: [message] }, new Set()));
  const before = wire(restored);
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  const published = fixture.agent.state.messages.find((message) => message.role === "assistant");
  assert(published?.role === "assistant");
  expect(wire(published)).toBe(before);
  const observer = createPromptCacheRequestObserver(
    { sessionId: "restored-history", streamStrategy: "test" },
    () => {},
  );
  await observer.onModelRequest(model, { messages: [published] });
  for (let turn = 0; turn < 3; turn++) {
    vi.mocked(crypto.hash).mockClear();
    await observer.onModelRequest(model, { messages: [published] });
    expect(crypto.hash).not.toHaveBeenCalled();
  }
});

it("rebuilds the switch view for a cache-read fork under its source session", async () => {
  const run = async (
    fork: Record<string, unknown>,
    tools: { capability?: string[]; built?: string[] } = {},
    entry?: Awaited<ReturnType<typeof mocks.readEntry>>,
  ) => {
    const fixture = createFixture();
    mocks.readEntry.mockResolvedValue(entry);
    const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    for (let turn = 0; turn < 40; turn++) {
      const assistant = createAssistantOutput(previous);
      assistant.content = [{ type: "text", text: `answer ${turn} ${"a".repeat(4_000)}` }];
      fixture.messages.push({ role: "user", content: `question ${turn}`, timestamp: 2 }, assistant);
    }
    Object.assign(fixture.input.prepared.sessionRuntime, {
      sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
    });
    Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
      capabilityToolNames: new Set(tools.capability),
      replayAllowedToolNames: new Set(tools.built),
    });
    Object.assign(fixture.input.attempt, {
      sessionKey: "agent:main:fork-1",
      sandboxSessionKey: "agent:main:main",
      sessionPersistence: "detached",
      ...fork,
    });
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    return fixture.agent.state.messages;
  };
  // A prewarm sends the prefix the source session's switched turns cached, and looks up the
  // held summary under the source's transcript binding.
  const sourceTarget = {
    agentId: "main",
    sessionKey: "agent:main:main",
    sessionId: "parent-session",
    storePath: "/tmp/s11-hierarchy/sessions.json",
  };
  const heldGet = vi.spyOn(promptCacheKeepWarmState.held, "get");
  // Tool Search defers sessions_history, so the pin lacks it; the prewarm executes nothing.
  const pin = { prefix: "pinned", tools: [{ name: "tool_search" }] };
  const prewarmFork = { sessionForkRequest: { cachePrewarm: true, sourceTarget, pin } };
  const prewarm = await run(prewarmFork, { built: ["sessions_history", "tool_search"] });
  expect(JSON.stringify(prewarm[0])).toContain("Session agent:main:main.");
  expect(prewarm.length).toBeLessThan(81);
  // The prewarm executes no tool, yet renders the lookup guidance its source's turn sent.
  const foreground = await run(
    { sessionKey: "agent:main:main", sessionPersistence: undefined },
    { capability: ["sessions_history", "tool_search"] },
  );
  expect(JSON.stringify(foreground[0])).toContain("sessions_history");
  expect(prewarm[0]).toEqual(foreground[0]);
  expect(prewarm.length).toBe(foreground.length);
  expect(heldGet).toHaveBeenCalledWith(expect.any(String), sourceTarget);
  // A copied chat fork's turns bypass the view, so its prewarm does too.
  const copiedFork = {
    sessionId: "parent-session",
    updatedAt: 1,
    forkSource: { sessionId: "p", sessionKey: "parent" },
    createdVia: "operator" as const,
  };
  expect(await run(prewarmFork, {}, copiedFork)).toHaveLength(81);
  // An idle summary (cached reply) and other detached forks read the whole history.
  expect(await run({ sessionForkRequest: { cachedReply: true } })).toHaveLength(81);
  expect(await run({})).toHaveLength(81);
  heldGet.mockRestore();
});

it("sends a switch view that the configured transcript byte limit's later cut keeps whole", async () => {
  const fixture = createFixture();
  const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
  fixture.messages.splice(0, fixture.messages.length, {
    role: "user",
    content: "GOAL: ship the handoff",
    timestamp: 1,
  });
  for (let turn = 0; turn < 40; turn++) {
    const assistant = createAssistantOutput(previous);
    // Signatures spend no model-facing bytes but count in the serialized limit.
    assistant.content = [
      { type: "thinking", thinking: "t", thinkingSignature: "s".repeat(3_000) },
      { type: "text", text: `answer ${turn} ${"a".repeat(1_000)}` },
    ];
    fixture.messages.push({ role: "user", content: `question ${turn}`, timestamp: 2 }, assistant);
  }
  const limit = 24_000;
  Object.assign(fixture.input.attempt, {
    config: {
      ...fixture.input.attempt.config,
      agents: { defaults: { compaction: { maxActiveTranscriptBytes: limit } } },
    },
  });
  Object.assign(fixture.input.prepared.sessionRuntime, {
    sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
  });
  Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
    capabilityToolNames: new Set(["sessions_history"]),
    replayAllowedToolNames: new Set(["sessions_history"]),
  });
  const transcript = [...fixture.messages];
  const switched = { ...anthropicModel, provider: "test-provider", id: "test-model" };
  // The switch request, then the new model's growing replies on later turns.
  for (let turn = 0; turn < 8; turn++) {
    const pending: AgentMessage = { role: "user", content: `follow-up ${turn}`, timestamp: 3 };
    fixture.agent.state.messages = [...transcript, pending];
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const sent = fixture.agent.state.messages;
    expect(JSON.stringify(sent[0])).toContain("[OpenClaw context handoff]");
    expect(JSON.stringify(sent[1])).toContain("GOAL: ship the handoff");
    // The legacy engine's later cut applies the same limit to the history before the pending turn.
    const history = sent.slice(0, -1);
    expect(
      boundContextEngineAssembly({ messages: history, estimatedTokens: 0 }, limit).messages,
    ).toEqual(history);
    const answer = createAssistantOutput(switched);
    answer.content = [{ type: "text", text: `reply ${turn} ${"b".repeat(3_000)}` }];
    transcript.push(pending, answer);
  }
});

it.each([
  { pendingBytes: 16_000, turns: 40 },
  { pendingBytes: 30_000, turns: 40 },
  // The history before it fits, so nothing is packed; the admitted turn still bypasses the cut.
  { pendingBytes: 30_000, turns: 2 },
  // A fresh chat: the first model's only replies are the reads inside the admitted turn.
  { pendingBytes: 30_000, turns: 0 },
])(
  "sends a fallback's admitted $pendingBytes-byte tool turn once after $turns turns",
  async ({ pendingBytes, turns }) => {
    const fixture = createFixture();
    mocks.readEntry.mockResolvedValue(undefined);
    const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    fixture.messages.splice(0, fixture.messages.length, {
      role: "user",
      content: "GOAL: ship the handoff",
      timestamp: 1,
    });
    for (let turn = 0; turn < turns; turn++) {
      const assistant = createAssistantOutput(previous);
      assistant.content = [{ type: "text", text: `answer ${turn} ${"a".repeat(1_000)}` }];
      fixture.messages.push({ role: "user", content: `question ${turn}`, timestamp: 2 }, assistant);
    }
    // The fallback's admitted turn: the user's request and the tool batch it already completed.
    const user = {
      role: "user" as const,
      content: "Read both files.",
      idempotencyKey: "turn",
      timestamp: 3,
    };
    const half = "r".repeat(Math.floor(pendingBytes / 2));
    // The failed model ran them; the fallback continues the turn.
    const [call, result] = completedRead("read-1", half, previous);
    const [secondCall, secondResult] = completedRead("read-2", half, previous);
    const pending = [user, call, result, secondCall, secondResult];
    fixture.messages.push(...pending);
    const limit = 24_000;
    using byteLimit = vi.spyOn(engineRegistry, "resolveContextEngineTranscriptByteLimit");
    byteLimit.mockReturnValue(limit);
    Object.assign(fixture.input, {
      activeContextEngine: new LegacyContextEngine(),
      resolveActiveContextEnginePluginId: () => "legacy",
      agentDir: "/tmp/s11-hierarchy/agent",
    });
    Object.assign(fixture.input.setup, { effectiveCwd: "/tmp/s11-hierarchy/task" });
    Object.assign(fixture.input.attempt, {
      replayCurrentTranscript: true,
      userTurnTranscriptRecorder: { getAdmissionReceipt: () => ({ idempotencyKey: "turn" }) },
      contextTokenBudget: 64_000,
      config: {
        ...fixture.input.attempt.config,
        agents: { defaults: { compaction: { maxActiveTranscriptBytes: limit } } },
      },
    });
    Object.assign(fixture.input.prepared.sessionRuntime, {
      sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
    });
    Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
      capabilityToolNames: new Set(["sessions_history"]),
      replayAllowedToolNames: new Set(["sessions_history"]),
    });
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const sent = fixture.agent.state.messages;
    // The final cut kept the pointer (when packed) and the goal, and the admitted turn follows
    // once, whole.
    const packed = turns > 2;
    if (packed) {
      expect(JSON.stringify(sent[0])).toContain("[OpenClaw context handoff]");
    }
    expect(JSON.stringify(sent[packed ? 1 : 0])).toContain("GOAL: ship the handoff");
    expect(sent.slice(-pending.length)).toEqual([
      user,
      call,
      expect.objectContaining({ toolCallId: "read-1" }),
      secondCall,
      expect.objectContaining({ toolCallId: "read-2" }),
    ]);
    expect(
      sent.filter((message) => Reflect.get(message, "idempotencyKey") === "turn"),
    ).toHaveLength(1);
    expect(sent.filter((message) => Reflect.get(message, "toolCallId") === "read-1")).toHaveLength(
      1,
    );
    const history = sent.slice(0, -pending.length);
    expect(
      boundContextEngineAssembly({ messages: history, estimatedTokens: 0 }, limit).messages,
    ).toEqual(history);
  },
);

it.each([
  { name: "a one-turn DM window", dmHistoryLimit: 1 },
  { name: "no channel window", dmHistoryLimit: undefined },
])(
  "keeps a fallback's steered two-batch turn whole and once past $name",
  async ({ dmHistoryLimit }) => {
    const fixture = createFixture();
    mocks.readEntry.mockResolvedValue(undefined);
    const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const earlier = createAssistantOutput(previous);
    earlier.content = [{ type: "text", text: "earlier answer" }];
    fixture.messages.splice(
      0,
      fixture.messages.length,
      { role: "user", content: "GOAL: ship the handoff", timestamp: 1 },
      earlier,
    );
    // The failed model ran a tool batch, took a steer and ran a second batch; the fallback
    // continues the same admitted turn.
    const user = {
      role: "user" as const,
      content: "Read both files.",
      idempotencyKey: "turn",
      timestamp: 3,
    };
    const [call, result] = completedRead("read-1", "first", previous);
    const steer = {
      role: "user" as const,
      content: "Also check the tests.",
      timestamp: 4,
      __openclaw: { steerTargetRunId: "run-1" },
    };
    const [secondCall, secondResult] = completedRead("read-2", "second", previous);
    const pending = [user, call, result, steer, secondCall, secondResult];
    fixture.messages.push(...pending);
    Object.assign(fixture.input, {
      activeContextEngine: new LegacyContextEngine(),
      resolveActiveContextEnginePluginId: () => "legacy",
      agentDir: "/tmp/s11-hierarchy/agent",
    });
    Object.assign(fixture.input.setup, { effectiveCwd: "/tmp/s11-hierarchy/task" });
    Object.assign(fixture.input.attempt, {
      sessionKey: "agent:main:telegram:direct:peer",
      replayCurrentTranscript: true,
      userTurnTranscriptRecorder: { getAdmissionReceipt: () => ({ idempotencyKey: "turn" }) },
      config: {
        ...fixture.input.attempt.config,
        channels: { telegram: { dmHistoryLimit } },
      },
    });
    Object.assign(fixture.input.prepared.sessionRuntime, {
      sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
    });
    Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
      capabilityToolNames: new Set(["sessions_history"]),
      replayAllowedToolNames: new Set(["sessions_history"]),
    });
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const sent = fixture.agent.state.messages;
    expect(JSON.stringify(sent[0])).toContain("GOAL: ship the handoff");
    expect(sent.slice(-pending.length)).toEqual([
      user,
      call,
      expect.objectContaining({ toolCallId: "read-1" }),
      steer,
      secondCall,
      expect.objectContaining({ toolCallId: "read-2" }),
    ]);
    for (const [key, value] of [
      ["idempotencyKey", "turn"],
      ["toolCallId", "read-1"],
      ["toolCallId", "read-2"],
    ] as const) {
      expect(sent.filter((message) => Reflect.get(message, key) === value)).toHaveLength(1);
    }
    expect(sent.filter((message) => message === steer)).toHaveLength(1);
  },
);

it.each([
  { engine: "legacy", bytes: 80_000 },
  { engine: "none", bytes: 80_000 },
  { engine: "legacy", bytes: 1_000 },
  { engine: "none", bytes: 1_000 },
])(
  "bounds a $bytes-byte request a silent reply answered before a switch ($engine engine)",
  async ({ engine, bytes }) => {
    mocks.realReplay.on = true;
    const fixture = createFixture();
    mocks.readEntry.mockResolvedValue(undefined);
    const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const earlier = createAssistantOutput(previous);
    earlier.content = [{ type: "text", text: "earlier answer" }];
    const request = { role: "user" as const, content: "R".repeat(bytes), timestamp: 2 };
    // Replay drops the silent reply, which leaves the request beside the admitted turn.
    const silent = createAssistantOutput(previous);
    silent.content = [{ type: "text", text: "NO_REPLY" }];
    const user = {
      role: "user" as const,
      content: "Next request",
      idempotencyKey: "turn",
      timestamp: 3,
    };
    fixture.messages.splice(
      0,
      fixture.messages.length,
      { role: "user", content: "GOAL: ship the handoff", timestamp: 1 },
      earlier,
      request,
      silent,
      user,
    );
    if (engine === "legacy") {
      Object.assign(fixture.input, {
        activeContextEngine: new LegacyContextEngine(),
        resolveActiveContextEnginePluginId: () => "legacy",
        agentDir: "/tmp/s11-hierarchy/agent",
      });
      Object.assign(fixture.input.setup, { effectiveCwd: "/tmp/s11-hierarchy/task" });
    }
    Object.assign(fixture.input.attempt, {
      replayCurrentTranscript: true,
      userTurnTranscriptRecorder: { getAdmissionReceipt: () => ({ idempotencyKey: "turn" }) },
      contextTokenBudget: 64_000,
    });
    Object.assign(fixture.input.prepared.sessionRuntime, {
      sessionManager: SessionManager.inMemory("/tmp/s11-hierarchy"),
    });
    Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
      capabilityToolNames: new Set(["sessions_history"]),
      replayAllowedToolNames: new Set(["sessions_history"]),
    });
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const sent = fixture.agent.state.messages;
    const texts = sent.map((message) => JSON.stringify(message));
    expect(texts.some((text) => text.includes("NO_REPLY"))).toBe(false);
    expect(sent.at(-1)).toEqual(user);
    expect(
      sent.filter((message) => Reflect.get(message, "idempotencyKey") === "turn"),
    ).toHaveLength(1);
    if (bytes > 64_000) {
      // The request is history the cap bounds, not part of the admitted turn.
      expect(texts[0]).toContain("[OpenClaw context handoff]");
      expect(texts.some((text) => text.includes(request.content))).toBe(false);
    } else {
      expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
      expect(sent.flatMap((message) => (message.role === "user" ? [message.content] : []))).toEqual(
        ["GOAL: ship the handoff", request.content, user.content],
      );
    }
  },
);

async function prepareSanitizedTurn(
  engine: "legacy" | "none",
  transcript: AgentMessage[],
  idempotencyKey: unknown = Reflect.get(transcript.at(-1)!, "idempotencyKey"),
  maxActiveTranscriptBytes?: number,
  transcriptPolicy?: TranscriptPolicy,
) {
  mocks.realReplay.on = true;
  const fixture = createFixture();
  mocks.readEntry.mockResolvedValue(undefined);
  fixture.messages.splice(0, fixture.messages.length, ...transcript);
  if (engine === "legacy") {
    Object.assign(fixture.input, {
      activeContextEngine: new LegacyContextEngine(),
      resolveActiveContextEnginePluginId: () => "legacy",
      agentDir: "/tmp/s11-hierarchy/agent",
    });
    Object.assign(fixture.input.setup, { effectiveCwd: "/tmp/s11-hierarchy/task" });
  }
  Object.assign(fixture.input.attempt, {
    replayCurrentTranscript: true,
    userTurnTranscriptRecorder: { getAdmissionReceipt: () => ({ idempotencyKey }) },
    contextTokenBudget: 64_000,
    ...(maxActiveTranscriptBytes === undefined
      ? {}
      : {
          config: {
            ...fixture.input.attempt.config,
            agents: { defaults: { compaction: { maxActiveTranscriptBytes } } },
          },
        }),
  });
  Object.assign(fixture.input.prepared.sessionRuntime, {
    sessionManager: SessionManager.inMemory("/tmp/s11-hierarchy"),
    transport: { effectiveExtraParams: {} },
    ...(transcriptPolicy ? { transcriptPolicy } : {}),
  });
  Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
    capabilityToolNames: new Set(["sessions_history"]),
    replayAllowedToolNames: new Set(["sessions_history"]),
  });
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  return fixture.agent.state.messages;
}

it.each(["legacy", "none"] as const)(
  "keeps a request a silent reply answered out of the switched model's later turns (%s engine)",
  async (engine) => {
    const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const answer = (writer: typeof previous, text: string) =>
      Object.assign(createAssistantOutput(writer), { content: [{ type: "text", text }] });
    const ask = (key: string, content: string, timestamp: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp,
    });
    const request = ask("request", "R".repeat(80_000), 3);
    const transcript: AgentMessage[] = [
      ask("goal", "GOAL: ship the handoff", 1),
      answer(previous, "earlier answer"),
      request,
      // Replay drops the silent reply, which leaves the request beside the switched turn.
      answer(previous, "NO_REPLY"),
      ask("turn-1", "First request after the switch", 5),
    ];
    const sent: AgentMessage[][] = [];
    for (const turn of [2, 3, 4]) {
      if (turn > 2) {
        transcript.push(
          answer(current, `answer ${turn - 1}`),
          ask(`turn-${turn - 1}`, `Request ${turn - 1}`, turn * 10),
        );
      }
      sent.push(await prepareSanitizedTurn(engine, transcript));
    }
    for (const [index, messages] of sent.entries()) {
      const texts = messages.map((message) => JSON.stringify(message));
      expect(texts[0]).toContain("[OpenClaw context handoff]");
      expect(texts.some((text) => text.includes(request.content))).toBe(false);
      expect(texts.some((text) => text.includes("NO_REPLY"))).toBe(false);
      expect(messages.at(-1)).toEqual(transcript.filter((m) => m.role === "user")[2 + index]);
      if (index > 0) {
        // Each later turn sends the previous request's messages as its prefix.
        expect(messages.slice(0, sent[index - 1]!.length)).toEqual(sent[index - 1]);
      }
    }
  },
);

it.each(["legacy", "none"] as const)(
  "replays a same-model session whose replies were all silent whole (%s engine)",
  async (engine) => {
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const silent = () =>
      Object.assign(createAssistantOutput(current), {
        content: [{ type: "text", text: "NO_REPLY" }],
      });
    const request = {
      role: "user" as const,
      content: "R".repeat(80_000),
      idempotencyKey: "request:user",
      timestamp: 3,
    };
    const user = {
      role: "user" as const,
      content: "Next request",
      idempotencyKey: "turn:user",
      timestamp: 5,
    };
    const transcript: AgentMessage[] = [
      { role: "user", content: "GOAL: ship the handoff", timestamp: 1 },
      silent(),
      request,
      silent(),
      user,
    ];
    const sent = await prepareSanitizedTurn(engine, transcript);
    const texts = sent.map((message) => JSON.stringify(message));
    expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
    expect(sent.flatMap((message) => (message.role === "user" ? [message.content] : []))).toEqual([
      "GOAL: ship the handoff",
      request.content,
      user.content,
    ]);
  },
);

it.each([
  { engine: "legacy", worker: "other" },
  { engine: "none", worker: "other" },
  { engine: "legacy", worker: "same" },
  { engine: "none", worker: "same" },
] as const)(
  "bounds a cold fallback whose admitted turn another model's tool work began ($engine engine, $worker model)",
  async ({ engine, worker }) => {
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const answer = (text: string) =>
      Object.assign(createAssistantOutput(current), { content: [{ type: "text", text }] });
    const ask = (key: string, content: string, timestamp: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp,
    });
    // A long history this model answered, whose prompt cache has no known lifetime (cold).
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", 1)];
    for (let turn = 0; turn < 12; turn++) {
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, 2 + turn),
        answer(`answer ${turn} ${"a".repeat(3_000)}`),
      );
    }
    // The switched model ran a tool for the admitted request, then failed back to this one.
    const request = ask("fallback", "Read the file.", 100);
    const [call, result] = completedRead("read-1", "file", worker === "other" ? other : current);
    transcript.push(request, call, result);
    const sent: AgentMessage[][] = [
      await prepareSanitizedTurn(engine, transcript, "fallback:user"),
    ];
    for (const turn of [1, 2]) {
      transcript.push(answer(`done ${turn}`), ask(`next-${turn}`, `Next ${turn}`, 200 + turn));
      sent.push(await prepareSanitizedTurn(engine, transcript));
    }
    for (const [index, messages] of sent.entries()) {
      const texts = messages.map((message) => JSON.stringify(message));
      // The tool ran once: its call and result are sent once, and never re-requested.
      expect(texts.filter((text) => text.includes('"read-1"'))).toHaveLength(2);
      expect(
        messages.filter((message) => Reflect.get(message, "idempotencyKey") === "fallback:user"),
      ).toHaveLength(1);
      if (worker === "same") {
        // No other model answered: the history is replayed whole.
        expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
        expect(texts.some((text) => text.includes("answer 0 "))).toBe(true);
        continue;
      }
      expect(texts[0]).toContain("[OpenClaw context handoff]");
      expect(texts.some((text) => text.includes("answer 0 "))).toBe(false);
      if (index > 0) {
        expect(messages.slice(0, sent[index - 1]!.length)).toEqual(sent[index - 1]);
      }
    }
  },
);

it.each([
  { engine: "legacy", earlier: 16 },
  { engine: "none", earlier: 16 },
  { engine: "legacy", earlier: 3 },
  { engine: "none", earlier: 3 },
] as const)(
  "declares a same-model view repack at the transcript limit to the prompt-cache observer ($engine engine, $earlier earlier turns)",
  async ({ engine, earlier }) => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
    clearPromptCacheObservations("parent-session");
    const limit = 24_000;
    using byteLimit = vi.spyOn(engineRegistry, "resolveContextEngineTranscriptByteLimit");
    byteLimit.mockReturnValue(limit);
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const answer = (writer: typeof other, text: string) =>
      Object.assign(createAssistantOutput(writer), { content: [{ type: "text", text }] });
    const ask = (key: string, content: string, timestamp: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp,
    });
    const observe = (messages: AgentMessage[]) =>
      beginPromptCacheObservation({
        sessionId: "parent-session",
        sessionKey: "agent:main:main",
        provider: "test-provider",
        modelId: "test-model",
        streamStrategy: "test",
        systemPrompt: "System prompt",
        tools: [],
        messages: convertToLlm(messages),
      });
    // Each reply measured a request far over the budget, which no view sends.
    const measuredReply = (turn: number) => {
      const reply = answer(current, `reply ${turn} ${"r".repeat(2_000)}`);
      reply.usage = {
        ...reply.usage,
        contextUsage: { state: "available", promptTokens: 900_000, totalTokens: 900_000 },
      };
      return reply;
    };
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", 1)];
    // Sixteen earlier turns get a bounded view at once; three are replayed whole until this
    // model's own turns reach the limit.
    for (let turn = 0; turn < earlier; turn++) {
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, 2 + turn),
        answer(other, `answer ${turn} ${"a".repeat(1_000)}`),
      );
    }
    let sent: AgentMessage[] = [];
    let repacks = 0;
    const bounded: boolean[] = [];
    try {
      for (let turn = 0; turn < 12; turn++) {
        transcript.push(ask(`next-${turn}`, `Next ${turn}`, 100 + turn));
        const previous = sent;
        sent = await prepareSanitizedTurn(engine, transcript, undefined, limit);
        bounded.push(JSON.stringify(sent[0]).includes("[OpenClaw context handoff]"));
        const repacked = turn > 0 && JSON.stringify(sent[0]) !== JSON.stringify(previous[0]);
        if (repacked) {
          repacks++;
        }
        // The first overflow moves the boundary once and is declared; append-only turns pass.
        expect(() => observe(sent)).not.toThrow();
        // A bounded view is priced from what it sends, on its first request, after a repack
        // and on stable appends alike, so preflight does not compact it.
        if (bounded.at(-1)) {
          const decision = shouldPreemptivelyCompactBeforePrompt({
            messages: sent,
            prompt: "",
            contextTokenBudget: 64_000,
            reserveTokens: 4_000,
            model: current,
          });
          expect(decision.shouldCompact).toBe(false);
        }
        transcript.push(measuredReply(turn));
      }
      expect(repacks).toBeGreaterThan(0);
      // The first request is bounded only when the earlier history outgrew the cap; either way
      // the conversation ends bounded.
      expect(bounded[0]).toBe(earlier > 3);
      expect(bounded.at(-1)).toBe(true);
      // Append-only requests stay checked: an undeclared rewrite of an earlier message fails.
      const rewritten = sent.map((message, index) =>
        index === 1 ? Object.assign({ ...message }, { content: "edited" }) : message,
      );
      expect(() => observe(rewritten)).toThrow(/historyRewrite/);
    } finally {
      vi.unstubAllEnvs();
      clearPromptCacheObservations("parent-session");
    }
  },
);

it.each([
  { engine: "legacy", silent: 1 },
  { engine: "none", silent: 1 },
  { engine: "legacy", silent: 3 },
  { engine: "none", silent: 3 },
] as const)(
  "keeps a switched model's prefix after its silent replies ($engine engine, $silent silent)",
  async ({ engine, silent }) => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
    clearPromptCacheObservations("parent-session");
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const answer = (writer: typeof other, text: string) =>
      Object.assign(createAssistantOutput(writer), { content: [{ type: "text", text }] });
    const ask = (key: string, content: string, timestamp: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp,
    });
    const observe = (messages: AgentMessage[]) =>
      beginPromptCacheObservation({
        sessionId: "parent-session",
        sessionKey: "agent:main:main",
        provider: "test-provider",
        modelId: "test-model",
        streamStrategy: "test",
        systemPrompt: "System prompt",
        tools: [],
        messages: convertToLlm(messages),
      });
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", 1)];
    for (let turn = 0; turn < 40; turn++) {
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, 2 + turn),
        answer(other, `answer ${turn} ${"a".repeat(2_000)}`),
      );
    }
    const prefixes: string[] = [];
    try {
      for (let turn = 0; turn < silent + 2; turn++) {
        transcript.push(ask(`next-${turn}`, `Next ${turn}`, 100 + turn));
        const sent = await prepareSanitizedTurn(engine, transcript);
        prefixes.push(JSON.stringify(sent[0]));
        expect(() => observe(sent)).not.toThrow();
        expect(JSON.stringify(sent)).not.toContain("NO_REPLY");
        transcript.push(answer(current, turn < silent ? "NO_REPLY" : `reply ${turn}`));
      }
      expect(prefixes[0]).toContain("[OpenClaw context handoff]");
      expect(new Set(prefixes).size).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      clearPromptCacheObservations("parent-session");
    }
  },
);

it.each(["legacy", "none"] as const)(
  "keeps a fallback that ended silent after another model's tool work on its view (%s engine)",
  async (engine) => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
    clearPromptCacheObservations("parent-session");
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const answer = (writer: typeof other, text: string) =>
      Object.assign(createAssistantOutput(writer), { content: [{ type: "text", text }] });
    const ask = (key: string, content: string, timestamp: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp,
    });
    const observe = (messages: AgentMessage[]) =>
      beginPromptCacheObservation({
        sessionId: "parent-session",
        sessionKey: "agent:main:main",
        provider: "test-provider",
        modelId: "test-model",
        streamStrategy: "test",
        systemPrompt: "System prompt",
        tools: [],
        messages: convertToLlm(messages),
      });
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", 1)];
    for (let turn = 0; turn < 40; turn++) {
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, 2 + turn),
        answer(other, `answer ${turn} ${"a".repeat(2_000)}`),
      );
    }
    // The other model ran a tool for the admitted request, then this one took over.
    transcript.push(
      ask("fallback", "Read the file.", 100),
      ...completedRead("read-1", "file", other),
    );
    const sent = [await prepareSanitizedTurn(engine, transcript, "fallback:user")];
    try {
      expect(() => observe(sent[0]!)).not.toThrow();
      // It ended silent; later requests continue its view.
      transcript.push(answer(current, "NO_REPLY"), ask("next-1", "Next 1", 200));
      sent.push(await prepareSanitizedTurn(engine, transcript));
      transcript.push(answer(current, "done"), ask("next-2", "Next 2", 201));
      sent.push(await prepareSanitizedTurn(engine, transcript));
      for (const [index, messages] of sent.entries()) {
        expect(JSON.stringify(messages[0])).toContain("[OpenClaw context handoff]");
        expect(JSON.stringify(messages)).not.toContain("NO_REPLY");
        if (index > 0) {
          expect(() => observe(messages)).not.toThrow();
          expect(messages.slice(0, sent[index - 1]!.length)).toEqual(sent[index - 1]);
        }
      }
    } finally {
      vi.unstubAllEnvs();
      clearPromptCacheObservations("parent-session");
    }
  },
);

it.each([
  { engine: "legacy", output: "none" },
  { engine: "none", output: "none" },
  { engine: "legacy", output: "thinking" },
  { engine: "none", output: "thinking" },
] as const)(
  "keeps a view after another model's attempt failed before answering ($engine engine, $output output)",
  async ({ engine, output }) => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "1");
    clearPromptCacheObservations("parent-session");
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const answer = (writer: typeof other, text: string) =>
      Object.assign(createAssistantOutput(writer), { content: [{ type: "text", text }] });
    const ask = (key: string, content: string, timestamp: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp,
    });
    const observe = (messages: AgentMessage[]) =>
      beginPromptCacheObservation({
        sessionId: "parent-session",
        sessionKey: "agent:main:main",
        provider: "test-provider",
        modelId: "test-model",
        streamStrategy: "test",
        systemPrompt: "System prompt",
        tools: [],
        messages: convertToLlm(messages),
      });
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", 1)];
    for (let turn = 0; turn < 40; turn++) {
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, 2 + turn),
        answer(other, `answer ${turn} ${"a".repeat(2_000)}`),
      );
    }
    transcript.push(ask("switched", "Now you", 100));
    const sent = [await prepareSanitizedTurn(engine, transcript, "switched:user")];
    transcript.push(answer(current, "on it"));
    // The other model is tried first and fails before any answer; this one answers instead.
    const failed = Object.assign(createAssistantOutput(other), {
      content:
        output === "thinking"
          ? [{ type: "thinking" as const, thinking: "Planning the next step." }]
          : [],
      stopReason: "error" as const,
      errorMessage: "overloaded",
    });
    transcript.push(ask("retry", "Keep going", 101), failed);
    try {
      expect(() => observe(sent[0]!)).not.toThrow();
      // The failed attempt is no answer: the fallback continues this model's view, as do later
      // requests.
      sent.push(await prepareSanitizedTurn(engine, transcript, "retry:user"));
      transcript.push(answer(current, "kept going"), ask("next", "And next", 102));
      sent.push(await prepareSanitizedTurn(engine, transcript));
      for (const index of [1, 2]) {
        expect(() => observe(sent[index]!)).not.toThrow();
        expect(JSON.stringify(sent[index]![0])).toBe(JSON.stringify(sent[0]![0]));
      }
    } finally {
      vi.unstubAllEnvs();
      clearPromptCacheObservations("parent-session");
    }
  },
);

it.each([
  { engine: "legacy", failed: "earlier" },
  { engine: "none", failed: "earlier" },
  { engine: "legacy", failed: "admitted" },
  { engine: "none", failed: "admitted" },
] as const)(
  "replays a cold model's own history whole past another model's failed reasoning ($engine engine, $failed turn)",
  async ({ engine, failed: where }) => {
    // An OpenAI-compatible chat model without reasoning replays history with reasoning dropped.
    const transcriptPolicy = resolveTranscriptPolicy({
      modelApi: "openai-completions",
      provider: "test-provider",
      modelId: "test-model",
      model: { ...anthropicModel, api: "openai-completions", reasoning: false },
    });
    expect(transcriptPolicy.dropReasoningFromHistory).toBe(true);
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const minute = 60_000;
    const start = Date.now();
    const answer = (writer: typeof other, text: string, at: number) =>
      Object.assign(createAssistantOutput(writer), {
        content: [{ type: "text", text }],
        timestamp: at,
      });
    const ask = (key: string, content: string, at: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp: at,
    });
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", start - 60 * minute)];
    for (let turn = 0; turn < 40; turn++) {
      const at = start - 59 * minute + turn;
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, at),
        answer(current, `answer ${turn} ${"a".repeat(2_000)}`, at),
      );
    }
    // Another model was tried and failed while reasoning, before any answer.
    const failedAt = where === "earlier" ? start - 30 * minute : start;
    const failed = Object.assign(createAssistantOutput(other), {
      content: [{ type: "thinking" as const, thinking: "Planning the next step." }],
      stopReason: "error" as const,
      errorMessage: "overloaded",
      timestamp: failedAt,
    });
    if (where === "earlier") {
      transcript.push(
        ask("retry", "Keep going", failedAt),
        failed,
        ask("back", "Back again", start),
      );
    } else {
      transcript.push(ask("back", "Back again", start), failed);
    }
    const sent = await prepareSanitizedTurn(
      engine,
      transcript,
      "back:user",
      undefined,
      transcriptPolicy,
    );
    const texts = sent.map((message) => JSON.stringify(message));
    expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
    expect(texts.some((text) => text.includes("answer 0 "))).toBe(true);
  },
);

it.each(["legacy", "none"] as const)(
  "reads a returning model's cache tier past another model's failed attempt (%s engine)",
  async (engine) => {
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const third = { ...anthropicModel, id: "claude-haiku-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const minute = 60_000;
    const start = Date.now();
    const answer = (writer: typeof other, text: string, at: number) =>
      Object.assign(createAssistantOutput(writer), {
        content: [{ type: "text", text }],
        timestamp: at,
      });
    const ask = (key: string, content: string, at: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp: at,
    });
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", start - 60 * minute)];
    for (let turn = 0; turn < 40; turn++) {
      const at = start - 59 * minute + turn;
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, at),
        answer(current, `answer ${turn} ${"a".repeat(2_000)}`, at),
      );
    }
    // This model's last write was a one hour tier.
    const written = transcript.at(-1)!;
    Object.assign(written, {
      usage: { ...Reflect.get(written, "usage"), cacheWrite5m: 0, cacheWrite1h: 1_000 },
    });
    // Another model was tried first and failed empty; this one answered from its cache.
    const failed = Object.assign(createAssistantOutput(other), {
      content: [],
      stopReason: "error" as const,
      errorMessage: "overloaded",
      timestamp: start - 30 * minute,
    });
    transcript.push(
      ask("retry", "Keep going", start - 30 * minute),
      failed,
      answer(current, "kept going", start - 30 * minute),
      // A third model answered one request, then this one is back within its hour.
      ask("away", "Quick question", start - 29 * minute),
      answer(third, "Quick answer", start - 29 * minute),
      ask("back", "Back again", start),
    );
    const sent = await prepareSanitizedTurn(engine, transcript);
    const texts = sent.map((message) => JSON.stringify(message));
    expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
    expect(texts.some((text) => text.includes("answer 0 "))).toBe(true);
  },
);

it.each(["legacy", "none"] as const)(
  "returns warm to a model whose silent reply wrote the longer cache tier (%s engine)",
  async (engine) => {
    const other = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    const current = { ...anthropicModel, provider: "test-provider", id: "test-model" };
    const minute = 60_000;
    const start = Date.now();
    const answer = (writer: typeof other, text: string, at: number) =>
      Object.assign(createAssistantOutput(writer), {
        content: [{ type: "text", text }],
        timestamp: at,
      });
    const ask = (key: string, content: string, at: number) => ({
      role: "user" as const,
      content,
      idempotencyKey: `${key}:user`,
      timestamp: at,
    });
    const transcript: AgentMessage[] = [ask("goal", "GOAL: ship the handoff", start - 60 * minute)];
    for (let turn = 0; turn < 40; turn++) {
      const at = start - 59 * minute + turn;
      transcript.push(
        ask(`q-${turn}`, `question ${turn}`, at),
        answer(current, `answer ${turn} ${"a".repeat(2_000)}`, at),
      );
    }
    // This model ran a tool (a five minute write), then ended silent with a one hour write.
    const [call, result] = completedRead("read-1", "file", current);
    Object.assign(call, {
      timestamp: start - 35 * minute,
      usage: { ...call.usage, cacheWrite5m: 1_000, cacheWrite1h: 0 },
    });
    const silent = answer(current, "NO_REPLY", start - 15 * minute);
    silent.usage = { ...silent.usage, cacheWrite5m: 0, cacheWrite1h: 1_000 };
    transcript.push(ask("read", "Read the file.", start - 35 * minute), call, result, silent);
    // The other model answered one request, then this one is back within its hour.
    transcript.push(
      ask("away", "Quick question", start - 14 * minute),
      answer(other, "Quick answer", start - 14 * minute),
      ask("back", "Back again", start),
    );
    const sent = await prepareSanitizedTurn(engine, transcript);
    const texts = sent.map((message) => JSON.stringify(message));
    expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
    expect(texts.some((text) => text.includes("answer 0 "))).toBe(true);
    expect(texts.some((text) => text.includes("NO_REPLY"))).toBe(false);
  },
);

it("names each parallel tool result's own entry in its switch-view stub", async () => {
  mocks.rewriteCallIds.on = true;
  const fixture = createFixture();
  mocks.readEntry.mockResolvedValue(undefined);
  const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
  for (let turn = 0; turn < 40; turn++) {
    const assistant = createAssistantOutput(previous);
    assistant.content = [{ type: "text", text: `answer ${turn} ${"a".repeat(4_000)}` }];
    fixture.messages.push({ role: "user", content: `question ${turn}`, timestamp: 2 }, assistant);
  }
  const call = createAssistantOutput(previous);
  call.content = ["call_a", "call_b"].map((id) => ({
    type: "toolCall" as const,
    id,
    name: "lookup",
    arguments: {},
  }));
  call.stopReason = "toolUse";
  const results = ["call_a", "call_b"].map((toolCallId) => ({
    role: "toolResult" as const,
    toolCallId,
    toolName: "lookup",
    content: [{ type: "text" as const, text: `${toolCallId} `.repeat(2_000) }],
    isError: false,
    timestamp: 500,
  }));
  const done = createAssistantOutput(previous);
  done.content = [{ type: "text", text: "done" }];
  fixture.messages.push(
    { role: "user", content: "look both up", timestamp: 499 },
    call,
    ...results,
    done,
  );
  const entries = fixture.messages.map((message, index) => ({
    type: "message" as const,
    id: `entry-${index}`,
    message,
  }));
  Object.assign(fixture.input.prepared.sessionRuntime, {
    sessionManager: { getSessionTarget: () => undefined, getBranch: () => entries },
  });
  Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
    capabilityToolNames: new Set(["sessions_history"]),
  });
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  const stubs = fixture.agent.state.messages
    .filter((message) => message.role === "toolResult")
    .map((message) => JSON.stringify(message.content).match(/messageId (entry-\d+)/)?.[1]);
  const ids = results.map((result) => entries.find((entry) => entry.message === result)!.id);
  expect(stubs).toEqual(ids);
  mocks.rewriteCallIds.on = false;
});

it("reuses restored tool history fragments across turns without changing request bytes", async () => {
  const fixture = createFixture();
  mocks.readEntry.mockResolvedValue(undefined);
  const target = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
  // The same model continues its own history, so no switch view applies.
  Object.assign(fixture.input.attempt, { provider: target.provider, modelId: target.id });
  const appendTurn = (turn: number) => {
    const assistant = createAssistantOutput(target);
    assistant.content = [{ type: "toolCall", id: `call_${turn}`, name: "lookup", arguments: {} }];
    assistant.stopReason = "toolUse";
    return [
      assistant,
      {
        role: "toolResult" as const,
        toolCallId: `call_${turn}`,
        toolName: "lookup",
        content: [{ type: "text" as const, text: `Result ${turn}: ` + "café 🦞\n".repeat(4096) }],
        isError: false,
        timestamp: turn,
      },
    ];
  };
  for (let turn = 0; turn < 99; turn++) {
    fixture.messages.push(...appendTurn(turn));
  }
  const next = appendTurn(99).map(freezeJsonSnapshot);
  const initialHost = getAiTransportHost();
  const response = createAnthropicResponse(anthropicEvents);
  let wire = "";
  configureAiTransportHost({
    ...initialHost,
    transformTransportMessages,
    immutableData: { freezeJsonSnapshot, isDeeplyFrozenPlainData, isPlainData },
    buildModelFetch: () => async (input, init) => {
      wire = await new Request(input, init).text();
      return response.clone();
    },
  });
  const send = async (messages: AgentMessage[]) => {
    const stream = await createAnthropicMessagesTransportStreamFn()(
      target,
      {
        systemPrompt: "Stable instructions",
        messages: convertToLlm(normalizeMessagesForLlmBoundary(messages)),
      },
      {
        apiKey: "synthetic-request-key",
        cacheRetention: "long",
        reasoning: "low",
        onPayload: () => undefined,
      },
    );
    expect((await stream.result()).stopReason).toBe("stop");
    return wire;
  };
  try {
    const expected = [await send(fixture.messages), await send([...fixture.messages, ...next])];
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const published = fixture.agent.state.messages;
    expect(await send(published)).toBe(expected[0]);
    const stringify = JSON.stringify;
    let messageEncodes = 0;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((value, replacer, space) => {
      if (isRecord(value) && (value.role === "user" || value.role === "assistant")) {
        messageEncodes++;
      }
      return stringify(value, replacer, space);
    });
    let second: string;
    try {
      second = await send([...published, ...next]);
    } finally {
      spy.mockRestore();
    }
    expect(second).toBe(expected[1]);
    expect(messageEncodes).toBeLessThanOrEqual(4);
  } finally {
    configureAiTransportHost(initialHost);
  }
});

it.each(["appended", "hydrated"])(
  "does not walk %s history while sealing a new shallow-frozen reply",
  async (source) => {
    const fixture = createFixture();
    mocks.readEntry.mockResolvedValue(undefined);
    const prefix = createAssistantOutput(model);
    prefix.content = [{ type: "toolCall", id: "old", name: "read", arguments: { path: "old" } }];
    const manager = SessionManager.inMemory();
    if (source === "appended") {
      await manager.appendMessageAsync(prefix);
    }
    const retained =
      source === "hydrated"
        ? buildInitialContext(
            freezeTranscriptSnapshot({
              events: [
                {
                  type: "message" as const,
                  id: "old",
                  parentId: null,
                  timestamp: new Date(0).toISOString(),
                  message: prefix,
                },
              ],
              version: { generation: "hydrated", rawSeq: 1, updatedAt: 1 },
            }).events,
          )
        : await manager[sessionManagerReadInitialContext]();
    const tail = Object.freeze({ ...prefix, content: [{ type: "text" as const, text: "new" }] });
    fixture.messages.push(...retained.messages, tail);
    const wire = () =>
      JSON.stringify(
        convertResponsesMessages(
          model,
          { messages: convertToLlm(fixture.agent.state.messages) },
          new Set(),
        ),
      );
    const before = wire();
    freezeJsonSnapshot(Array.from({ length: 300_000 }, () => ({})));
    const ownKeys = vi.spyOn(Reflect, "ownKeys");
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const prefixWalks = ownKeys.mock.calls.filter(([value]) => value === prefix).length;
    ownKeys.mockRestore();
    expect(prefixWalks).toBe(0);
    expect(wire()).toBe(before);
    expect(fixture.agent.state.messages.at(-2)).toBe(prefix);
    expect(fixture.agent.state.messages.at(-1)).toBe(tail);
    expect(Reflect.set(prefix.content[0]!, "name", "changed")).toBe(false);
    expect(() => tail.content.push({ type: "text", text: "changed" })).toThrow(TypeError);
    expect(Reflect.set(tail.content[0]!, "text", "changed")).toBe(false);
  },
);

it.each(["cohort", "detached read"])(
  "does not re-inspect tool history from a %s",
  async (source) => {
    const fixture = createFixture();
    mocks.readEntry.mockResolvedValue(undefined);
    const result = {
      role: "toolResult" as const,
      toolCallId: "call_read",
      toolName: "read",
      content: [{ type: "text" as const, text: "original" }],
      details: { path: "private.txt" },
      isError: false,
      timestamp: 1,
    };
    const events = [
      {
        type: "message" as const,
        id: "tool-result",
        parentId: null,
        timestamp: new Date(0).toISOString(),
        message: result,
      },
    ];
    const { messages } =
      source === "cohort"
        ? buildInitialContext(
            freezeTranscriptSnapshot({
              events,
              version: { generation: "hydrated", rawSeq: 1, updatedAt: 1 },
            }).events,
          )
        : buildInitialContext(events, new Map());
    fixture.agent.state.messages = messages;
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const published = fixture.agent.state.messages[0]!;

    freezeJsonSnapshot(Array.from({ length: 300_000 }, () => ({})));
    fixture.agent.state.messages = messages;
    const ownKeys = vi.spyOn(Reflect, "ownKeys");
    try {
      await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
      const sealed = new Set<unknown>([
        result,
        messages[0],
        published,
        result.content,
        result.content[0],
      ]);
      expect(ownKeys.mock.calls.filter(([value]) => sealed.has(value))).toHaveLength(0);
    } finally {
      ownKeys.mockRestore();
    }
    expect(fixture.agent.state.messages[0]).toBe(published);
    expect(published).not.toHaveProperty("details");
    assert(published.role === "toolResult");
    expect(published.content).toBe(result.content);
    expect(Reflect.set(published.content[0]!, "text", "changed")).toBe(false);
    expect(result).toMatchObject({
      content: [{ text: "original" }],
      details: { path: "private.txt" },
    });
  },
);

it.each([
  [
    false,
    `[SYSTEM HANDOFF] The previous model is no longer active and a fallback model is now active.
Review the current state below and continue the conversation from where the previous model left off.

CURRENT STATE SUMMARY:
Delegate the remaining work`,
  ],
  [
    true,
    `[SYSTEM HANDOFF] The previous model is no longer active and a fallback model is now active.
You are the new LEADER (Orchestrator). Do not perform tasks already delegated to subordinates.

ACTIVE SUBORDINATE UNITS:
- Subagent child-session (orchestrator): done
- Subagent worker-2 (leaf): running

CURRENT STATE SUMMARY:
Delegate the remaining work

INSTRUCTIONS:
1. Review the state and subordinate reports.
2. Provide strategic guidance and commands to subordinates.
3. Do not repeat work already performed by subordinates.`,
  ],
] as const)("publishes the complete recovery briefing with team=%s", async (team, expected) => {
  const fixture = createFixture();
  mocks.readSummaries.mockResolvedValue(
    team
      ? [
          ...fixture.summaries,
          {
            sessionKey: "agent:main:subagent:worker-2",
            entry: { sessionId: "worker-2", updatedAt: 1, spawnedBy: fixture.entry.sessionId },
          },
        ]
      : [],
  );
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  expect(fixture.agent.state.messages.at(-1)).toMatchObject({
    role: "user",
    content: expected,
  });
});

it("awaits descriptive worker rows before publishing the recovery briefing", async () => {
  const fixture = createFixture();
  const entered = createDeferred();
  const rows = createDeferred<Awaited<ReturnType<typeof mocks.readSummaries>>>();
  mocks.readSummaries.mockImplementationOnce(() => {
    entered.resolve();
    return rows.promise;
  });
  const preparation = prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  await awaitGateBeforeSettlement(entered.promise, preparation, "hierarchy reader was not reached");
  expect(fixture.agent.state.messages).toBe(fixture.messages);
  expect(mocks.updateEntry).not.toHaveBeenCalled();
  rows.resolve(fixture.summaries);
  await preparation;
  expect(fixture.agent.state.messages.at(-1)).toMatchObject({
    role: "user",
    content: expect.stringContaining("Subagent child-session (orchestrator): done"),
  });
  expect(fixture.agent.state.messages.at(-1)).toMatchObject({
    content: expect.not.stringContaining("unrelated"),
  });
  const [, update] = mocks.updateEntry.mock.calls[0]!;
  expect(await update(fixture.entry, {})).toMatchObject({ quotaSuspension: { state: "active" } });
  expect(await update({ ...fixture.entry, sessionId: "replacement" }, {})).toBeNull();
});

it.each([
  { stage: "entry", rejected: false },
  { stage: "hierarchy", rejected: false },
  { stage: "settlement", rejected: false },
  { stage: "hierarchy", rejected: true },
])(
  "refuses publication after $stage revocation or rejection ($rejected)",
  async ({ stage, rejected }) => {
    const fixture = createFixture();
    const entered = createDeferred();
    const resume = createDeferred();
    const wait = async () => {
      entered.resolve();
      await resume.promise;
      if (rejected) {
        throw new Error("reader unavailable");
      }
    };
    if (stage === "entry") {
      mocks.readEntry.mockImplementationOnce(async () => {
        await wait();
        return fixture.entry;
      });
    } else if (stage === "hierarchy") {
      mocks.readSummaries.mockImplementationOnce(async () => {
        await wait();
        return [];
      });
    } else {
      mocks.updateEntry.mockImplementationOnce(async () => {
        await wait();
        return fixture.entry;
      });
    }
    const preparation = prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    await awaitGateBeforeSettlement(
      entered.promise,
      preparation,
      "read/settlement was not reached",
    );
    if (!rejected) {
      fixture.controller.abort(new Error("attempt retired"));
    }
    resume.resolve();
    await expect(preparation).rejects.toThrow(rejected ? "reader unavailable" : "attempt retired");
    expect(fixture.agent.state.messages).toBe(fixture.messages);
    if (stage !== "settlement") {
      expect(mocks.updateEntry).not.toHaveBeenCalled();
    }
  },
);

it.each([
  { budget: undefined, omitted: false },
  { budget: 128, omitted: true },
])(
  "bounds settled finalization context without message timestamps (budget $budget)",
  async ({ budget, omitted }) => {
    const fixture = createFixture();
    const call = createAssistantOutput(model);
    call.content = [{ type: "toolCall", id: "call_1", name: "exec", arguments: { cmd: "ls" } }];
    call.stopReason = "toolUse";
    const settled = [
      { role: "user", content: "Summary of earlier turns" } as AgentMessage,
      { role: "user", content: "Recalled focus", timestamp: Number.NaN },
      call,
      {
        role: "toolResult" as const,
        toolCallId: "call_1",
        toolName: "exec",
        content: [{ type: "text" as const, text: "x".repeat(2048) }],
        isError: false,
        timestamp: 3,
      },
    ];
    Object.assign(fixture.input.attempt, {
      operation: "settled-tool-finalization",
      sessionPersistence: "detached",
      settledTurnFinalizationMessages: settled,
      contextTokenBudget: budget,
    });
    await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const published = fixture.agent.state.messages;
    expect(published.slice(0, 3)).toEqual(settled.slice(0, 3));
    expect(published[3]).toMatchObject(
      omitted
        ? {
            role: "toolResult",
            content: [{ type: "text", text: expect.stringContaining("Tool result body omitted") }],
          }
        : settled[3]!,
    );
  },
);

function completedRead(
  id: string,
  output = id,
  from: Parameters<typeof createAssistantOutput>[0] = model,
) {
  const call = createAssistantOutput(from);
  call.content = [{ type: "toolCall", id, name: "read", arguments: {} }];
  call.stopReason = "toolUse";
  return [call, makeTextToolResult(id, "read", output, false, 2)] as const;
}

function retryFixture(requested = true) {
  const fixture = createFixture();
  mocks.readEntry.mockResolvedValue(undefined);
  const { input } = fixture;
  input.resolveActiveContextEnginePluginId = () => "probe-plugin";
  Object.assign(input.attempt, {
    resumeAfterEngineCompaction: requested ? true : undefined,
    replayCurrentTranscript: true,
    onContextEngineTurnCandidate: vi.fn(),
    userTurnTranscriptRecorder: { getAdmissionReceipt: () => ({ idempotencyKey: "turn" }) },
  });
  return fixture;
}

async function checkRetryHistory(requested: boolean) {
  const { input, agent, messages, assertActive } = retryFixture(requested);
  const [previous] = messages;
  const user = {
    role: "user" as const,
    content: "Read the file. ".repeat(220),
    idempotencyKey: "turn",
    timestamp: 1,
  };
  const steer = { role: "user" as const, content: "Read the second file too.", timestamp: 3 };
  const [call, result] = completedRead("read-1");
  const [secondCall, secondResult] = completedRead("read-2");
  messages.unshift({ ...steer, content: "Oldest" }, { ...steer, content: "Older" });
  messages.push(user, call, result, steer, secondCall, secondResult);
  const summary = { ...steer, content: "Recent history. ".repeat(100) };
  using byteLimit = vi.spyOn(engineRegistry, "resolveContextEngineTranscriptByteLimit");
  byteLimit.mockReturnValue(4096);
  const imported = [{ ...summary, content: "x".repeat(9 * 1024) }, summary, { ...user }];
  const assemble = vi.fn<ContextEngine["assemble"]>(async () => ({
    messages: imported,
    estimatedTokens: 0,
  }));
  Object.assign(input, {
    activeContextEngine: { info: { id: "probe", name: "probe" }, assemble },
    agentDir: "/tmp/s11-hierarchy/agent",
  });
  Object.assign(input.setup, { effectiveCwd: "/tmp/s11-hierarchy/task" });
  Object.assign(input.attempt, {
    sandboxSessionKey: "agent:main:telegram:direct:reader",
    config: { ...input.attempt.config, channels: { telegram: { dmHistoryLimit: 1 } } },
    contextTokenBudget: 64_000,
  });
  await prepareEmbeddedAttemptHistory(input, assertActive);
  const steered = [steer, secondCall, expect.objectContaining(secondResult)];
  expect(assemble.mock.calls[0]?.[0].messages).toEqual(requested ? [previous] : steered);
  expect(agent.state.messages).toEqual(
    requested ? [summary, user, call, expect.objectContaining(result), ...steered] : [user],
  );
  const runtimeContext = assemble.mock.calls[0]?.[0].runtimeContext;
  expect(runtimeContext).toMatchObject({
    cwd: "/tmp/s11-hierarchy/task",
    tokenBudget: 64_000,
    transcriptStorage: { kind: "sqlite" },
    llm: { complete: expect.any(Function) },
  });
  expect(runtimeContext).not.toHaveProperty("rewriteTranscriptEntries");
}
it.each([true, false])("retains the active turn only on an engine retry (%s)", checkRetryHistory);

it("keeps earlier history that fits beside the projected read on a compaction retry", async () => {
  const { input, agent, messages, assertActive } = retryFixture();
  const earlier = {
    role: "user" as const,
    content: "Earlier decision. ".repeat(120),
    timestamp: 0,
  };
  const task = { ...earlier, content: "Read the file.", idempotencyKey: "turn", timestamp: 1 };
  const [call, raw] = completedRead("read", "raw ".repeat(5_500));
  const digest = makeTextToolResult("read", "read", "folded result", false, 2);
  messages.splice(0, messages.length, earlier, task, call, raw);
  const price = (rows: AgentMessage[]) => estimateVariableRequestTokens(rows, "");
  const available = price([task, call, raw]) + 64;
  expect(price(messages)).toBeGreaterThan(available);
  expect(price([earlier, task, call, digest])).toBeLessThan(available);

  const engine = createContextEngine({
    info: {
      id: "projector",
      name: "Projector",
      ownsCompaction: true,
      activeTurnProjection: "tool-results",
    },
    assemble: async ({ messages: rows, tokenBudget = Infinity }) => {
      const view = rows.map((row) =>
        row.role === "toolResult" ? { ...row, content: digest.content } : row,
      );
      const kept = price(view) <= tokenBudget ? view : view.slice(1);
      return { messages: kept, estimatedTokens: price(kept) };
    },
  });
  input.activeContextEngine = engine;
  input.attempt.contextTokenBudget =
    input.prepared.sessionRuntime.agentSession.settingsManager.getCompactionReserveTokens() +
    available;
  await prepareEmbeddedAttemptHistory(input, assertActive);
  const projected = await engine.assemble({
    sessionId: input.attempt.sessionId,
    messages: agent.state.messages,
    tokenBudget: available,
  });
  expect(projected.messages).toEqual([earlier, task, call, expect.objectContaining(digest)]);
});
