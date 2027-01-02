import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { clearMemoryPluginState } from "../plugins/memory-state.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import {
  agentCommand,
  compactionTestRuntime,
  compactionTestState as state,
  findCompactionSessionEntry as findStoredSessionEntry,
  makeCompactionResult as makeResult,
  registerAgentCommandCompactionTestHooks,
  requireCompactionStorePath as requireStorePath,
  COMPACTION_ERROR,
} from "./agent-command.compaction.test-support.js";
import { agentCommandFromGatewayIngress, agentCommandFromIngress } from "./agent-command.js";
import { runAgentAttempt } from "./command/attempt-execution.js";
import * as embeddedAgent from "./embedded-agent.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import * as sessionMaintenance from "./session-maintenance/run.js";
import { SessionManager } from "./sessions/session-manager.js";

const {
  createAgentRunRestartAbortError,
  loadSessionEntry,
  patchSessionEntryCore,
  rotateAgentEventLifecycleGeneration,
} = compactionTestRuntime;

registerAgentCommandCompactionTestHooks();

it.each([
  { deliver: true, notices: 1 },
  { deliver: false, notices: 0 },
])("tells the chat about a silent model (deliver=$deliver)", async ({ deliver, notices }) => {
  const sessionId = "silent-model-notice";
  if (notices > 0) {
    state.deliverAgentCommandResultMock.mockImplementationOnce(() => new Promise(() => {}));
  }
  state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
    const data = { phase: "retrying", reason: "silent" };
    await params.onAgentEvent({ stream: "run_status", data });
    await params.onAgentEvent({ stream: "run_status", data: { ...data, tellPerson: true } });
    await vi.waitFor(() =>
      expect(state.deliverAgentCommandResultMock).toHaveBeenCalledTimes(notices),
    );
    return makeResult({ sessionId, text: "answer", runner: "embedded" });
  });

  await agentCommand({
    message: "continue",
    sessionId,
    sessionKey: `agent:main:explicit:${sessionId}`,
    channel: "discord",
    to: "discord:dm:123",
    accountId: "main",
    deliver,
  });

  const sent = state.deliverAgentCommandResultMock.mock.calls.flatMap(
    ([params]) => params.payloads as Array<{ text?: string }>,
  );
  expect(sent.filter(({ text }) => text?.includes("I'm still trying"))).toHaveLength(notices);
  expect(sent.at(-1)?.text).toBe("answer");
  if (notices > 0) {
    const [notice] = state.deliverAgentCommandResultMock.mock.calls[0]!;
    expect(notice.liveOnly).toBe(true);
    expect(notice.opts.abortSignal?.aborted).toBe(true);
  }
});

