import * as crypto from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, beforeEach, expect, it, vi } from "vitest";
import { model } from "../../../../packages/agent-core/src/agent-loop.test-support.js";
import { IMAGE_OMISSION_CUSTOM_TYPE } from "../../../../packages/agent-core/src/harness/session/image-omission.js";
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
import { buildCreatedSessionGoal } from "../../../config/sessions/goals-transitions.js";
import { freezeTranscriptSnapshot } from "../../../config/sessions/transcript-snapshot.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { boundContextEngineAssembly } from "../../../context-engine/bounded-context.js";
import { LegacyContextEngine } from "../../../context-engine/legacy.js";
import * as engineRegistry from "../../../context-engine/registry.js";
import type { ContextEngine } from "../../../context-engine/types.js";
import { withScheduledNoticePrompt } from "../../../infra/scheduled-notice.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
  isPlainData,
} from "../../../shared/immutable-data.js";
import { createStageTimingTracker } from "../../../shared/stage-timing.js";
import * as authProfiles from "../../auth-profiles/store-runtime.js";
import { createContextEngine } from "../../harness/context-engine-lifecycle.test-support.js";
import {
  promptCacheKeepWarmCandidateKey,
  promptCacheKeepWarmState,
} from "../../prompt-cache-keep-warm-candidates.js";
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
import * as capabilities from "../context-engine-capabilities.js";
import { declarePromptHistoryRewrite } from "../prompt-cache-observability.js";
import { createPromptCacheRequestObserver } from "../prompt-cache-request-observer.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedAttemptHistory } from "./attempt-history-prepare.js";
import { normalizeMessagesForLlmBoundary } from "./attempt-llm-boundary.js";
import { boundForkWorkingContext } from "./fork-working-context.js";

