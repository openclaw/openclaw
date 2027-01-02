import { realpathSync } from "node:fs";
import path from "node:path";
import {
  createAssistantMessageEventStream,
  type AssistantMessageEvent,
} from "openclaw/plugin-sdk/llm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { CliPluginInvocationResources } from "../../../cli/plugin-invocation-resources.js";
import { captureRuntimeConfigAsyncReader } from "../../../config/config.js";
import {
  SessionTranscriptWriterClaimReboundError,
  withOwnedSessionTranscriptWrites,
} from "../../../config/sessions/transcript-write-context.js";
import { getAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import {
  waitForDiagnosticEventsDrained,
  setDiagnosticsEnabledForProcess,
  resetDiagnosticEventsForTest,
} from "../../../infra/diagnostic-events.js";
import {
  getDiagnosticSessionActivitySnapshot,
  startDiagnosticRunActivityTracking,
  stopDiagnosticRunActivityTracking,
} from "../../../logging/diagnostic-run-activity.js";
import { recoverStuckDiagnosticSession } from "../../../logging/diagnostic-stuck-session-recovery.runtime.js";
import { logSessionStateChange } from "../../../logging/diagnostic.js";
import { resetDiagnosticStateForTest } from "../../../logging/diagnostic.test-support.js";
import { getCommandLaneSnapshot } from "../../../process/command-queue.js";
import { resetCommandQueueStateForTest } from "../../../process/command-queue.test-support.js";
import { withSessionTurn } from "../../../sessions/session-controller.admission.js";
import { createReplyOperation } from "../../../sessions/session-controller.js";
import { testing as replyRecoveryTesting } from "../../../sessions/session-controller.test-support.js";
import { AsyncWorkScope } from "../../../shared/async-work-scope.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../../state/openclaw-agent-db.js";
import {
  prepareAgentRunAdmission,
  createOperationalRunInstanceRef,
} from "../../admitted-run-context.js";
import {
  mergeAgentRunAttemptTerminal,
  projectAgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import { createTestCheckpoint } from "../../entered-gate.test-support.js";
import { withContextHandoff } from "../../harness/context-handoff.js";
import { withPreparedEmbeddedRunToolAuthority } from "../../harness/tool-authority.runtime.js";
import { observeSettlement } from "../../promise-settlement.test-support.js";
import { createAgentCleanupScope } from "../../run-cleanup-timeout.js";
import type { StreamFn } from "../../runtime/index.js";
import { guardSessionManager } from "../../session-tool-result-guard-wrapper.js";
import {
  createAssistant,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { log } from "../logger.js";
import {
  clearPromptCacheObservations,
  declarePromptHistoryRewrite,
} from "../prompt-cache-observability.js";
import { checkpointSummaryRequest } from "../provider-prompt-state.js";
import { detachActiveEmbeddedRun } from "../runs.js";
import { testing as embeddedRecoveryTesting } from "../runs.test-support.js";
import { buildSystemPromptRouteKey } from "../session-prompt-state.js";
import { abortable } from "./abortable.js";
import {
  createEmbeddedAttemptIdleInterruption,
  createEmbeddedAttemptRunAbort,
} from "./attempt-finalize.js";
import {
  cleanupEmbeddedAttemptSessionPhase,
  createEmbeddedAttemptSessionSettleTracker,
} from "./attempt-session-settle.js";
import { createStreamCustodyFixture } from "./attempt-stream-custody.test-support.js";
import { prepareCatalogExecutor } from "./attempt-stream-prepare.test-support.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "./attempt-transcript-lifecycle.js";
import { createEmbeddedRunLaneController } from "./lane-controller.js";
import { EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS } from "./lane-runtime.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import * as streamWrappers from "./stream-wrapper.js";
import type { EmbeddedAttemptExecutionState } from "./types.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
registerAgentSessionLoopTestLifecycle();

afterEach(async () => {
  vi.useRealTimers();
  await closeOpenClawAgentDatabasesAsync();
  closeOpenClawAgentDatabasesForTest();
});

const nextTurn = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

function createFixture(
  provider: StreamFn,
  options: Parameters<typeof createStreamCustodyFixture>[2] = {},
) {
  return createStreamCustodyFixture(
    () => realpathSync(tempDirs.make("openclaw-stream-custody-")),
    provider,
    options,
  );
}

it("reuses the fresh post-compaction measurement without forgetting missing cache telemetry", async () => {
  const model = { ...testModel, api: "openai-completions" as const };
  const fixture = await createFixture(() => {
    const stream = createAssistantMessageEventStream();
    stream.end(createAssistant(model, "ok"));
    return stream;
  });
  const guards = fixture.streamGuards;
  const { agent } = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
  const request = async (content: string, promptTokens: number) => {
    const context = { messages: [{ role: "user" as const, content, timestamp: 1 }] };
    const { previousRequest } = await guards.onModelRequest(model, context);
    const stream = await agent.streamFn(model, context, { signal: fixture.controller.signal });
    await stream.result();
    guards.onModelUsage({
      input: promptTokens,
      output: 5,
      cacheTelemetry: { state: "unavailable" },
      contextUsage: { state: "available", promptTokens, totalTokens: promptTokens + 5 },
    });
    return previousRequest?.contextTokens;
  };
  const { sessionId, sessionKey } = fixture.attempt;
  clearPromptCacheObservations(sessionId);
  try {
    await request("original", 8000);
    declarePromptHistoryRewrite({ sessionId, sessionKey, reason: "compaction" });
    expect(await request("summary", 1000)).toBeUndefined();
    expect(await request("summary", 1200)).toBe(1005);
    expect(guards.getPromptCacheObservation()).toMatchObject({
      cacheRead: undefined,
      changes: [{ code: "compaction" }],
    });
    declarePromptHistoryRewrite({ sessionId, sessionKey, reason: "compaction" });
    expect(await request("summary", 900)).toBeUndefined();
  } finally {
    clearPromptCacheObservations(sessionId);
  }
});

it.each([
  { cold: false, fresh: true },
  { cold: false, fresh: false },
  { cold: true, fresh: false },
  { cold: true, fresh: true },
])(
  "prices a pinned next turn using only measurements after compaction (cold=$cold, fresh=$fresh)",
  async ({ cold, fresh }) => {
    const { attempt, streamGuards, input, controller } = await createFixture(() => {
      const stream = createAssistantMessageEventStream();
      stream.end(createAssistant(testModel, "measured"));
      return stream;
    });
    const user = { role: "user" as const, content: "continue", timestamp: 1 };
    const retained = createAssistant(testModel, "retained", "stop", 22000);
    const messages = [{ ...user, content: "summary" }, retained, user];
    clearPromptCacheObservations(attempt.sessionId);
    try {
      if (!cold) {
        await streamGuards.onModelRequest(testModel, { messages: [user] });
        declarePromptHistoryRewrite({ ...attempt, reason: "compaction" });
      }
      await streamGuards.onModelRequest(testModel, { messages });
      const stream = await input.prepared.sessionRuntime.agentSession.activeSession.agent.streamFn(
        testModel,
        { messages },
        { signal: controller.signal },
      );
      await stream.result();
      if (fresh) {
        const answer = createAssistant(testModel, "measured", "stop", 1100);
        streamGuards.onModelUsage({
          input: 1100,
          output: 1,
          cacheTelemetry: { state: "unavailable" },
          contextUsage: answer.usage.contextUsage,
        });
        messages.push(answer);
      } else {
        streamGuards.onModelUsage(undefined);
      }
      const next = await createFixture(() => createAssistantMessageEventStream());
      next.input.prepared.sessionRuntime.state.systemPromptSeries = "pinned";
      const observed = await next.streamGuards.onModelRequest(testModel, {
        messages: [...messages, { ...user, content: "next" }],
      });
      expect(observed.previousRequest?.contextTokens).toBe(fresh ? 1101 : undefined);
    } finally {
      clearPromptCacheObservations(attempt.sessionId);
    }
  },
);

describe("provider count at the start of a turn", () => {
  type Context = Parameters<StreamFn>[1];
  type Fixture = Awaited<ReturnType<typeof createFixture>>;
  const otherModel = { ...testModel, id: "other-model" };
  const official = {
    ...testModel,
    provider: "openai",
    baseUrl: "https://api.openai.com/v1",
    textTokenProfile: "openai" as const,
  };
  const officialSibling = { ...official, id: "other-model" };
  const tool = (name: string) => ({ name, description: name, parameters: { type: "object" } });
  const user = { role: "user" as const, content: "continue", timestamp: 1 };
  const reply = (model = testModel) => ({
    ...createAssistant(model, "measured", "stop", 22000),
    timestamp: 2,
  });
  const largerReply = {
    ...createAssistant(officialSibling, "measured", "stop", 30000),
    timestamp: 2,
  };
  const withUnknownSize = {
    ...reply(officialSibling),
    usage: { ...reply().usage, contextUsage: { state: "unavailable" as const } },
  };
  const withoutSize = (timestamp: number) => ({
    ...reply(officialSibling),
    usage: {
      ...reply().usage,
      totalTokens: 0,
      contextUsage: { state: "available" as const, promptTokens: 0, totalTokens: 0 },
    },
    timestamp,
  });
  const recorded = reply();
  const { contextUsage: _measured, ...unmeasured } = recorded.usage;
  const replayed = { ...recorded, usage: unmeasured };
  const recordReply = async ({ manager }: Fixture) => {
    await manager.appendMessageAsync(recorded);
  };
  const base: Context = { messages: [user, reply(), user], tools: [tool("read")] };
  const row = (
    reason: string,
    change: {
      model?: typeof testModel;
      earlier?: Context;
      earlierModel?: typeof testModel;
      refused?: boolean;
      compacted?: boolean;
      measured?: boolean;
      context?: Partial<Context>;
      arrange?: (fixture: Fixture) => void | Promise<void>;
      counted?: string;
      reused?: number;
    } = {},
  ) => ({ reason, change });
  const estimate = ({ attempt, input }: Fixture, estimatedPromptTokens: number) => {
    attempt.contextTokenBudget = 1000;
    input.prepared.sessionRuntime.contextGuards.observeRequestPressure = async () => ({
      estimatedPromptTokens,
      source: "transcript_estimate",
    });
  };
  const savePrompt = async (
    { manager }: Fixture,
    model: typeof official,
    saved: { toolPolicy?: string; size?: number } = {},
  ) => {
    const routeKey = buildSystemPromptRouteKey({ ...model, model: model.id });
    const save = (data: object) =>
      manager.appendCustomEntryAsync("openclaw.system-prompt", { ...data, routeKey });
    await save({ restart: true });
    await save({
      restart: false,
      prefix: "",
      toolPolicy: saved.toolPolicy ?? "same",
      tools: [{ ...tool("read"), description: `read${"x".repeat(saved.size ?? 0)}` }],
    });
  };
  const switchModel = ({ input }: Fixture) =>
    Object.assign(input.prepared.sessionRuntime.state, {
      restoredTools: undefined,
      systemPromptSeries: "restarted:route:model",
      toolPolicy: "same",
    });
  const switched =
    (source: Partial<typeof official> = {}, toolPolicy = "same") =>
    async (fixture: Fixture) => {
      switchModel(fixture);
      await savePrompt(fixture, { ...officialSibling, ...source }, { toolPolicy });
      await fixture.manager.appendMessageAsync(reply(officialSibling));
      await savePrompt(fixture, official, { size: 8_000 });
    };
  const restored =
    (savedAt: number, hadThem: boolean) =>
    async ({ input, manager }: Fixture) => {
      await manager.appendMessageAsync(reply());
      input.prepared.sessionRuntime.state.restoredTools = {
        names: new Set(["read"]),
        savedAt: new Date(savedAt).toISOString(),
        firstReply: manager.getBranch().length - (hadThem ? 1 : 0),
      };
    };
  const endHistory = async ({ manager }: Fixture, boundary: string) => {
    await (boundary === "reset"
      ? manager.appendResetBoundaryAsync("idle", manager.getLeafId()!)
      : manager.appendCompactionAsync(boundary, manager.getLeafId()!, 1));
  };
  const restart = (fixture: Fixture) => {
    fixture.input.prepared.sessionRuntime.state.systemPromptSeries = "restarted:model-change";
  };

  it.each([
    row("reused after a restart", { reused: 22001 }),
    row("reused with an unchanged prefix", {
      earlier: { ...base, messages: [user] },
      context: { messages: [user, reply(), user] },
      reused: 22001,
    }),
    row("reused after a request to another model", {
      earlier: base,
      earlierModel: otherModel,
      reused: 22001,
    }),
    row("reused after another model was refused in a chat it once answered", {
      earlier: { ...base, messages: [user] },
      refused: true,
      arrange: async ({ manager }) => {
        await manager.appendMessageAsync(createAssistant(otherModel, "other"));
      },
      reused: 22001,
    }),
    row("reused inside a view that dropped the count", {
      earlier: { ...base, messages: [user] },
      context: { messages: [user, replayed, user] },
      arrange: recordReply,
      reused: 22001,
    }),
    row("no-usable-reply-from:1", {
      earlier: { ...base, messages: [user] },
      context: {
        messages: [user, { ...replayed, usage: { ...unmeasured, totalTokens: 0 } }, user],
      },
      arrange: recordReply,
      counted: "none",
    }),
    row("no-usable-reply-from:3", {
      earlier: { ...base, messages: [user, replayed, user] },
      context: { messages: [user, replayed, user] },
      arrange: recordReply,
      counted: "none",
    }),
    row("changed:tools", { earlier: { ...base, tools: [tool("write")] } }),
    row("changed:compaction", { earlier: base, compacted: true }),
    row("changed:history", {
      earlier: { ...base, messages: [{ ...user, content: "before it was shortened" }] },
      refused: true,
    }),
    row("changed:tools", {
      earlier: base,
      compacted: true,
      measured: true,
      context: { tools: [tool("write")] },
    }),
    row("partial-history", {
      arrange: ({ attempt }) => {
        attempt.config = { plugins: { slots: { contextEngine: "external" } } };
      },
    }),
    row("tools-not-restored", {
      arrange: ({ input }) => {
        input.prepared.sessionRuntime.state.restoredTools = undefined;
      },
    }),
    row("new-tool", { context: { tools: [tool("read"), tool("write")] } }),
    row("image", {
      context: {
        messages: [
          { ...user, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
          reply(),
          user,
        ],
      },
    }),
    row("partial-measurement", {
      arrange: async ({ manager }) => {
        await manager.appendMessageAsync({
          ...createAssistant(otherModel, "other"),
          provider: "other-provider",
        });
      },
    }),
    row("partial-measurement", {
      arrange: async ({ manager }) => {
        await manager.appendMessageAsync(
          withContextHandoff(createAssistant(otherModel, "other"), { omitted: 2 }),
        );
      },
    }),
    row("partial-measurement", {
      arrange: async ({ manager }) => {
        const mirrored = { __openclaw: { mirrorOrigin: "codex-app-server" } };
        await manager.appendMessageAsync(
          Object.assign(createAssistant(otherModel, "other"), mirrored),
        );
      },
    }),
    row("reused after an earlier answer of a sibling model", {
      arrange: async ({ manager }) => {
        await manager.appendMessageAsync(createAssistant(otherModel, "other"));
      },
      reused: 22001,
    }),
    row("reused from a sibling model", {
      model: official,
      context: { messages: [user, reply(officialSibling), user] },
      arrange: switched(),
      reused: 22001,
    }),
    row("reused from a sibling model that was sent a smaller tool", {
      model: official,
      context: {
        messages: [user, reply(officialSibling), user],
        tools: [{ ...tool("read"), description: `read${"x".repeat(4_000)}` }],
      },
      arrange: switched(),
      reused: 23201,
    }),
    row("reused from a sibling model in front of this model's reply that is not sent", {
      model: official,
      context: { messages: [user, reply(officialSibling), user] },
      arrange: async (fixture) => {
        switchModel(fixture);
        await savePrompt(fixture, officialSibling);
        await fixture.manager.appendMessageAsync(reply(officialSibling));
        await savePrompt(fixture, official, { size: 8_000 });
        await fixture.manager.appendMessageAsync({ ...reply(official), timestamp: 3 });
        fixture.input.prepared.sessionRuntime.state.restoredTools = {
          names: new Set(["read"]),
          savedAt: new Date(3).toISOString(),
        };
      },
      reused: 22001,
    }),
    row("reused from a sibling model whose later reply, asked with more, is not sent", {
      model: official,
      context: {
        messages: [user, reply(officialSibling), { ...user, timestamp: 3 }],
        tools: [{ ...tool("read"), description: `read${"x".repeat(4_000)}` }],
      },
      arrange: async (fixture) => {
        await switched()(fixture);
        await savePrompt(fixture, officialSibling, { size: 4_000 });
        await fixture.manager.appendMessageAsync({ ...reply(officialSibling), timestamp: 3 });
      },
      reused: 23201,
    }),
    row("reused from a sibling model that answered after this model's own prefix", {
      model: official,
      earlier: { ...base, messages: [user] },
      earlierModel: official,
      context: { messages: [user, reply(official), user, reply(officialSibling), user] },
      arrange: switched(),
      reused: 22001,
    }),
    ...[3, 2].map((timestamp) =>
      row("reused from a sibling model whose later reply, asked with more, reported zero", {
        model: official,
        context: {
          messages: [user, reply(officialSibling), user, withoutSize(timestamp), user],
          tools: [{ ...tool("read"), description: `read${"x".repeat(4_000)}` }],
        },
        arrange: async (fixture) => {
          await switched()(fixture);
          await savePrompt(fixture, officialSibling, { size: 4_000 });
          await fixture.manager.appendMessageAsync(withoutSize(timestamp));
        },
        reused: 23201,
      }),
    ),
    row("reused from the later of a sibling model's two replies that carry one rounded time", {
      model: official,
      context: { messages: [user, reply(officialSibling), user, largerReply, user] },
      arrange: async (fixture) => {
        await switched()(fixture);
        await savePrompt(fixture, officialSibling);
        await fixture.manager.appendMessageAsync(largerReply);
      },
      reused: 30001,
    }),
    ...["summary", "reset"].map((boundary) =>
      row("tools-not-restored", {
        model: official,
        context: { messages: [user, reply(officialSibling), user] },
        arrange: async (fixture) => {
          await switched()(fixture);
          await endHistory(fixture, boundary);
        },
        counted: "none",
      }),
    ),
    row("reused from a sibling model whose later reply looks the same but reported no size", {
      model: official,
      context: {
        messages: [user, reply(officialSibling), user, withUnknownSize, user],
        tools: [{ ...tool("read"), description: `read${"x".repeat(4_000)}` }],
      },
      arrange: async (fixture) => {
        await switched()(fixture);
        await savePrompt(fixture, officialSibling, { size: 4_000 });
        await fixture.manager.appendMessageAsync(withUnknownSize);
      },
      reused: 23201,
    }),
    ...[reply(officialSibling), { ...withUnknownSize, timestamp: 10 }].map((later) =>
      row("tools-not-restored", {
        model: official,
        context: {
          messages: [user, { ...reply(officialSibling), timestamp: later.timestamp }, user, later],
        },
        arrange: async (fixture) => {
          await switched()(fixture);
          await savePrompt(fixture, officialSibling, { size: 4_000 });
          await fixture.manager.appendMessageAsync(later);
        },
        counted: "none",
      }),
    ),
    row("tools-not-restored", {
      model: official,
      context: { messages: [user, reply(officialSibling), user] },
      arrange: switched({ baseUrl: "https://proxy.example/v1" }),
      counted: "none",
    }),
    row("tools-not-restored", {
      model: official,
      context: { messages: [user, reply(officialSibling), user] },
      arrange: switched({}, "another"),
      counted: "none",
    }),
    row("tools-not-restored", {
      model: official,
      context: { messages: [user, reply(officialSibling), user] },
      arrange: ({ input }) => {
        input.prepared.sessionRuntime.state.restoredTools = undefined;
      },
      counted: "none",
    }),
    row("no-usable-reply-from:0", {
      context: { messages: [user, reply(otherModel), user] },
      counted: "none",
    }),
    row("system-prompt:restarted:model-change", { arrange: restart }),
    row("system-prompt:restarted:model-change", {
      earlier: { ...base, messages: [user] },
      arrange: restart,
    }),
    row("no-usable-reply-from:3", {
      arrange: ({ input }) => {
        input.prepared.sessionRuntime.state.restoredTools = {
          names: new Set(["read"]),
          savedAt: new Date(3).toISOString(),
        };
      },
    }),
    row("reused from a reply that had the saved tools", {
      arrange: restored(3, true),
      reused: 22001,
    }),
    row("no-usable-reply-from:3", { arrange: restored(1, false) }),
    ...["summary", "reset"].map((boundary) =>
      row("no-usable-reply-from:3", {
        arrange: async (fixture) => {
          await restored(0, true)(fixture);
          await endHistory(fixture, boundary);
        },
      }),
    ),
    row("no-usable-reply-from:3", {
      context: { messages: [user, { ...reply(), timestamp: 4 }, user] },
      arrange: async (fixture) => {
        await restored(5, false)(fixture);
        await fixture.manager.appendMessageAsync({ ...reply(otherModel), timestamp: 4 });
      },
    }),
    row("no-usable-reply-from:0", {
      context: {
        messages: [user, reply(), user, reply(otherModel), user],
      },
    }),
    row("no-usable-reply-from:0", {
      context: {
        messages: [
          user,
          { ...reply(), usage: { ...reply().usage, contextUsage: { state: "unavailable" } } },
          user,
        ],
      },
      counted: "none",
    }),
  ])("$reason", async ({ reason, change }) => {
    vi.stubEnv("OPENCLAW_PROMPT_CACHE_ASSERT", "0");
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const provider = () => createAssistantMessageEventStream();
    const { sessionId, sessionKey } = (await createFixture(provider)).attempt;
    clearPromptCacheObservations(sessionId);
    try {
      if (change.earlier) {
        const earlier = await createFixture(provider);
        const model = change.earlierModel ?? testModel;
        await earlier.streamGuards.onModelRequest(model, change.earlier);
        if (change.refused) {
          const refused = await createFixture(provider);
          await refused.streamGuards.onModelRequest(otherModel, base);
        }
      }
      if (change.compacted) {
        declarePromptHistoryRewrite({ sessionId, sessionKey, reason: "compaction" });
      }
      if (change.measured) {
        const summarized = await createFixture(() => {
          const stream = provider();
          stream.end(reply());
          return stream;
        });
        await summarized.streamGuards.onModelRequest(testModel, base);
        await (await summarized.open()).result();
        const { usage } = reply();
        summarized.streamGuards.onModelUsage({
          ...usage,
          cacheTelemetry: { state: "unavailable" },
        });
      }
      const model = change.model ?? testModel;
      const fixture = await createFixture(provider, { deferStreamGuards: true, model });
      const { state } = fixture.input.prepared.sessionRuntime;
      state.systemPromptSeries = "pinned";
      state.restoredTools = { names: new Set(["read"]) };
      fixture.attempt.runId = "first line\nsecond line";
      estimate(fixture, 500);
      await change.arrange?.(fixture);
      fixture.prepareStreamGuards();
      info.mockClear();
      const { previousRequest } = await fixture.streamGuards.onModelRequest(model, {
        ...base,
        ...change.context,
      });
      expect(previousRequest?.contextTokens).toBe(change.reused);
      const lines = info.mock.calls.flatMap(([line]) =>
        line.startsWith("[context-pressure]") ? [line] : [],
      );
      expect(lines).toEqual(
        change.reused === undefined
          ? [
              "[context-pressure] provider count not reused: runId=first linesecond line " +
                `reason=${reason} counted-in-request=${change.counted ?? "22001"} estimated=500`,
            ]
          : [],
      );
    } finally {
      vi.unstubAllEnvs();
      info.mockRestore();
      clearPromptCacheObservations(sessionId);
    }
  });

  it("stays silent while the chat fits half the window", async () => {
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    try {
      const fixture = await createFixture(() => createAssistantMessageEventStream());
      clearPromptCacheObservations(fixture.attempt.sessionId);
      estimate(fixture, 499);
      await fixture.streamGuards.onModelRequest(testModel, base);
      expect(info).not.toHaveBeenCalledWith(expect.stringContaining("[context-pressure]"));
    } finally {
      info.mockRestore();
    }
  });
});

describe("installed replay repair ownership", () => {
  it("reports the dispatch wait once a boundary checkpoint has finished summarizing", async () => {
    const source = createAssistantMessageEventStream();
    const fixture = await createFixture(() => source);
    const waits: string[] = [];
    fixture.input.setup.recordPrepWait = (name) => waits.push(name);
    const summaryStarted = createDeferred();
    const compacting = fixture.streamGuards.measureRequestBoundaryCompaction(async () => {
      const stream = await checkpointSummaryRequest.run(true, fixture.open);
      summaryStarted.resolve();
      await stream.result();
    });
    try {
      await Promise.race([summaryStarted.promise, compacting]);
      expect(fixture.input.setup.emitPrepStageSummary).not.toHaveBeenCalled();
      source.end(createAssistant(testModel, [{ type: "text", text: "Synthetic checkpoint" }]));
      await compacting;
      expect(waits).toEqual(["model-dispatch.compaction-summary"]);
      expect(fixture.input.setup.emitPrepStageSummary).toHaveBeenCalledExactlyOnceWith(
        "model-dispatch",
      );
    } finally {
      source.end();
      await compacting;
    }
  });

  it("does not join absent replay repairs for streamed deltas", async () => {
    const originalWrap = streamWrappers.wrapStreamObjectSettlement;
    const join = vi.fn<() => Promise<unknown>>();
    using _ = vi
      .spyOn(streamWrappers, "wrapStreamObjectSettlement")
      .mockImplementation((stream, settle, beforeEvent, close) => {
        return originalWrap(stream, join.mockImplementation(settle), beforeEvent, close);
      });
    const source = createAssistantMessageEventStream();
    const final = createAssistant(testModel, [{ type: "text", text: "Synthetic response" }]);
    const response = await (await createFixture(() => source, { thinkingRecovery: true })).open();
    const iterator = response[Symbol.asyncIterator]();
    try {
      for (let index = 0; index < 16; index++) {
        const event = { type: "text_delta", contentIndex: 0, delta: "x" } as const;
        source.push(event);
        const next = await iterator.next();
        expect(next.done).toBe(false);
        expect(next.value).toBe(event);
      }
      expect(join).not.toHaveBeenCalled();
      source.end(final);
      await response.result();
      expect(join).toHaveBeenCalledOnce();
      expect((await iterator.next()).done).toBe(true);
      expect(join).toHaveBeenCalledTimes(2);
    } finally {
      source.end(final);
      await iterator.return?.();
      await response.result();
    }
  });

  it("keeps the newer model request active when an older result finishes late", async () => {
    const firstSource = createAssistantMessageEventStream();
    const secondSource = createAssistantMessageEventStream();
    const provider = vi
      .fn<StreamFn>()
      .mockReturnValueOnce(firstSource)
      .mockReturnValueOnce(secondSource);
    const fixture = await createFixture(provider);
    let first: Awaited<ReturnType<typeof fixture.open>> | undefined;
    let second: Awaited<ReturnType<typeof fixture.open>> | undefined;
    try {
      first = await fixture.open();
      expect(fixture.streamGuards.isModelCallActive()).toBe(true);
      second = await fixture.open();
      expect(fixture.streamGuards.isModelCallActive()).toBe(true);
      expect(fixture.input.setup.emitPrepStageSummary).toHaveBeenCalledExactlyOnceWith(
        "model-dispatch",
      );
      expect(fixture.input.setup.prepStages.snapshot().stages.map(({ name }) => name)).toEqual([
        "model-dispatch",
      ]);
      firstSource.end(createAssistant(testModel, [{ type: "text", text: "Older result" }]));
      await first.result();
      expect(fixture.streamGuards.isModelCallActive()).toBe(true);
      secondSource.end(createAssistant(testModel, [{ type: "text", text: "Current result" }]));
      await second.result();
      expect(fixture.streamGuards.isModelCallActive()).toBe(false);
    } finally {
      firstSource.end();
      secondSource.end();
      await Promise.allSettled([first?.result(), second?.result()]);
    }
  });

  it("closes a partial-only thinking stream without waiting for ordinary provider completion", async () => {
    const source = createAssistantMessageEventStream();
    const fixture = await createFixture(
      (model) => {
        source.push({
          type: "start",
          partial: createAssistant(model, [{ type: "text", text: "Synthetic partial" }]),
        });
        return source;
      },
      { thinkingRecovery: true },
    );
    const work = new AsyncWorkScope();
    const response = await work.run(fixture.open);
    const iterator = work.run(() => response[Symbol.asyncIterator]());
    let returned: Promise<unknown> | undefined;
    let draining: Promise<void> | undefined;
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        done: false,
        value: { type: "start" },
      });
      returned = Promise.resolve(iterator.return?.());
      const closed = observeSettlement(returned);
      await nextTurn();
      expect(closed()).toBe(true);
      expect(fixture.repaired).not.toHaveBeenCalled();
      draining = work.drain();
      const drained = observeSettlement(draining);
      await nextTurn();
      expect(drained()).toBe(false);
      source.end(
        createAssistant(fixture.attempt.model, [{ type: "text", text: "Synthetic completion" }]),
      );
      await draining;
    } finally {
      source.end(createAssistant(fixture.attempt.model, []));
      await Promise.allSettled([returned, draining]);
      await work.drain();
    }
  });

  it.each([
    { failureMode: "request-rejection", boundary: "return-before-next" },
    { failureMode: "stream-rejection", boundary: "concurrent-results" },
    { failureMode: "promised-stream-rejection", boundary: "event" },
  ] as const)(
    "keeps $boundary behind the admitted thinking repair after $failureMode",
    async ({ failureMode, boundary }) => {
      let requests = 0;
      const fixture = await createFixture(
        (model) => {
          if (++requests === 1 && failureMode === "request-rejection") {
            return Promise.reject(new Error("thinking signature invalid"));
          }
          const stream = createAssistantMessageEventStream();
          if (requests === 1) {
            stream.push({
              type: "error",
              reason: "error",
              error: {
                ...createAssistant(model, [], "error"),
                errorMessage: "thinking signature invalid",
              },
            });
          } else {
            stream.push({
              type: "done",
              reason: "stop",
              message: createAssistant(model, [
                { type: "text", text: "Synthetic recovered response" },
              ]),
            });
          }
          return failureMode === "promised-stream-rejection" ? Promise.resolve(stream) : stream;
        },
        { thinkingRecovery: true },
      );
      const held = await fixture.holdWriter();
      const pending: Promise<unknown>[] = [];
      let iterator: AsyncIterator<AssistantMessageEvent> | undefined;
      try {
        const response = await fixture.open();
        iterator = response[Symbol.asyncIterator]();
        if (boundary === "concurrent-results") {
          pending.push(response.result(), response.result());
        } else {
          pending.push(
            boundary === "event" ? iterator.next() : Promise.resolve(iterator.return?.()),
          );
        }
        const settled = pending.map(observeSettlement);
        await nextTurn();
        expect(requests).toBe(2);
        expect(fixture.thinkingPresent()).toBe(true);
        expect(settled.map((read) => read())).toEqual(pending.map(() => false));
        held.release();
        await Promise.all(pending);
        expect(fixture.thinkingPresent()).toBe(false);
        expect(fixture.repaired).toHaveBeenCalledOnce();
      } finally {
        held.release();
        await Promise.allSettled([held.work, ...pending]);
        await iterator?.return?.();
      }
    },
  );

  it.each([false, true])(
    "owns cancelled next and one return through late settlement (return rejects=%s)",
    async (rejectReturn) => {
      const entered = createDeferred();
      const sourceNext = createDeferred<IteratorResult<AssistantMessageEvent>>();
      const sourceReturn = createDeferred<IteratorResult<AssistantMessageEvent>>();
      const final = createAssistant(testModel, [{ type: "text", text: "Late response" }]);
      const returnSource = vi.fn(() => sourceReturn.promise);
      const fixture = await createFixture(() => ({
        [Symbol.asyncIterator]: () => ({
          next: () => {
            entered.resolve();
            return sourceNext.promise;
          },
          return: returnSource,
        }),
        result: async () => final,
      }));
      const work = new AsyncWorkScope();
      const cleanup = createAgentCleanupScope();
      const response = await work.run(fixture.open);
      const iterator = work.run(() => response[Symbol.asyncIterator]());
      const pending = cleanup.run(() => iterator.next());
      const reason = new Error("Synthetic iterator cancellation");
      const returnFailure = new Error("Synthetic iterator return failure");
      let draining: Promise<void> | undefined;
      let returned: Promise<unknown> | undefined;
      try {
        await entered.promise;
        fixture.controller.abort(reason);
        await expect(pending).rejects.toMatchObject({ name: "AbortError", cause: reason });
        returned = Promise.resolve(iterator.return?.());
        void returned.catch(() => {});
        draining = work.drain();
        const drained = observeSettlement(draining);
        await nextTurn();
        expect(returnSource).toHaveBeenCalledOnce();
        expect(drained()).toBe(false);
        if (rejectReturn) {
          sourceReturn.reject(returnFailure);
        } else {
          sourceReturn.resolve({ done: true, value: undefined });
        }
        await nextTurn();
        expect(drained()).toBe(false);
        sourceNext.resolve({ done: true, value: undefined });
        await draining;
        await returned.catch(() => {});
        expect(returnSource).toHaveBeenCalledOnce();
        expect(cleanup.outcome).toBe(rejectReturn ? "uncertain" : "closed");
      } finally {
        sourceNext.resolve({ done: true, value: undefined });
        sourceReturn.resolve({ done: true, value: undefined });
        await Promise.allSettled([pending, returned, draining]);
        await work.drain();
      }
    },
  );

  it("retains the SDK prompt's parent runtime after the transcript teardown budget expires", async () => {
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle({
      runId: "stream-custody-run",
      sessionId: "stream-custody",
    });
    const writeStarted = createDeferred();
    let prompting = false;
    const provider = vi.fn(() => {
      const stream = createAssistantMessageEventStream();
      stream.end(createAssistant(testModel, [{ type: "text", text: "Synthetic response" }]));
      return stream;
    });
    const fixture = await createFixture(provider, {
      withSessionWriteSettlement: (operation) =>
        lifecycle.withTranscriptWrite(() => {
          if (prompting) {
            writeStarted.resolve();
          }
          return operation();
        }),
    });
    const session = fixture.session;
    if (!session) {
      throw new Error("SDK session was not created");
    }
    const manager = guardSessionManager(fixture.manager, { runId: fixture.attempt.runId });
    const tracker = createEmbeddedAttemptSessionSettleTracker(session);
    const held = await fixture.holdWriter();
    const parent = new CliPluginInvocationResources();
    const releaseRuntime = vi.fn(async () => {});
    parent.adopt({ release: releaseRuntime });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let prompt: Promise<void> | undefined;
    let abort: Promise<void> | undefined;
    let release: Promise<void> | undefined;
    const logical = parent.run(async () => {
      prompting = true;
      prompt = tracker.trackPromptSettlePromise(session.prompt("Synthetic queued prompt"));
      void prompt.catch(() => {});
      await writeStarted.promise;
      const reason = new Error("Synthetic cancellation while message persistence is queued");
      fixture.controller.abort(reason);
      abort = tracker.abortActiveSession(reason);
      void abort.catch(() => {});
      await cleanupEmbeddedAttemptSessionPhase({
        attempt: { ...fixture.attempt, abortSignal: fixture.controller.signal },
        session,
        sessionManager: manager,
        transcriptLifecycle: lifecycle,
        trajectoryRecorder: null,
        trajectoryEndRecorded: false,
        buildAbortSettlePromise: tracker.buildAbortSettlePromise,
        state: {
          terminal: { kind: "aborted", source: "external" },
          beforeAgentRunBlockedBy: undefined,
        },
      });
    });
    try {
      const logicalSettled = observeSettlement(logical);
      await writeStarted.promise;
      await nextTurn();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(logicalSettled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(2_000);
      await logical;
      release = parent.release();
      const released = observeSettlement(release);
      await nextTurn();
      expect(released()).toBe(false);
      expect(releaseRuntime).not.toHaveBeenCalled();
      expect(provider).not.toHaveBeenCalled();
      held.release();
      await Promise.allSettled([prompt, abort]);
      await release;
      expect(session.isStreaming).toBe(false);
      expect(releaseRuntime).toHaveBeenCalledOnce();
    } finally {
      held.release();
      await Promise.allSettled([logical, prompt, abort, held.work]);
      await parent.release();
    }
  });
});

it.for(["caller cancellation", "reclamation"] as const)(
  "retains watchdog recovery custody until %s",
  async (ending, { signal }) => {
    await captureRuntimeConfigAsyncReader()();
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    setDiagnosticsEnabledForProcess(true);
    startDiagnosticRunActivityTracking();
    const enteredProvider = createTestCheckpoint();
    const providerAborted = createDeferred();
    const releaseProvider = createDeferred();
    const work = new AsyncWorkScope();
    let providerSettled = () => false;
    let releaseRawProvider: (() => void) | undefined;
    let idleInterrupt: ((error: Error) => boolean) | undefined;
    const provider: StreamFn = (model, _context, options) => {
      const source = createAssistantMessageEventStream();
      providerSettled = observeSettlement(source.result());
      source.push({ type: "start", partial: createAssistant(model, []) });
      releaseRawProvider = () => {
        const interrupted = createAssistant(model, [], "aborted");
        source.push({ type: "error", reason: "aborted", error: interrupted });
        source.end();
      };
      const onAbort = () => {
        providerAborted.resolve();
        void releaseProvider.promise.then(() => {
          options?.signal?.removeEventListener("abort", onAbort);
          releaseRawProvider?.();
        });
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      if (options?.signal?.aborted) {
        onAbort();
      }
      enteredProvider.resolve();
      return source;
    };
    const fixture = await createFixture(provider, {
      withSessionWriteSettlement: async (operation) => operation(),
      onIdleTimeout: (error) => idleInterrupt?.(error),
      deferStreamGuards: true,
    });
    const session = fixture.session;
    if (!session) {
      throw new Error("real AgentSession was not constructed");
    }
    const operation = createReplyOperation({
      sessionKey: fixture.attempt.sessionKey!,
      sessionId: fixture.attempt.sessionId,
      resetTriggered: false,
    });
    operation.setPhase("running");
    const admission = prepareAgentRunAdmission({
      cfg: {},
      operationalRunInstance: createOperationalRunInstanceRef(fixture.attempt.runId),
      facts: {
        agentId: "main",
        runId: fixture.attempt.runId,
        ingress: { kind: "system", state: "present", boundary: "watchdog-custody" },
      },
    });
    let active: Promise<void> | undefined;
    let queued: Promise<void> | undefined;
    let recovery: ReturnType<typeof recoverStuckDiagnosticSession> | undefined;
    let repeatedRecovery: ReturnType<typeof recoverStuckDiagnosticSession> | undefined;
    let prompt: Promise<void> | undefined;
    let lateTranscriptWrite: (() => Promise<unknown>) | undefined;
    let prepared: ReturnType<typeof prepareCatalogExecutor> | undefined;
    const tracker = createEmbeddedAttemptSessionSettleTracker(session);
    const state: Pick<EmbeddedAttemptExecutionState, "terminal"> = { terminal: { kind: "ok" } };
    let generation = getAgentEventLifecycleGeneration();
    let params: RunEmbeddedAgentParams & { sessionFile: string } = {
      config: fixture.attempt.config,
      runId: fixture.attempt.runId,
      sessionId: fixture.attempt.sessionId,
      sessionKey: fixture.attempt.sessionKey,
      sessionTarget: fixture.manager.getSessionTarget(),
      provider: fixture.attempt.provider,
      model: fixture.attempt.modelId,
      workspaceDir: path.dirname(fixture.manager.getSessionTarget()!.storePath!),
      sessionFile: path.join(
        path.dirname(fixture.manager.getSessionTarget()!.storePath!),
        `${fixture.attempt.sessionId}.jsonl`,
      ),
      prompt: "Wait for the model",
      timeoutMs: 3_600_000,
      abortSignal: operation.abortSignal,
      replyOperation: operation,
    };
    const lane = createEmbeddedRunLaneController({
      getLifecycleGeneration: () => generation,
      getParams: () => params,
      globalLane: "test:watchdog-custody-global",
      initialQueuedLifecycleGeneration: generation,
      setLifecycleGeneration: (value) => {
        generation = value;
      },
      setParams: (value) => {
        params = value;
      },
    });
    let attemptControls: ReturnType<typeof lane.createAttemptControls> | undefined;
    try {
      const admittedRunContext = await admission.admit("embedded", "watchdog-custody");
      params = { ...params, admittedRunContext };
      active = lane.enqueueSession(async () => {
        await lane.enqueueGlobal(() =>
          withPreparedEmbeddedRunToolAuthority(
            { admittedRunContext, replyOperation: operation },
            {
              ...fixture.attempt,
              sessionTarget: params.sessionTarget,
              workspaceDir: params.workspaceDir,
              sessionFile: params.sessionFile,
              prompt: params.prompt,
              timeoutMs: params.timeoutMs,
              abortSignal: params.abortSignal,
              replyOperation: operation,
              agentId: "main",
            },
            undefined,
            async (ownedAttempt) => {
              const controls = lane.createAttemptControls({ admittedRunContext });
              attemptControls = controls;
              const watchdogAttempt = operation.watchdog.attachAttempt({
                assertCurrent() {
                  if (!controls.isCurrent()) {
                    throw new Error("Stream-custody attempt is no longer current");
                  }
                },
              });
              controls.bindWatchdogAttempt(watchdogAttempt);
              fixture.prepareStreamGuards(watchdogAttempt);
              const nativeAbort = createEmbeddedAttemptRunAbort({
                abortActiveSession: tracker.abortActiveSession,
                activeSession: session,
                attempt: { ...fixture.attempt, onAttemptTimeout: controls.onAttemptTimeout },
                getQueueHandle: () => prepared?.queueHandle,
                isProbeSession: false,
                log: { warn: () => {} },
                runAbortController: fixture.controller,
                state,
              });
              idleInterrupt = createEmbeddedAttemptIdleInterruption({
                runAbortController: fixture.controller,
                activeSession: session,
                state,
                abortRun: nativeAbort,
              });
              prepared = prepareCatalogExecutor({
                activeSession: session,
                sessionManager: fixture.manager,
                diagnosticOwner: fixture.diagnosticOwner,
                attempt: {
                  ...ownedAttempt,
                  abortSignal: controls.abortSignal,
                  replyOperation: operation,
                  onAttemptAbort: controls.onAttemptAbort,
                },
                sessionKey: fixture.attempt.sessionKey,
                replyOperation: operation,
                streamReplies: false,
                runAbortController: fixture.controller,
                abortRun: nativeAbort,
                recoverStalledModelCall: () =>
                  fixture.streamGuards.isModelCallActive() &&
                  idleInterrupt?.(
                    new Error(
                      "LLM idle timeout (diagnostic stuck recovery): no response from model",
                    ),
                  ) === true,
                markExternalAbort: () => {
                  state.terminal = mergeAgentRunAttemptTerminal(state.terminal, {
                    kind: "aborted",
                    source: "external",
                  });
                },
                getRunState: () => ({
                  ...projectAgentRunAttemptTerminal(state.terminal),
                  yieldDetected: false,
                }),
              });
              const transcriptContext = {
                sessionTarget: params.sessionTarget,
                withTranscriptWrite: async <T>(write: () => T | Promise<T>) => await write(),
              };
              lateTranscriptWrite = () =>
                withOwnedSessionTranscriptWrites(transcriptContext, () =>
                  fixture.manager.appendMessageAsync(
                    createAssistant(fixture.attempt.model, [{ type: "text", text: "Late write" }]),
                  ),
                );
              try {
                prompt = tracker.trackPromptSettlePromise(
                  work.run(() =>
                    withOwnedSessionTranscriptWrites(transcriptContext, () =>
                      session.prompt("Wait for the model"),
                    ),
                  ),
                );
                void prompt.catch(() => {});
                await abortable(fixture.controller.signal, prompt).catch(() => {});
                await tracker.buildAbortSettlePromise();
                await work.drain();
              } finally {
                controls.close();
                operation.complete();
              }
              return { payloads: [], meta: { durationMs: 0 } };
            },
          ),
        );
      });
      void active.catch(() => {});
      const activeSettled = observeSettlement(active);
      const ownerSettled = observeSettlement(operation.ownerSettlement);
      await enteredProvider.waitBefore(
        active,
        "Watchdog attempt settled before entering the provider",
        signal,
      );
      if (!prepared || !attemptControls || !lateTranscriptWrite) {
        throw new Error("Stream-custody attempt did not publish its native controls");
      }
      await waitForDiagnosticEventsDrained();
      expect(getDiagnosticSessionActivitySnapshot(fixture.attempt)).toMatchObject({
        activeWorkKind: "model_call",
      });
      const queuedStarted = vi.fn(async () => {});
      queued = withSessionTurn(
        {
          sessionKey: fixture.attempt.sessionKey,
          sessionId: fixture.attempt.sessionId,
          storePath: fixture.manager.getSessionTarget()!.storePath,
        },
        queuedStarted,
      );
      const startedAt = Date.now();
      vi.setSystemTime(operation.watchdog.snapshot().semanticDeadlineAtMs + 1);
      logSessionStateChange({
        sessionId: fixture.attempt.sessionId,
        sessionKey: fixture.attempt.sessionKey,
        state: "processing",
      });
      recovery = recoverStuckDiagnosticSession({
        sessionId: fixture.attempt.sessionId,
        sessionKey: fixture.attempt.sessionKey,
        ageMs: Date.now() - startedAt,
        queueDepth: 1,
        allowActiveAbort: true,
        operation,
      });
      void recovery.catch(() => {});
      const cancelled = await Promise.race([
        providerAborted.promise.then(() => ({ kind: "cancelled" as const })),
        recovery.then((outcome) => ({ kind: "returned" as const, outcome })),
      ]);
      if (cancelled.kind === "returned") {
        throw new Error(
          `Watchdog did not interrupt the provider: ${JSON.stringify(cancelled.outcome)}`,
        );
      }
      await nextTurn();
      expect.soft(operation.result).toBeNull();
      expect.soft(operation.abortSignal.aborted).toBe(false);
      expect.soft(lane.abortSignal.aborted).toBe(false);
      expect.soft(attemptControls.isCurrent()).toBe(true);
      expect(activeSettled()).toBe(false);
      expect(queuedStarted).not.toHaveBeenCalled();
      vi.setSystemTime(operation.watchdog.snapshot().semanticDeadlineAtMs + 1);
      repeatedRecovery = recoverStuckDiagnosticSession({
        sessionId: fixture.attempt.sessionId,
        sessionKey: fixture.attempt.sessionKey,
        ageMs: Date.now() - startedAt,
        queueDepth: 1,
        allowActiveAbort: true,
        operation,
      });
      void repeatedRecovery.catch(() => {});
      await nextTurn();
      expect.soft(operation.result).toBeNull();
      expect.soft(operation.abortSignal.aborted).toBe(false);
      expect.soft(lane.abortSignal.aborted).toBe(false);
      expect.soft(attemptControls.isCurrent()).toBe(true);
      expect(queuedStarted).not.toHaveBeenCalled();
      if (ending === "caller cancellation") {
        expect(operation.abortByUser()).toBe(true);
        expect(prepared.queueHandle.recoverStalledModelCall?.()).toBe(false);
        expect(operation.abortSignal.aborted).toBe(true);
        expect(lane.abortSignal.aborted).toBe(true);
      }
      if (ending === "reclamation") {
        await vi.advanceTimersByTimeAsync(EMBEDDED_RUN_LANE_TIMEOUT_GRACE_MS - 1);
        expect(lane.abortSignal.aborted).toBe(false);
        expect(queuedStarted).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(queuedStarted).toHaveBeenCalledOnce(), {
          interval: 1_000,
          timeout: 120_000,
        });
        await queued;
        expect(lane.abortSignal.aborted).toBe(true);
        expect(attemptControls.isCurrent()).toBe(false);
        expect(prepared.queueHandle.recoverStalledModelCall?.()).toBe(false);
        expect(activeSettled()).toBe(false);
        expect(ownerSettled()).toBe(false);
        expect(getCommandLaneSnapshot("test:watchdog-custody-global").activeCount).toBe(1);
        expect(providerSettled()).toBe(false);
        expect(operation.result).toBeNull();
        await expect(lateTranscriptWrite()).rejects.toBeInstanceOf(
          SessionTranscriptWriterClaimReboundError,
        );
      }
      releaseProvider.resolve();
      releaseRawProvider?.();
      await Promise.allSettled([prompt, tracker.buildAbortSettlePromise()]);
      await active.catch(() => {});
      expect(providerSettled()).toBe(true);
      expect(getCommandLaneSnapshot("test:watchdog-custody-global").activeCount).toBe(0);
      await recovery;
      await repeatedRecovery;
      await queued;
      prepared.subscription.unsubscribe();
      detachActiveEmbeddedRun(
        fixture.attempt.sessionId,
        prepared.queueHandle,
        fixture.attempt.sessionKey,
      );
      expect(prepared.queueHandle.recoverStalledModelCall?.()).toBe(false);
    } finally {
      releaseProvider.resolve();
      releaseRawProvider?.();
      await Promise.allSettled([active, prompt, recovery, repeatedRecovery, queued]);
      prepared?.subscription.unsubscribe();
      if (prepared) {
        detachActiveEmbeddedRun(
          fixture.attempt.sessionId,
          prepared.queueHandle,
          fixture.attempt.sessionKey,
        );
      }
      operation.complete();
      admission.close();
      stopDiagnosticRunActivityTracking();
      setDiagnosticsEnabledForProcess(false);
      vi.useRealTimers();
      embeddedRecoveryTesting.resetActiveEmbeddedRuns();
      replyRecoveryTesting.resetSessionControllerForTest();
      resetCommandQueueStateForTest();
      resetDiagnosticStateForTest();
      resetDiagnosticEventsForTest();
    }
  },
);