describe("agentCommand embedded maintenance", () => {
  const checkpointSessionId = "10000000-0000-4000-8000-000000000001";
  it.each([
    { label: "omitted run IDs", runIds: [undefined, undefined], distinct: 2 },
    {
      label: "a session-scoped run ID and their own turn IDs",
      runIds: [checkpointSessionId, checkpointSessionId],
      turnIds: ["node-turn-1", "node-turn-2"],
      distinct: 2,
    },
    { label: "a replayed run ID", runIds: ["request", "request"], distinct: 1 },
  ])("gives ingress turns with $label $distinct checkpoint flush ID(s)", async (scenario) => {
    const sessionId = checkpointSessionId;
    const sessionKey = "agent:main:main";
    await compactionTestRuntime.replaceSessionEntry(
      { sessionKey, storePath: requireStorePath() },
      { sessionId, updatedAt: Date.now(), chatType: "direct" },
    );
    const transcript = await SessionManager.openAsync(
      { agentId: "main", sessionId, sessionKey, storePath: requireStorePath() },
      path.dirname(requireStorePath()),
    );
    const registry = createEmptyPluginRegistry();
    registry.memoryCapabilities.push({
      pluginId: "knowledge",
      memorySlotSelected: true,
      capability: {
        providerFlushPlanResolver: () => ({
          softThresholdTokens: 4_000,
          forceFlushTranscriptBytes: 1_000_000_000,
          reserveTokensFloor: 20_000,
          prompt: "Pre-compaction memory flush.",
          systemPrompt: "Persist memory.",
          persistenceToolNames: ["knowledge_save_page"],
          lookupToolNames: [],
        }),
      },
    });
    setActivePluginRegistry(registry);
    const memory = await vi.importActual<
      typeof import("../auto-reply/reply/agent-runner-memory.js")
    >("../auto-reply/reply/agent-runner-memory.js");
    state.runMemoryFlushIfNeededMock.mockImplementation(memory.runMemoryFlushIfNeeded);
    const flushIds: Array<string | undefined> = [];
    using flush = vi.spyOn(embeddedAgent, "runEmbeddedAgent").mockImplementation(async (run) => {
      flushIds.push(run.memoryFlushTools?.flushId);
      run.memoryFlushTools?.recordPersistenceToolSuccess();
      return makeResult({ sessionId: run.sessionId, text: "NO_REPLY", runner: "embedded" });
    });
    const outcomes: Array<string | undefined> = [];
    state.runAgentAttemptMock.mockImplementation(async (params) => {
      const recovery = {
        sessionId: params.sessionId,
        provider: params.providerOverride,
        model: params.modelOverride,
        authProfileIdSource: "auto" as const,
        contextTokenBudget: 64_000,
      };
      await transcript.appendMessageAsync({
        role: "toolResult",
        toolCallId: "page",
        toolName: "read",
        content: [{ type: "text", text: "More work" }],
        isError: false,
        timestamp: 1,
      });
      outcomes.push(await params.beforeRecoveryCompaction?.(recovery));
      outcomes.push(await params.beforeRecoveryCompaction?.(recovery));
      return makeResult({ sessionId, text: "answer", runner: "embedded" });
    });
    try {
      for (const [index, runId] of scenario.runIds.entries()) {
        const opts = {
          message: "continue",
          sessionId,
          sessionKey,
          runId,
          allowModelOverride: false,
        };
        const checkpointTurnId = scenario.turnIds?.[index];
        await (checkpointTurnId
          ? agentCommandFromGatewayIngress(
              { ...opts, checkpointTurnId },
              { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
              undefined,
            )
          : agentCommandFromIngress(opts));
      }
    } finally {
      setActivePluginRegistry(createEmptyPluginRegistry());
      clearMemoryPluginState();
    }

    expect(outcomes).toEqual(["completed", "skipped", "completed", "skipped"]);
    expect(flush).toHaveBeenCalledTimes(2);
    expect(flushIds).toEqual([expect.any(String), expect.any(String)]);
    expect(new Set(flushIds).size).toBe(scenario.distinct);
  });

  it.each([
    { spawnedBy: "agent:main:parent", profile: "selected-human" },
    { spawnedBy: undefined, profile: undefined },
  ])(
    "hands the successful foreground prompt profile to maintenance (spawnedBy=$spawnedBy)",
    async ({ spawnedBy, profile }) => {
      const sessionId = "maintenance-profile";
      const sessionKey = `agent:main:explicit:${sessionId}`;
      await compactionTestRuntime.replaceSessionEntry(
        { sessionKey, storePath: requireStorePath() },
        {
          sessionId,
          updatedAt: Date.now(),
          createdActor: { type: "human", source: "profile", id: "selected-human" },
          spawnedBy,
        },
      );
      state.runAgentAttemptMock.mockImplementationOnce(runAgentAttempt);
      using foreground = vi
        .spyOn(embeddedAgent, "runEmbeddedAgent")
        .mockImplementationOnce(async (run) => {
          run.onSuccessfulAuthProfile?.("openai:successful");
          return makeResult({
            sessionId,
            text: "answer",
            runner: "embedded",
            agentHarnessId: "openclaw",
          });
        });
      using schedule = vi
        .spyOn(sessionMaintenance, "scheduleSessionMaintenance")
        .mockImplementation(() => {});

      await agentCommand({ message: "continue", sessionId, sessionKey });

      expect(foreground.mock.calls[0]?.[0]).toMatchObject({
        bootstrapUserProfileId: undefined,
        sessionUserProfileId: profile,
      });
      expect(schedule.mock.calls[0]?.[0].followupRun.run).toMatchObject({
        authProfileId: "openai:successful",
        sessionUserProfileId: profile,
      });
    },
  );

  it.each([
    {
      retry: "model context",
      replaceWriter: false,
      initialTokens: 42,
      currentContextSnapshot: { tokens: 95_000 },
    },
    {
      retry: "model context",
      replaceWriter: true,
      initialTokens: 42,
      currentContextSnapshot: { tokens: 95_000 },
    },
    {
      retry: "custody only after unknown compaction",
      replaceWriter: false,
      initialTokens: undefined,
      currentContextSnapshot: undefined,
    },
  ])(
    "keeps count-zero retry $retry on its retained writer (replacement=$replaceWriter)",
    async ({ replaceWriter, initialTokens, currentContextSnapshot }) => {
      const sessionId = "retry-context-owner";
      const sessionKey = `agent:main:explicit:${sessionId}`;
      const storePath = requireStorePath();
      let retainedWriter: string | undefined;
      state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
        const target = params.sessionTarget;
        const entry = target ? loadSessionEntry(target) : undefined;
        if (!target || !entry) {
          throw new Error("expected the first candidate owner");
        }
        retainedWriter = entry.activeWriterRunId;
        params.onCompactionAccounting?.({
          kind: "durable",
          count: 1,
          currentContextSnapshot: { tokens: initialTokens },
          target: {
            ...target,
            lifecycleRevision: entry.lifecycleRevision,
            activeWriterRunId: entry.activeWriterRunId,
          },
        });
        throw new LiveSessionModelSwitchError({
          provider: params.providerOverride,
          model: params.modelOverride,
          authProfileId: "switched-profile",
          authProfileIdSource: "user",
        });
      });
      state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
        const target = params.sessionTarget;
        if (!target) {
          throw new Error("expected the retry target");
        }
        if (replaceWriter) {
          await patchSessionEntryCore(target, () => ({
            activeWriterRunId: "replacement-writer",
            compactionCount: 7,
            totalTokens: 777,
            totalTokensFresh: true,
            totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
          }));
        }
        const entry = loadSessionEntry(target);
        if (!entry) {
          throw new Error("expected the retry owner");
        }
        params.onCompactionAccounting?.({
          kind: "durable",
          count: 0,
          ...(currentContextSnapshot ? { currentContextSnapshot } : {}),
          target: {
            ...target,
            lifecycleRevision: entry.lifecycleRevision,
            activeWriterRunId: entry.activeWriterRunId,
          },
        });
        const result = makeResult({ sessionId, text: "retry answer", runner: "embedded" });
        if (!currentContextSnapshot) {
          const usage = { input: 95_000, output: 10 };
          result.meta.agentMeta = {
            ...result.meta.agentMeta!,
            promptTokens: 95_000,
            usage,
            lastCallUsage: usage,
          };
        }
        return result;
      });

      await agentCommand({ message: "continue", sessionId, sessionKey });

      expect(state.runAgentAttemptMock).toHaveBeenCalledTimes(2);
      const stored = findStoredSessionEntry(sessionKey);
      expect(stored).toMatchObject({
        sessionId,
        compactionCount: replaceWriter ? 7 : 1,
        totalTokensFresh: replaceWriter || currentContextSnapshot !== undefined,
      });
      expect(stored?.totalTokens).toBe(replaceWriter ? 777 : currentContextSnapshot?.tokens);
      if (!currentContextSnapshot) {
        expect(stored).toMatchObject({ inputTokens: 95_000, outputTokens: 10 });
      }
      expect(loadSessionEntry({ sessionKey, storePath })?.activeWriterRunId).toBe(
        replaceWriter ? "replacement-writer" : retainedWriter,
      );
    },
  );

  it.each(
    (
      [
        ["restart-during-compaction", "reply awaiting transport before restart"],
        ["restart-after-successful-compaction", "reply awaiting transport after compaction"],
        ["stale-during-compaction", "reply retained by its original gateway lifecycle"],
      ] as const
    ).map(([phase, text]) => ({ phase, text })),
  )("does not deliver or clear the pending CLI final for $phase", async ({ phase, text }) => {
    const runner = "cli";
    const sessionId = `${runner}-${phase}`;
    const restart = phase !== "stale-during-compaction";
    const sessionKey = `agent:main:explicit:${sessionId}`;
    const abortController = new AbortController();
    let pendingFinalDelivery: SessionEntry["pendingFinalDelivery"];
    state.runAgentAttemptMock.mockImplementationOnce(async () => {
      return makeResult({ sessionId, text, runner, agentHarnessId: "openclaw" });
    });
    const compact = async (params: { sessionEntry?: SessionEntry }) => {
      pendingFinalDelivery = params.sessionEntry?.pendingFinalDelivery;
      expect(pendingFinalDelivery).toEqual({
        kind: "transport-only",
        sourceRunId: expect.any(String),
        intentId: expect.any(String),
        deliveries: [{ id: expect.any(String), state: "prepared" }],
        createdAt: expect.any(Number),
        context: { channel: "discord", to: "discord:dm:123", accountId: "main" },
      });
      expect(pendingFinalDelivery?.intentId).not.toBe("");
      expect(pendingFinalDelivery?.deliveries?.[0]?.id).not.toBe("");
      if (restart) {
        abortController.abort(createAgentRunRestartAbortError());
      } else {
        rotateAgentEventLifecycleGeneration();
      }
      if (phase === "restart-after-successful-compaction") {
        return params.sessionEntry;
      }
      throw new Error(COMPACTION_ERROR);
    };
    state.runCliTurnCompactionLifecycleMock.mockImplementationOnce(compact);

    await expect(
      agentCommand({
        message: "room message",
        sessionId,
        sessionKey,
        cwd: state.workspaceDir,
        channel: "discord",
        to: "discord:dm:123",
        accountId: "main",
        deliver: true,
        abortSignal: abortController.signal,
      }),
    ).rejects.toThrow("agent run aborted for restart");

    expect(state.runCliTurnCompactionLifecycleMock).toHaveBeenCalledOnce();
    expect(state.deliverAgentCommandResultMock).not.toHaveBeenCalled();
    expect(findStoredSessionEntry(sessionKey)?.pendingFinalDelivery).toEqual(pendingFinalDelivery);
  });
});