// mock-isolation: Count repeated history hashing while preserving native digests.
vi.mock("node:crypto", { spy: true });
// mock-isolation: Observe rewrite declarations while keeping the observer real.
vi.mock("../prompt-cache-observability.js", { spy: true });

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
  const controller = new AbortController();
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
    runAbortController: controller,
    attempt: {
      model: { api: "test", id: "test-model" },
      modelId: "test-model",
      provider: "test-provider",
      sessionId: entry.sessionId,
      sessionKey: "agent:main:main",
      config: { session: { store: "/tmp/s11-hierarchy/sessions.json" } },
    },
    prepared: {
      systemPrompt: { systemPromptText: "System prompt" },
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
  const assertActive = () => controller.signal.throwIfAborted();
  mocks.readEntry.mockResolvedValue(entry);
  const summaries = [
    {
      sessionKey: "agent:main:subagent:child",
      entry: {
        sessionId: "child-session",
        updatedAt: 1,
        spawnedBy: input.attempt.sessionKey,
        spawnedBySessionId: entry.sessionId,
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

it.each(["operator", "photo", "channel", "spawn", "reset", "rewind", "advisor"] as const)(
  "budgets only a copied prefix in a %s child without rewriting its transcript",
  async (via) => {
    const fixture = createFixture();
    fixture.input.attempt.sessionKey =
      via === "channel" ? "agent:main:fork:channel" : "agent:main:dashboard:child";
    if (via === "advisor") {
      fixture.input.attempt.sessionPersistence = "detached";
      fixture.input.attempt.sessionForkRequest = { recentHistory: true, ownOutputLimit: false };
    }
    const photo = via === "photo" || via === "advisor";
    const reply = createAssistantOutput(model);
    reply.content = [{ type: "text", text: "Blue was chosen." }];
    const original = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "Archived ledger. ".repeat(2_000) },
          ...(photo ? [{ type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" }] : []),
        ],
        timestamp: 1,
      },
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
    } else if (photo) {
      await manager.appendCustomEntryAsync(IMAGE_OMISSION_CUSTOM_TYPE, {
        omissions: [{ id: "r0", savedBytes: 8 }],
      });
    }
    const before = JSON.stringify(manager.getPersistedEntries());
    fixture.agent.state.messages = (await manager[sessionManagerReadInitialContext]()).messages;
    if (photo) {
      expect(fixture.agent.state.messages[0]).toMatchObject({
        content: [{ type: "text" }, { type: "text", text: "[image omitted, message r0]" }],
      });
    }
    Object.assign(fixture.input.prepared.sessionRuntime, { sessionManager: manager });
    mocks.readEntry.mockResolvedValue({
      sessionId: id,
      updatedAt: 1,
      forkSource: {
        sessionId: "p",
        sessionKey: "parent",
        ...(via === "rewind" ? { entryId: "cut" } : {}),
      },
      createdVia: via === "channel" || via === "spawn" ? via : "operator",
    });
    const prepared = await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    const budget = createCompactionRequestBudget({
      contextWindow: 2_048,
      reserveTokens: 0,
      systemPrompt: via === "advisor" ? "Accounting rules. ".repeat(200) : "Instructions",
      pendingPrompt: "Continue",
      tools: [{ name: "read", description: "Read", parameters: {} }],
    });
    const history =
      prepared.explicitChatFork || via === "advisor"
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

it("bounds a detached checkpoint memory flush to its model window and keeps a fitting flush whole", async () => {
  const fixture = createFixture();
  fixture.input.attempt.trigger = "memory";
  fixture.input.attempt.sessionPersistence = "detached";
  const oldReply = createAssistantOutput(model);
  oldReply.content = [{ type: "text", text: "Old answer." }];
  const recentReply = createAssistantOutput(model);
  recentReply.content = [{ type: "text", text: "Recent answer." }];
  const original = [
    { role: "user" as const, content: "Archived ledger. ".repeat(2_000), timestamp: 1 },
    oldReply,
    { role: "user" as const, content: "Remember the recent decision.", timestamp: 2 },
    recentReply,
  ];
  fixture.agent.state.messages = [...original];
  const prepared = await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  expect(prepared.explicitChatFork).toBeUndefined();
  const budget = (contextWindow: number) =>
    createCompactionRequestBudget({
      contextWindow,
      reserveTokens: 0,
      systemPrompt: "Instructions",
      pendingPrompt: "Write the durable notes for this conversation.",
      tools: [{ name: "read", description: "Read", parameters: {} }],
    });
  expect(boundForkWorkingContext(fixture.agent.state.messages, budget(2_048), 512)).toMatchObject(
    original.slice(2),
  );
  expect(
    boundForkWorkingContext(fixture.agent.state.messages, budget(1_000_000), 512),
  ).toHaveLength(original.length);

  const oversized = createFixture();
  oversized.input.attempt.trigger = "memory";
  oversized.input.attempt.sessionPersistence = "detached";
  const newest = [
    { role: "user" as const, content: "Newest ledger. ".repeat(2_000), timestamp: 3 },
    recentReply,
  ];
  oversized.agent.state.messages = [...original.slice(0, 2), ...newest];
  await prepareEmbeddedAttemptHistory(oversized.input, oversized.assertActive);
  expect(boundForkWorkingContext(oversized.agent.state.messages, budget(2_048), 512)).toMatchObject(
    newest,
  );
});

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

type AutomationRun = { trigger: "cron" } | { trigger: "event"; bootstrapContextRunKind: "cron" };

async function prepareReturn(
  expiresAt: number,
  extra: AgentMessage[] = [],
  session: {
    sessionKey?: string;
    tools?: readonly string[];
    forkSource?: { sessionId: string; sessionKey: string };
    contextTokenBudget?: number;
    run?: AutomationRun;
  } = {},
) {
  const fixture = createFixture();
  fixture.input.prepared.sessionRuntime.transcriptPolicy.repairToolUseResultPairing = true;
  mocks.readEntry.mockResolvedValue({
    sessionId: "parent-session",
    updatedAt: 1,
    promptCacheExpiresAt: expiresAt,
    ...(session.forkSource ? { forkSource: session.forkSource } : {}),
  });
  for (let turn = 0; turn < 40; turn++) {
    const assistant = createAssistantOutput(model);
    assistant.content = [{ type: "text", text: `answer ${turn} ${"a".repeat(4_000)}` }];
    assistant.stopReason = "stop";
    assistant.timestamp = 2;
    assistant.usage.input = 160_000;
    fixture.messages.push({ role: "user", content: `question ${turn}`, timestamp: 2 }, assistant);
  }
  fixture.messages.push(...extra, { role: "user", content: "Back again", timestamp: 3 });
  Object.assign(fixture.input.prepared.sessionRuntime, {
    sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
    transport: { effectiveExtraParams: {} },
  });
  Object.assign(fixture.input.attempt, {
    model,
    ...(session.sessionKey ? { sessionKey: session.sessionKey } : {}),
    ...(session.contextTokenBudget ? { contextTokenBudget: session.contextTokenBudget } : {}),
    ...session.run,
  });
  Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
    capabilityToolNames: new Set(session.tools),
    replayAllowedToolNames: new Set(),
  });
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  return fixture.agent.state.messages;
}

it("declares the history rewrite only on the turn a cold return opens an idle view", async () => {
  // A warm return keeps the whole history and its prefix checks.
  expect(await prepareReturn(Date.now() + 60_000)).toHaveLength(82);
  expect(declarePromptHistoryRewrite).not.toHaveBeenCalled();
  // A cold return opens the view: the shorter prefix is declared as compaction.
  expect((await prepareReturn(1)).length).toBeLessThan(82);
  expect(declarePromptHistoryRewrite).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: "parent-session", reason: "compaction" }),
  );
});

it.each([
  ["chat", "agent:main:main", [], undefined, true],
  [
    "scheduled job in a chat that can read its history",
    "agent:main:daily",
    ["sessions_history"],
    undefined,
    true,
    { trigger: "cron" },
  ],
  [
    "scheduled job in a chat that cannot read its history",
    "agent:main:daily",
    [],
    undefined,
    false,
    { trigger: "cron" },
  ],
  [
    "webhook automation in a chat that cannot read its history",
    "agent:main:hook",
    [],
    undefined,
    false,
    { trigger: "event", bootstrapContextRunKind: "cron" },
  ],
  [
    "subagent that can read its history",
    "agent:main:subagent:a",
    ["sessions_history"],
    undefined,
    true,
  ],
  ["subagent that cannot read its history", "agent:main:subagent:a", [], undefined, false],
  [
    "subagent whose history starts with its parent's",
    "agent:main:subagent:a",
    ["sessions_history"],
    { sessionId: "p", sessionKey: "parent" },
    false,
  ],
] as const)(
  "shortens a cold return after an interrupted call only for a session that can recover it: %s",
  async (_name, sessionKey, tools, forkSource, shortens, run?: AutomationRun) => {
    mocks.realReplay.on = true;
    const interrupted = createAssistantOutput(model);
    interrupted.content = [
      { type: "toolCall", id: "check", name: "exec", arguments: { command: "true" } },
    ];
    interrupted.stopReason = "toolUse";
    interrupted.timestamp = 2;
    interrupted.usage.input = 160_000;
    const sent = await prepareReturn(
      1,
      [{ role: "user", content: "Check and report", timestamp: 2 }, interrupted],
      { sessionKey, tools, forkSource, run, contextTokenBudget: 200_000 },
    );
    // Replay answers the interrupted call with a placeholder.
    expect(sent.at(-2)).toMatchObject({ role: "toolResult", toolCallId: "check", isError: true });
    expect(sent.at(-4)).toMatchObject({ role: "user", content: "Check and report" });
    if (shortens) {
      expect(sent.length).toBeLessThan(85);
    } else {
      expect(sent).toHaveLength(85);
    }
  },
);

it("rebuilds the switch view for a cache-read fork under its source session", async () => {
  const run = async (
    fork: Record<string, unknown>,
    tools: { capability?: string[]; built?: string[] } = {},
    entry?: Awaited<ReturnType<typeof mocks.readEntry>>,
    compactionEnabled?: boolean,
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
      sessionManager: {
        getSessionTarget: () => undefined,
        getBranch: () => [],
        getHistoryGuardPressure: () => ({ shouldCompact: true, historyDropped: false }),
      },
    });
    Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
      capabilityToolNames: new Set(tools.capability),
      replayAllowedToolNames: new Set(tools.built),
    });
    Object.assign(fixture.input.attempt, {
      sessionKey: "agent:main:fork-1",
      sandboxSessionKey: "agent:main:main",
      sessionPersistence: "detached",
      config: {
        ...fixture.input.attempt.config,
        agents: { defaults: { contextHandoff: { windowShare: 0.08 } } },
      },
      ...fork,
    });
    fixture.input.prepared.sessionRuntime.agentSession.compactionEnabled =
      compactionEnabled ?? false;
    const history = await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    if (compactionEnabled !== undefined) {
      expect(history.projectedHistory).toBe(compactionEnabled ? undefined : true);
    }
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
  const source = { sessionKey: "agent:main:main", sessionPersistence: undefined };
  const tools = { capability: ["sessions_history", "tool_search"] };
  expect(await run(source, tools, undefined, true)).toHaveLength(81);
  const foreground = await run(source, tools, undefined, false);
  expect(JSON.stringify(foreground[0])).toContain("sessions_history");
  expect(prewarm[0]).toEqual(foreground[0]);
  expect(prewarm.length).toBe(foreground.length);
  expect(heldGet).toHaveBeenCalledWith(expect.any(String), sourceTarget);
  const entry = { sessionId: sourceTarget.sessionId, updatedAt: 1 };
  const active = {
    ...entry,
    goal: buildCreatedSessionGoal(entry, { objective: "Revised plan" }, 1),
  };
  const warmed = await run(prewarmFork, { built: tools.capability }, active);
  expect(JSON.stringify(warmed[0])).toContain("Revised plan");
  expect(warmed[0]).toEqual((await run(source, tools, active))[0]);
  // A copied chat fork's turns bypass the view, so its prewarm does too.
  const copiedFork = {
    sessionId: "parent-session",
    updatedAt: 1,
    forkSource: { sessionId: "p", sessionKey: "parent" },
    createdVia: "operator" as const,
  };
  expect(await run(prewarmFork, {}, copiedFork)).toHaveLength(81);
  // An idle summary (cached reply) reads the view its prewarms warmed; other detached forks read
  // the whole history.
  const summary = await run(
    { sessionForkRequest: { cachedReply: true, sourceTarget, pin } },
    {
      built: ["sessions_history", "tool_search"],
    },
  );
  expect(summary[0]).toEqual(prewarm[0]);
  expect(summary.length).toBe(prewarm.length);
  expect(await run({})).toHaveLength(81);
  heldGet.mockRestore();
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
    const onAgentEvent = vi.fn();
    Object.assign(fixture.input.attempt, {
      replayCurrentTranscript: true,
      userTurnTranscriptRecorder: { getAdmissionReceipt: () => ({ idempotencyKey: "turn" }) },
      contextTokenBudget: 64_000,
      onAgentEvent,
      config: {
        ...fixture.input.attempt.config,
        agents: { defaults: { contextHandoff: { windowShare: 0.08 } } },
      },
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
      // The model reads omitted turns through the pointer; the user is not told to resend them.
      expect(onAgentEvent).not.toHaveBeenCalled();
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
    const sent = await prepareSanitizedTurn(engine, transcript, "back:user", transcriptPolicy);
    const texts = sent.map((message) => JSON.stringify(message));
    expect(texts.some((text) => text.includes("[OpenClaw context handoff]"))).toBe(false);
    expect(texts.some((text) => text.includes("answer 0 "))).toBe(true);
  },
);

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
            entry: {
              sessionId: "worker-2",
              updatedAt: 1,
              spawnedBy: fixture.input.attempt.sessionKey,
              spawnedBySessionId: fixture.entry.sessionId,
            },
          },
        ]
      : [],
  );
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  expect(mocks.readSummaries).toHaveBeenCalledWith(
    expect.objectContaining({ spawnedBy: fixture.input.attempt.sessionKey }),
  );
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
  { target: "/tmp/s11-run-target/sessions.json", expected: "/tmp/s11-run-target/sessions.json" },
  { target: undefined, expected: "/tmp/s11-hierarchy/sessions.json" },
])("resumes quota state only in the run's session store ($expected)", async (scenario) => {
  const fixture = createFixture();
  if (scenario.target) {
    fixture.input.attempt.sessionTarget = {
      agentId: "main",
      sessionId: fixture.entry.sessionId,
      sessionKey: "agent:main:main",
      storePath: scenario.target,
    };
  }
  await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
  expect(mocks.readSummaries).toHaveBeenCalledOnce();
  expect(mocks.updateEntry).toHaveBeenCalled();
  const stores = [
    ...mocks.readEntry.mock.calls.map(([scope]) => scope.storePath),
    ...mocks.readSummaries.mock.calls.map(([scope]) => scope.storePath),
    ...mocks.updateEntry.mock.calls.map(([scope]) => scope.storePath),
  ];
  expect(new Set(stores)).toEqual(new Set([scenario.expected]));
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
    preserveActiveTurn: requested ? true : undefined,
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

it("stops before the first prompt reader when the runner cancels a scheduled handoff", async () => {
  const { input, controller, assertActive } = retryFixture();
  input.attempt.runId = "scheduled";
  input.attempt.prompt = "Import finished";
  input.attempt.abortSignal = new AbortController().signal;
  const assemble = vi.fn<ContextEngine["assemble"]>();
  input.activeContextEngine = createContextEngine({ assemble });
  const reason = new Error("runner closed");
  const preparation = withScheduledNoticePrompt(
    input.attempt.runId,
    async (_, signal) => {
      controller.abort(reason);
      signal?.throwIfAborted();
    },
    () => prepareEmbeddedAttemptHistory(input, assertActive),
  );
  await expect(preparation).rejects.toBe(reason);
  expect(assemble).not.toHaveBeenCalled();
});

it("cancels a pending history summary when the runner stops before the caller", async () => {
  const { input, controller, assertActive } = retryFixture();
  input.attempt.abortSignal = new AbortController().signal;
  const started = createDeferred<AbortSignal | undefined>();
  const pending = createDeferred<never>();
  using host = vi.spyOn(capabilities, "resolveContextEngineCapabilities");
  host.mockReturnValue({
    llm: {
      complete({ signal }) {
        started.resolve(signal);
        return pending.promise;
      },
    },
  });
  input.activeContextEngine = createContextEngine({
    async assemble({ runtimeContext, messages }) {
      assert(runtimeContext?.llm);
      await runtimeContext.llm.complete({ messages: [{ role: "user", content: "Summarize" }] });
      return { messages, estimatedTokens: 0 };
    },
  });
  const preparation = prepareEmbeddedAttemptHistory(input, assertActive);
  const signal = await awaitGateBeforeSettlement(started.promise, preparation, "summary missing");
  const reason = new Error("outer scope closed");
  controller.abort(reason);
  const providerReason = signal?.reason;
  pending.reject(reason);
  await expect(preparation).rejects.toBe(reason);
  expect(input.attempt.abortSignal.aborted).toBe(false);
  expect(providerReason).toBe(reason);
});

it.each([
  { limit: 1, windowed: true },
  { limit: 50, windowed: undefined },
])("reports whether a history limit of $limit left turns out", async ({ limit, windowed }) => {
  const { input, agent, messages, assertActive } = createFixture();
  messages.splice(
    0,
    messages.length,
    { role: "user", content: "first", timestamp: 1 },
    createAssistantOutput(model),
    { role: "user", content: "second", timestamp: 3 },
  );
  Object.assign(input.attempt, {
    sessionKey: "agent:main:telegram:direct:reader",
    sandboxSessionKey: "agent:main:telegram:direct:reader",
    config: { ...input.attempt.config, channels: { telegram: { dmHistoryLimit: limit } } },
  });
  const prepared = await prepareEmbeddedAttemptHistory(input, assertActive);
  expect(prepared.windowedHistory).toBe(windowed);
  expect(JSON.stringify(agent.state.messages).includes('"first"')).toBe(!windowed);
});

it("omits only old replay-safe bodies to fit a compacted retry without losing a send", async () => {
  const { input, agent, messages, assertActive } = retryFixture();
  const task = {
    role: "user" as const,
    content: "Send, then check logs",
    idempotencyKey: "turn",
    timestamp: 1,
  };
  const send = createAssistantOutput(model);
  send.stopReason = "toolUse";
  send.content = [
    { type: "toolCall", name: "message_send", id: "post", arguments: { text: "Report" } },
  ];
  const sent = makeTextToolResult("post", "message_send", "sent ".repeat(200), false, 2);
  const [first, old] = completedRead("first", "logs ".repeat(5000));
  const [last, recent] = completedRead("last", "latest ".repeat(100));
  messages.push(task, send, sent, first, old, last, recent);
  input.attempt.contextTokenBudget = 32_768;
  input.attempt.preserveActiveTurn = {
    contextTokenBudget: 4096,
    toolMetas: [
      { toolName: "message_send", toolCallId: "post", replaySafe: false },
      { toolName: "read", toolCallId: "first", replaySafe: true },
      { toolName: "read", toolCallId: "last", replaySafe: true },
    ],
  };
  const summary = { role: "user" as const, content: "Earlier logs were clean.", timestamp: 0 };
  const size = estimateVariableRequestTokens([summary], "");
  input.activeContextEngine = createContextEngine({
    info: { id: "summary", name: "Summary", ownsCompaction: true },
    assemble: async ({ tokenBudget = 0 }) => ({
      messages: tokenBudget >= size ? [summary] : [],
      estimatedTokens: size,
    }),
  });
  await prepareEmbeddedAttemptHistory(input, assertActive);
  expect(agent.state.messages).toMatchObject([
    summary,
    task,
    send,
    sent,
    first,
    { toolCallId: "first", content: [{ text: expect.stringContaining("omitted") }] },
    last,
    recent,
  ]);
  expect(old.content).toEqual([{ type: "text", text: "logs ".repeat(5000) }]);
});

it("keeps older reads that fit beside a reply capped below the compaction reserve", async () => {
  const { input, agent, messages, assertActive } = retryFixture();
  const task = { role: "user" as const, content: "Read", idempotencyKey: "turn", timestamp: 1 };
  const [call, old] = completedRead("first", "log ".repeat(1600));
  messages.push(task, call, old, ...completedRead("latest", "log ".repeat(1600)));
  input.attempt.model = { ...model, contextWindow: 4096, maxTokens: 2048 };
  input.prepared.sessionRuntime.transport.resolveOutputTokens = () => 256;
  input.attempt.contextTokenBudget = 4096;
  input.attempt.preserveActiveTurn = {
    contextTokenBudget: 4096,
    toolMetas: [{ toolName: "read", toolCallId: "first", replaySafe: true }],
  };
  input.activeContextEngine = createContextEngine({
    info: { id: "summary", name: "Summary", ownsCompaction: true },
  });
  await prepareEmbeddedAttemptHistory(input, assertActive);
  expect(agent.state.messages).toContainEqual(expect.objectContaining(old));
});

it("keeps the newest result under retry pressure even when a correction follows it", async () => {
  const { input, agent, messages, assertActive } = retryFixture();
  const task = { role: "user" as const, content: "Read", idempotencyKey: "turn", timestamp: 1 };
  const log = "log ".repeat(3500);
  const correction = { role: "user" as const, content: "Only report errors", timestamp: 3 };
  messages.push(task, ...completedRead("latest", log), correction);
  input.attempt.preserveActiveTurn = {
    contextTokenBudget: 4096,
    toolMetas: [{ toolName: "read", toolCallId: "latest", replaySafe: true }],
  };
  input.activeContextEngine = createContextEngine({
    info: { id: "summary", name: "Summary", ownsCompaction: true },
  });
  await prepareEmbeddedAttemptHistory(input, assertActive);
  expect(agent.state.messages.at(-2)).toMatchObject({ content: [{ text: log }] });
});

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

it("honors agents.defaults.contextHandoff.maxBytes during a model switch", async () => {
  mocks.realReplay.on = true;
  const runCase = async (contextHandoff?: { maxBytes?: string | number; windowShare?: number }) => {
    const fixture = createFixture();
    const entry = { sessionId: "parent-session", updatedAt: 1 };
    mocks.readEntry.mockResolvedValue({
      ...entry,
      goal: buildCreatedSessionGoal(entry, { objective: "Check the revised plan" }, 1),
    });
    const previous = { ...anthropicModel, id: "claude-sonnet-4-5", maxTokens: 8192 };
    fixture.messages.splice(0);
    for (let index = 0; index < 4; index++) {
      fixture.messages.push(
        { role: "user", content: `turn ${index} ` + "u".repeat(10_000), timestamp: index * 2 + 1 },
        {
          ...createAssistantOutput(previous),
          content: [{ type: "text", text: `reply ${index} ` + "r".repeat(12_000) }],
          timestamp: index * 2 + 2,
        },
      );
    }
    fixture.messages.push({ role: "user", content: "continue", timestamp: 20 });
    Object.assign(fixture.input.attempt, {
      replayCurrentTranscript: true,
      contextTokenBudget: 200_000,
      config: {
        ...fixture.input.attempt.config,
        ...(contextHandoff ? { agents: { defaults: { contextHandoff } } } : {}),
      },
    });
    Object.assign(fixture.input.prepared.sessionRuntime, {
      sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
    });
    fixture.input.prepared.sessionRuntime.agentSession.compactionEnabled = true;
    Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
      capabilityToolNames: new Set(["sessions_history"]),
      replayAllowedToolNames: new Set(["sessions_history"]),
    });
    const result = await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    return { sent: fixture.agent.state.messages, handoffRecord: result.handoffRecord };
  };

  const limitedRun = await runCase({ maxBytes: "48kb" });
  expect(JSON.stringify(limitedRun.sent[0])).toContain("Check the revised plan");
  expect(limitedRun.handoffRecord?.omitted).toBeGreaterThan(0);
  expect(JSON.stringify(limitedRun.sent[0])).toContain("[OpenClaw context handoff]");

  for (const limits of [undefined, { maxBytes: "256kb" }]) {
    const wholeRun = await runCase(limits);
    expect(wholeRun.handoffRecord).toBeUndefined();
    expect(JSON.stringify(wholeRun.sent)).not.toContain("[OpenClaw context handoff]");
    expect(wholeRun.sent.length).toBe(9);
  }
});

it.each([
  { chat: "on a plain key", expected: true },
  { chat: "on a plain key, with an account saved since", saved: true, expected: false },
  { chat: "on a saved account", saved: true, authProfileId: "anthropic:work", expected: true },
  { chat: "answered after its account was noted", servedAt: 1, expected: false },
  { chat: "from a shortened view", view: true, expected: undefined },
  { chat: "one reply into a shortened view", view: true, later: true, expected: undefined },
])("asks the previous model of a chat $chat: $expected", async (row) => {
  const fixture = createFixture();
  mocks.readEntry.mockResolvedValue(undefined);
  vi.spyOn(authProfiles, "ensureAuthProfileStoreAsync").mockResolvedValue({
    version: 1,
    profiles: row.saved
      ? { "anthropic:work": { type: "api_key", provider: "anthropic", key: "sk-test" } }
      : {},
  });
  const answer = createAssistantOutput(anthropicModel);
  answer.content = [{ type: "text", text: "Noted." }];
  fixture.messages.push(
    row.view
      ? Object.assign({ ...answer }, { __openclaw: { contextHandoff: { omitted: 4 } } })
      : answer,
    ...(row.later
      ? [
          { role: "user" as const, content: "And then?", timestamp: 18 },
          { ...answer, timestamp: 19 },
        ]
      : []),
    { role: "user", content: "continue", timestamp: 20 },
  );
  Object.assign(fixture.input.attempt, {
    replayCurrentTranscript: true,
    config: {
      ...fixture.input.attempt.config,
      agents: { defaults: { model: "test-provider/test-model" } },
    },
  });
  Object.assign(fixture.input.prepared.sessionRuntime, {
    sessionManager: { getSessionTarget: () => undefined, getBranch: () => [] },
  });
  fixture.input.prepared.sessionRuntime.agentSession.compactionEnabled = true;
  Object.assign(fixture.input.prepared.toolCatalog.toolSearchRunPlan, {
    capabilityToolNames: new Set(["sessions_history"]),
    replayAllowedToolNames: new Set(["sessions_history"]),
  });
  const key = promptCacheKeepWarmCandidateKey("main", "agent:main:main");
  const route = {
    provider: anthropicModel.provider,
    model: anthropicModel.id,
    authProfileId: row.authProfileId,
  };
  promptCacheKeepWarmState.served.set(key, { route, at: row.servedAt ?? Date.now() });
  try {
    const result = await prepareEmbeddedAttemptHistory(fixture.input, fixture.assertActive);
    expect(result.modelSwitch?.previousAvailable).toBe(row.expected);
  } finally {
    promptCacheKeepWarmState.served.delete(key);
  }
});
