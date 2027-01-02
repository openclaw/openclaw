import { rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { makeMissingToolResult } from "../../packages/agent-core/src/harness/session/tool-result-pairing.js";
import { keepSqliteWorkersWarm } from "../../test/setup-removed-databases.js";
import * as runtimeConfig from "../config/config.js";
import * as conversationRegistry from "../config/sessions/conversation-registry.js";
import {
  rewindSessionToMessage,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import * as sessionEntries from "../config/sessions/session-accessor.sqlite-entry.js";
import * as sessionEntryRead from "../config/sessions/session-entry-read-runtime.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { captureSessionModelContextView } from "../config/sessions/session-model-context-view.js";
import * as promptCacheRecovery from "../config/sessions/session-prompt-cache-recovery.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import * as sessionTargets from "../config/sessions/targets-runtime.js";
import { captureSessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import * as hostMemory from "../infra/host-memory.js";
import * as memoryState from "../plugins/memory-state.js";
import * as providerRuntime from "../plugins/provider-runtime.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { attachSessionTranscriptRunId } from "../sessions/transcript-events.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readObservedPromptCacheTtlMs } from "./embedded-agent-runner/cache-ttl.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { makeResponsesModel } from "./openai-transport-stream.test-harness.js";
import { readsForeignIdleSummary } from "./prompt-cache-idle-compaction.js";
import {
  appliedIdleSummary,
  persistIdleSummary,
  restoreHeldIdleSummary,
  settleIdleSummaryNotes,
} from "./prompt-cache-idle-summary-store.js";
import {
  notePromptCacheKeepWarmChange,
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "./prompt-cache-keep-warm-candidates.js";
import {
  readStoredPromptCacheKeepWarm,
  resolvePromptCacheKeepWarmMaxPings,
  runPromptCacheKeepWarm,
  startEarlySummary,
} from "./prompt-cache-keep-warm.js";
import * as sessionForkRun from "./session-fork-run.js";
import * as sessionMaintenance from "./session-maintenance/run.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "./sessions/compaction/checkpoint.js";
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";

/** Runs a pass and waits for the summary that it started. */
const runPass = async (signal: AbortSignal) => {
  const next = await runPromptCacheKeepWarm(signal);
  const summaries = [...promptCacheKeepWarmState.summaries.values()].flatMap(
    ({ idle }) => idle ?? [],
  );
  if (summaries.length > 0) {
    await Promise.all(summaries);
    await new Promise(setImmediate);
  }
  return next;
};

const keepWarmInfo = vi.hoisted(() => vi.fn());
keepSqliteWorkersWarm();
vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../logging/subsystem.js")>();
  return {
    ...actual,
    createSubsystemLogger: (subsystem: string) => {
      const logger = actual.createSubsystemLogger(subsystem);
      return subsystem === "agents/prompt-cache-keep-warm"
        ? {
            ...logger,
            info: (...args: Parameters<typeof logger.info>) => {
              keepWarmInfo(...args);
              logger.info(...args);
            },
          }
        : logger;
    },
  };
});
import { AuthStorage, ModelRegistry } from "./sessions/index.js";
import {
  sessionScope,
  withSessionState,
} from "./sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import type { SessionEntry as TranscriptEntry } from "./sessions/session-manager.js";
import { createSubagentRunRecord } from "./subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "./subagents/registry/subagent-registry-memory.js";
import { restoreSubagentRunsFromDisk } from "./subagents/registry/subagent-registry-persistence.js";
import { saveSubagentRegistryToSqlite } from "./subagents/registry/subagent-registry-state.fixture.test-support.js";

function resolvedTestModel(contextWindow: number) {
  const authStorage = AuthStorage.inMemory();
  return {
    authStorage,
    modelRegistry: ModelRegistry.inMemory(authStorage),
    logicalRef: { provider: "openai", model: "gpt-5.6" },
    model: makeResponsesModel({
      id: "gpt-5.6",
      contextWindow,
      compat: { supportsPromptCacheKey: true, supportsLongCacheRetention: true },
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2 },
    }),
  };
}

const modelRuntime = vi.hoisted(() => ({ loaded: false }));

// mock-isolation: Observe cold module evaluation while preserving the resolver's exports.
vi.mock(import("./embedded-agent-runner/model.js"), async (load) => {
  modelRuntime.loaded = true;
  return load();
});

const execYieldWake = vi.hoisted(() => ({ armed: false }));

// mock-isolation: Stand in for a wake-armed background command without starting a process.
vi.mock(import("./bash-process-registry.js"), async (load) => {
  const actual = await load();
  return {
    ...actual,
    hasExecYieldWake: (chat) => execYieldWake.armed || actual.hasExecYieldWake(chat),
  };
});

const route = { provider: "anthropic", model: "claude-opus-5-5" };
let nextId = 0;

const reply = (
  usage: { cacheRead?: number; cacheWrite5m?: number; cacheWrite1h?: number },
  replyRoute = route,
) =>
  ({
    type: "message",
    id: `entry-${nextId++}`,
    message: { role: "assistant", ...replyRoute, usage },
  }) as unknown as TranscriptEntry;
const boundary = (type: "compaction" | "model_change") =>
  ({ type, id: `entry-${nextId++}` }) as unknown as TranscriptEntry;

describe("readObservedPromptCacheTtlMs", () => {
  it("uses the tier the session's responses wrote, newest first", () => {
    expect(
      readObservedPromptCacheTtlMs(
        [reply({ cacheWrite5m: 10 }), reply({ cacheWrite1h: 10 })],
        route,
      ),
    ).toBe(60 * 60_000);
    expect(
      readObservedPromptCacheTtlMs([reply({ cacheWrite1h: 10 }), reply({ cacheRead: 90 })], route),
    ).toBe(60 * 60_000);
    expect(readObservedPromptCacheTtlMs([reply({ cacheWrite1h: 5, cacheWrite5m: 5 })], route)).toBe(
      5 * 60_000,
    );
  });

  it("knows nothing across another prefix or route", () => {
    expect(readObservedPromptCacheTtlMs([reply({ cacheRead: 90 })], route)).toBeUndefined();
    expect(
      readObservedPromptCacheTtlMs(
        [reply({ cacheWrite1h: 10 }), boundary("compaction"), reply({ cacheRead: 9 })],
        route,
      ),
    ).toBeUndefined();
    expect(
      readObservedPromptCacheTtlMs(
        [
          reply({ cacheWrite1h: 10 }),
          reply({ cacheRead: 9 }, { provider: "openai", model: "gpt-6.1-sol" }),
        ],
        route,
      ),
    ).toBeUndefined();
  });
});

describe("resolvePromptCacheKeepWarmMaxPings", () => {
  const opus = { input: 4, cacheRead: 0.2, cacheWrite: 5 };
  it("keeps all pings below half of one cache rewrite", () => {
    expect(resolvePromptCacheKeepWarmMaxPings(opus, 5 * 60_000)).toBe(12);
    expect(resolvePromptCacheKeepWarmMaxPings(opus, 60 * 60_000)).toBe(19);
    expect(
      resolvePromptCacheKeepWarmMaxPings(
        { input: 2, cacheRead: 0.2, cacheWrite: 2.5 },
        30 * 60_000,
      ),
    ).toBe(5);
  });

  it("prices an unknown write as input", () => {
    expect(
      resolvePromptCacheKeepWarmMaxPings({ input: 2, cacheRead: 0.2, cacheWrite: 0 }, 5 * 60_000),
    ).toBe(4);
  });

  it("bounds unpriced and nearly free reads", () => {
    expect(
      resolvePromptCacheKeepWarmMaxPings({ input: 0, cacheRead: 0, cacheWrite: 0 }, 5 * 60_000),
    ).toBe(3);
    expect(
      resolvePromptCacheKeepWarmMaxPings({ input: 4, cacheRead: 0.001, cacheWrite: 5 }, 5 * 60_000),
    ).toBe(24);
  });
});

describe("readStoredPromptCacheKeepWarm", () => {
  const record = {
    anchorEntryId: "reply-1",
    ...route,
    lastPingAt: 10_000,
    pings: 4,
  };
  const entry = (lastInteractionAt: number) => ({ lastInteractionAt, promptCacheKeepWarm: record });

  it("resumes a series after a restart from the row", () => {
    expect(readStoredPromptCacheKeepWarm(entry(5_000), "reply-1", route)).toEqual({
      pings: 4,
      pingedAt: 10_000,
    });
  });

  it("keeps the budget across an automation turn and renews it on a human turn", () => {
    expect(readStoredPromptCacheKeepWarm(entry(5_000), "reply-2", route)).toEqual({
      pings: 4,
      pingedAt: 0,
    });
    expect(readStoredPromptCacheKeepWarm(entry(12_000), "reply-2", route).pings).toBe(0);
  });

  it("does not count another route's prewarm as a cache touch", () => {
    expect(
      readStoredPromptCacheKeepWarm(entry(5_000), "reply-1", { ...route, model: "other" }).pingedAt,
    ).toBe(0);
  });
});

it("recovers an empty prompt cache without loading the model resolver", async () => {
  const { recoverAtMs } = promptCacheKeepWarmState;
  promptCacheKeepWarmState.recoverAtMs = 0;
  resetGatewayWorkAdmission();
  const targets = vi
    .spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync")
    .mockResolvedValue([]);
  vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({});
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  try {
    await expect(runPass(new AbortController().signal)).resolves.toBe(Infinity);
    expect(targets).toHaveBeenCalledOnce();
    expect(modelRuntime.loaded).toBe(false);
  } finally {
    promptCacheKeepWarmState.recoverAtMs = recoverAtMs;
    vi.restoreAllMocks();
    resetGatewayWorkAdmission();
  }
});

it("defers keep-warm session recovery until host memory returns", async () => {
  const { recoverAtMs } = promptCacheKeepWarmState;
  promptCacheKeepWarmState.recoverAtMs = 0;
  resetGatewayWorkAdmission();
  vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({});
  const targets = vi
    .spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync")
    .mockResolvedValue([]);
  const pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    const signal = new AbortController().signal;
    await expect(runPass(signal)).resolves.toBe(70_000);
    expect(targets).not.toHaveBeenCalled();
    expect(promptCacheKeepWarmState.recoverAtMs).toBe(0);

    pressure.mockReturnValue(false);
    await expect(runPass(signal)).resolves.toBe(Infinity);
    expect(targets).toHaveBeenCalledOnce();
  } finally {
    promptCacheKeepWarmState.recoverAtMs = recoverAtMs;
    vi.restoreAllMocks();
    resetGatewayWorkAdmission();
  }
});

it("forgets the unused summary of a removed chat", async () => {
  await withSessionState("keep-warm-removed", async ({ scope, state }) => {
    const { held } = promptCacheKeepWarmState;
    const { agentId, sessionKey, storePath } = scope;
    const key = `${agentId}\u0000${sessionKey}`;
    const target = captureSessionTranscriptTargetBinding(scope);
    const remove = (removedFrom: string) =>
      notePromptCacheKeepWarmChange(
        { agentId, sessionKey, storePath: removedFrom, facts: { kind: "removed" } },
        1,
      );
    const idle: PromptCacheIdleCompaction = {
      source: {
        ...target,
        generation: "1",
        entryId: "reply",
        rawSeq: 1,
        effectiveParentId: null,
        activeMessagePosition: 0,
      },
      route,
      expiresAt: 1,
      endedAt: 1,
      result: { summary: "Unused", firstKeptEntryId: "reply", tokensBefore: 1 },
    };
    held.clear();
    try {
      {
        using preparation = held.prepare(key, target);
        preparation.hold(idle);
      }
      remove(path.join(path.dirname(storePath), "other.sqlite"));
      expect(held.get(key, target)).toBe(idle);

      const manager = await SessionManager.openAsync(scope);
      held.beginAppend(idle, {
        itemId: "checkpoint",
        before: captureSessionModelContextView(manager),
      });
      remove(storePath);
      held.settleAppend(idle);
      expect(held.get(key, target)).toBe(idle);

      const alias = state.statePath("store-alias");
      await symlink(path.dirname(storePath), alias, "junction");
      const aliasPath = path.join(alias, path.basename(storePath));
      await SessionManager.openAsync({ ...scope, storePath: aliasPath });
      remove(aliasPath);
      expect(held.get(key, target)).toBeUndefined();
    } finally {
      held.clear();
    }
  });
});

describe("keep-warm eligibility", () => {
  const report = {
    tail: "handoff",
    inputProvenance: { kind: "inter_session", sourceTool: "subagent_announce" },
  } as const;
  const person = { runId: "run-person" } as const;
  const scheduledJob = {
    runId: "run-scheduled",
    provenance: { kind: "internal_system", sourceTool: "cron_execution" },
  } as const;
  type HandoffRow = Omit<
    Parameters<typeof seedKeepWarmCandidate>[0],
    "storePath" | "sessionKey" | "sessionId" | "promptTokens" | "replyTimestamp" | "pings"
  > & {
    name: string;
    promptTokens?: number;
    restart?: true;
    slot?: "ping" | "none";
  };
  async function seedKeepWarmCandidate(params: {
    storePath: string;
    sessionKey: string;
    sessionId: string;
    promptTokens: number;
    agentHarnessId?: string;
    agentRuntimeOverride?: string;
    fastMode?: "auto" | "ultrafast";
    replyTimestamp: number;
    tail?:
      | "handoff"
      | "declined"
      | "running"
      | "already pending"
      | "sent"
      | "progress"
      | "interrupted";
    pendingChild?: "running" | "paused";
    runDone?: true;
    automation?: true;
    inputProvenance?: { kind: "internal_system" | "inter_session"; sourceTool?: string };
    steeredPeer?: true;
    originProvenance?: { kind: "internal_system" | "inter_session"; sourceTool?: string };
    delegations?: ReadonlyArray<{
      runId: string;
      provenance?: { kind: "internal_system" | "inter_session"; sourceTool?: string };
      codeMode?: true;
    }>;
    delegatedAgoMs?: number;
    children?: ReadonlyArray<{ delegation: number | null; reported?: true; retired?: true }>;
    peerMail?: "withdrawn" | "after marker" | "person";
    delegationInput?: "none" | "run tagged";
    batchYielded?: true;
    pings?: number;
    earlierCacheWrite5m?: number;
    cacheRoute?: {
      provider: string;
      model: string;
      api: "openai-responses" | "anthropic-messages";
    };
    direct?: true;
    firstAnswer?: { provider: string; bytes: number };
    middleProvider?: string;
    signedReasoning?: number;
    copiedFork?: true;
    idleView?: true;
    awaiting?: "none" | "command" | "retired";
  }) {
    const target = params.cacheRoute ?? {
      provider: "openai",
      model: "gpt-5.6",
      api: "openai-responses" as const,
    };
    execYieldWake.armed = params.awaiting === "command";
    const scope = {
      agentId: "main",
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    };
    const inputAt = params.replyTimestamp - 2_000;
    const delegations = params.delegations ?? [];
    const delegatedAt = (index: number) =>
      inputAt - (params.delegatedAgoMs ?? 90_000) - (delegations.length - 1 - index) * 1_000;
    const personDelegation = delegations.findLastIndex((turn) => !turn.provenance);
    const lastInteractionAt = delegations.length
      ? personDelegation < 0
        ? params.replyTimestamp - 3_600_000
        : delegatedAt(personDelegation) + 1_000
      : params.automation
        ? params.replyTimestamp - 3_600_000
        : inputAt + 1_000;
    const earlierAt = (delegations.length ? delegatedAt(0) : params.replyTimestamp) - 10_000;
    await upsertSessionEntryCore(scope, {
      sessionId: params.sessionId,
      updatedAt: params.replyTimestamp,
      lastInteractionAt,
      ...(params.runDone ? { status: "done" as const, endedAt: params.replyTimestamp + 10 } : {}),
      modelProvider: target.provider,
      model: target.model,
      ...(params.agentHarnessId ? { agentHarnessId: params.agentHarnessId } : {}),
      ...(params.agentRuntimeOverride ? { agentRuntimeOverride: params.agentRuntimeOverride } : {}),
      ...(params.fastMode ? { fastMode: params.fastMode } : {}),
      ...(params.direct ? { chatType: "direct" as const } : {}),
      ...(params.copiedFork
        ? {
            forkSource: { sessionId: "copied-parent", sessionKey: "agent:main:parent" },
            createdVia: "operator" as const,
          }
        : {}),
      ...(params.pings
        ? {
            promptCacheKeepWarm: {
              anchorEntryId: "earlier-reply",
              provider: target.provider,
              model: target.model,
              lastPingAt: params.replyTimestamp - 500,
              pings: params.pings,
            },
          }
        : {}),
    });
    const manager = await SessionManager.openAsync(scope);
    for (let turn = 0; turn < 3; turn++) {
      const provider =
        (turn === 0 ? params.firstAnswer?.provider : undefined) ??
        (turn === 1 ? params.middleProvider : undefined) ??
        target.provider;
      await manager.appendMessageAsync({
        role: "user",
        content: `earlier question ${turn}`,
        timestamp: earlierAt + turn * 2,
        ...(turn === 2 && params.originProvenance ? { provenance: params.originProvenance } : {}),
      });
      await manager.appendMessageAsync({
        role: "assistant",
        content: [
          ...(turn === 1 && params.signedReasoning
            ? [
                {
                  type: "thinking" as const,
                  thinking: "r".repeat(params.signedReasoning),
                  thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_earlier" }),
                },
              ]
            : []),
          {
            type: "text" as const,
            text:
              turn === 0 && params.firstAnswer
                ? "x".repeat(params.firstAnswer.bytes)
                : turn === 1 && params.idleView
                  ? "x".repeat(200_000)
                  : `earlier answer ${turn}. `.repeat(200),
          },
        ],
        api: target.api,
        provider,
        model: target.model,
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: params.earlierCacheWrite5m ?? 0,
          ...(params.earlierCacheWrite5m ? { cacheWrite5m: params.earlierCacheWrite5m } : {}),
          totalTokens: 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: earlierAt + turn * 2 + 1,
        // The current model's first request after another model's answer was served a switch view.
        ...(turn === 1 && params.firstAnswer
          ? { __openclaw: { contextHandoff: { previousModel: "anthropic/gpt-5.6", omitted: 1 } } }
          : {}),
      });
    }
    for (const [index, delegation] of delegations.entries()) {
      const at = delegatedAt(index);
      if (params.delegationInput !== "none") {
        await manager.appendMessageAsync({
          role: "user",
          content: `delegate ${index}`,
          timestamp: at,
          ...(delegation.provenance ? { provenance: delegation.provenance } : {}),
          ...(params.delegationInput === "run tagged"
            ? { __openclaw: { runId: delegation.runId } }
            : {}),
        });
      }
      const toolName = delegation.codeMode ? "exec" : "sessions_spawn";
      for (const message of [
        {
          role: "assistant" as const,
          content: [
            { type: "toolCall" as const, id: `call-${index}`, name: toolName, arguments: {} },
          ],
          api: target.api,
          provider: target.provider,
          model: target.model,
          usage: {
            input: 10,
            output: 2,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 12,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "toolUse" as const,
          timestamp: at + 1,
        },
        {
          role: "toolResult" as const,
          toolCallId: `call-${index}`,
          toolName,
          content: [{ type: "text" as const, text: JSON.stringify({ status: "accepted" }) }],
          isError: false,
          timestamp: at + 2,
        },
      ]) {
        await manager.appendMessageAsync(attachSessionTranscriptRunId(message, delegation.runId));
      }
    }
    const ownChild =
      params.tail && !params.delegations && !params.children
        ? params.awaiting === undefined || params.awaiting === "retired"
        : false;
    if (ownChild) {
      const record = createSubagentRunRecord({
        runId: `child-${params.sessionId}-own`,
        childSessionKey: `agent:main:subagent:child-${params.sessionId}-own`,
        requesterSessionKey: params.sessionKey,
        requesterAgentId: "main",
        expectsCompletionMessage: true,
        requesterTurnRunId: "run-tail",
      });
      subagentRuns.set(record.runId, record);
      if (params.awaiting === "retired") {
        subagentRuns.retireCompletionAuthority(record);
      }
    }
    for (const [index, child] of (params.children ?? []).entries()) {
      const runId = `child-${params.sessionId}-${index}`;
      const record = createSubagentRunRecord({
        runId,
        childSessionKey: `agent:main:subagent:${runId}`,
        requesterSessionKey: params.sessionKey,
        requesterAgentId: "main",
        expectsCompletionMessage: true,
        ...(child.delegation === null
          ? {}
          : params.batchYielded
            ? {
                requesterSettleWake: {
                  status: "pending" as const,
                  attemptCount: 0,
                  batchRunIds: (params.children ?? []).flatMap((other, otherIndex) =>
                    other.delegation === child.delegation
                      ? [`child-${params.sessionId}-${otherIndex}`]
                      : [],
                  ),
                  requesterYieldBatch: true as const,
                  requesterRunId: delegations[child.delegation]!.runId,
                },
              }
            : { requesterTurnRunId: delegations[child.delegation]!.runId }),
        ...(child.reported
          ? {
              execution: { status: "terminal", endedAt: inputAt - 1_000 },
              delivery: { status: "delivered" },
            }
          : {}),
      });
      subagentRuns.set(runId, record);
      if (child.retired) {
        subagentRuns.retireCompletionAuthority(record);
      }
    }
    await manager.appendMessageAsync({
      role: "user",
      content: "hello",
      timestamp: inputAt,
      ...(params.inputProvenance ? { provenance: params.inputProvenance } : {}),
    });
    if (params.steeredPeer) {
      const steered = {
        role: "user" as const,
        content: "peer note",
        timestamp: inputAt + 500,
        provenance: { kind: "inter_session", sourceTool: "sessions_send" },
        __openclaw: { steerTargetRunId: "run-human" },
      };
      await manager.appendMessageAsync(steered);
    }
    const usage = {
      input: 10,
      output: 2,
      cacheRead: params.promptTokens - 10,
      cacheWrite: 0,
      totalTokens: params.promptTokens + 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const payloadFor = (status: string) =>
      status === "already_pending"
        ? {
            status,
            pendingChildren: [
              {
                runId: "pending-child",
                childSessionKey: "agent:main:subagent:pending",
                state: params.pendingChild ?? "running",
                wakeArmed: true,
              },
            ],
          }
        : { status };
    const yieldTurn = async (
      timestamp: number,
      answered: readonly string[],
      yieldStatus: "yielded" | "nothing_pending" | "already_pending",
    ) => {
      await manager.appendMessageAsync({
        role: "assistant",
        content: [
          { type: "toolCall", id: "call-spawn", name: "sessions_spawn", arguments: {} },
          { type: "toolCall", id: "call-yield", name: "sessions_yield", arguments: {} },
        ],
        api: target.api,
        provider: target.provider,
        model: target.model,
        usage,
        stopReason: "toolUse",
        timestamp,
      });
      for (const [id, toolName, status] of [
        ["call-spawn", "sessions_spawn", "accepted"],
        ["call-yield", "sessions_yield", yieldStatus],
      ] as const) {
        if (answered.includes(id)) {
          await manager.appendMessageAsync({
            role: "toolResult",
            toolCallId: id,
            toolName,
            content: [{ type: "text", text: JSON.stringify(payloadFor(status)) }],
            details: payloadFor(status),
            isError: false,
            timestamp: timestamp + 1,
          });
        }
      }
      const mail = {
        role: "user" as const,
        content: "peer note",
        timestamp: timestamp + 2,
        ...(params.peerMail === "person"
          ? {}
          : { provenance: { kind: "inter_session", sourceTool: "sessions_send" } }),
      };
      if (params.peerMail === "withdrawn" || params.peerMail === "person") {
        await manager.appendMessageAsync(mail);
      }
      if (yieldStatus === "yielded" && answered.includes("call-yield")) {
        await manager.appendCustomMessageEntryAsync(
          "openclaw.sessions_yield",
          "Turn yielded.",
          false,
          { source: "sessions_yield", message: "Turn yielded." },
        );
      }
      if (params.peerMail === "after marker") {
        await manager.appendMessageAsync(mail);
      }
    };
    if (params.tail === "sent" || params.tail === "progress" || params.tail === "interrupted") {
      await manager.appendMessageAsync({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-send",
            name: "message",
            arguments: { action: "send", message: "Done.", final: params.tail !== "progress" },
          },
          ...(params.tail === "interrupted"
            ? [{ type: "toolCall" as const, id: "call-check", name: "exec", arguments: {} }]
            : []),
        ],
        api: target.api,
        provider: target.provider,
        model: target.model,
        usage,
        stopReason: "toolUse",
        timestamp: params.replyTimestamp,
      });
      // The delivered text is mirrored between the call and its result.
      await manager.appendMessageAsync({
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        api: "openclaw-transcript",
        provider: "openclaw",
        model: "delivery-mirror",
        usage: { ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        stopReason: "stop",
        timestamp: params.replyTimestamp + 1,
      });
      await manager.appendMessageAsync({
        role: "toolResult",
        toolCallId: "call-send",
        toolName: "message",
        content: [{ type: "text", text: "sent" }],
        details: {
          status: "ok",
          messageDelivery: {
            status: "settled",
            partialDelivery: false,
            createdThreadIds: [],
            sourceReplyDelivered: true,
          },
        },
        isError: false,
        timestamp: params.replyTimestamp + 2,
      });
      if (params.tail === "interrupted") {
        await manager.appendMessageAsync(
          makeMissingToolResult({
            toolCallId: "call-check",
            toolName: "exec",
            timestamp: params.replyTimestamp + 3,
          }),
        );
      }
    } else if (params.tail) {
      await yieldTurn(
        params.replyTimestamp,
        params.tail === "running" ? ["call-spawn"] : ["call-spawn", "call-yield"],
        params.tail === "declined"
          ? "nothing_pending"
          : params.tail === "already pending"
            ? "already_pending"
            : "yielded",
      );
    } else {
      await manager.appendMessageAsync({
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        api: target.api,
        provider: target.provider,
        model: target.model,
        usage,
        stopReason: "stop",
        timestamp: params.replyTimestamp,
        // The last turn was a cold return served an idle view: it kept the goal and the latest
        // exchange, and left out the large turn between them.
        ...(params.idleView ? { __openclaw: { contextHandoff: { omitted: 2, idle: true } } } : {}),
      });
    }
    promptCacheKeepWarmState.candidates.set(`main\u0000${params.sessionKey}`, {
      agentId: "main",
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      dueAtMs: params.replyTimestamp + 28 * 60_000,
    });
    return manager.getBranch().findLast((item) => item.type === "message")!.id;
  }

  const replyTs = 1_700_000_000_000;
  const dueNow = replyTs + 28 * 60_000 + 1_000;
  type SeedOptions = Partial<
    Omit<Parameters<typeof seedKeepWarmCandidate>[0], "storePath" | "sessionKey">
  >;

  let sharedState: Awaited<ReturnType<typeof createOpenClawTestState>> | undefined;
  let sharedCase = 0;
  const disposeSharedState = async () => {
    const state = sharedState;
    sharedState = undefined;
    await state?.cleanup();
  };
  afterAll(disposeSharedState);

  async function withState<T>(
    label: string,
    { fresh }: { fresh?: boolean },
    run: Parameters<typeof withSessionState<T>>[1],
  ) {
    if (fresh) {
      return withSessionState(label, run);
    }
    const state = (sharedState ??= await createOpenClawTestState({ label: "keep-warm-shared" }));
    const id = `${label}-${++sharedCase}`;
    const storePath = path.join(state.agentDir("main"), "openclaw-agent.sqlite");
    try {
      return await run({ state, scope: sessionScope(storePath, id) });
    } catch (error) {
      await disposeSharedState();
      throw error;
    }
  }

  function withWarmSession(
    label: string,
    run: (fixture: {
      storePath: string;
      workspaceDir: string;
      seed: (name: string, options?: SeedOptions) => Promise<string>;
    }) => Promise<void>,
    opts: { fresh?: boolean } = {},
  ) {
    return withState(label, opts, async ({ scope: { storePath }, state: { workspaceDir } }) => {
      const { recoverAtMs } = promptCacheKeepWarmState;
      promptCacheKeepWarmState.recoverAtMs = Infinity;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      try {
        await run({
          storePath,
          workspaceDir,
          seed: (name, options) =>
            seedKeepWarmCandidate({
              storePath,
              sessionKey: `agent:main:dashboard:${name}`,
              sessionId: `${name}-sid`,
              promptTokens: 100_000,
              replyTimestamp: replyTs,
              ...options,
            }),
        });
      } finally {
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.providerBackoffUntil.clear();
        promptCacheKeepWarmState.recoverAtMs = recoverAtMs;
        vi.restoreAllMocks();
      }
    });
  }

  async function mockWorker(
    workspaceDir: string,
    options: {
      at?: number;
      resolved?: ReturnType<typeof resolvedTestModel>;
      keepRecentTokens?: number;
    } = {},
  ) {
    const { at = dueNow, keepRecentTokens } = options;
    vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
      agents: {
        defaults: {
          model: { primary: "openai/gpt-5.6" },
          ...(keepRecentTokens === undefined ? {} : { compaction: { keepRecentTokens } }),
        },
      },
    });
    vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
    const now = vi.spyOn(Date, "now").mockReturnValue(at);
    const modelResolver = await import("./embedded-agent-runner/model.js");
    vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(
      options.resolved ?? resolvedTestModel(400_000),
    );
    vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({ workspaceDir, tools: [] });
    return now;
  }

  function mockForkPin() {
    vi.spyOn(sessionForkRun, "readSessionForkPin").mockResolvedValue({
      prefix: "stable system",
      tools: [],
    });
  }

  function forkSuccess({
    cacheRead = 99_990,
    output = 0,
    durationMs = 1,
    text,
  }: { cacheRead?: number; output?: number; durationMs?: number; text?: string } = {}) {
    return {
      ok: true as const,
      result: {
        meta: {
          durationMs,
          ...(text === undefined
            ? {}
            : { stopReason: "stop" as const, finalAssistantMessageRawText: text }),
          agentMeta: {
            sessionId: "fork",
            provider: "openai",
            model: "gpt-5.6",
            usage: { input: 10, cacheRead, cacheWrite: 0, output },
          },
        },
      },
    };
  }

  function mockPing(output = 0) {
    return vi
      .spyOn(sessionForkRun, "runSessionFork")
      .mockImplementation(async (_params, settle) => settle(forkSuccess({ output })));
  }

  async function withLosslessClawRegistered(run: () => Promise<void>) {
    const registry = createEmptyPluginRegistry();
    registry.contextEngines.set("lossless-claw", {
      factory: () => {
        throw new Error("keep-warm must not construct the context engine");
      },
      owner: "plugin:lossless-claw",
      lifecycle: "runtime",
    });
    const snapshot = captureActivePluginRegistrySnapshot();
    setActivePluginRegistry(registry);
    try {
      await run();
    } finally {
      restoreActivePluginRegistrySnapshot(snapshot);
    }
  }

  it.each<HandoffRow>([
    { name: "a person's turn waiting on its children", tail: "handoff", slot: "ping" },
    {
      name: "a large person's turn waiting on its children",
      tail: "handoff",
      promptTokens: 160_000,
      slot: "ping",
    },
    { name: "a person's turn waiting on a retired child", tail: "handoff", awaiting: "retired" },
    {
      name: "a person's turn whose awaited child was cancelled",
      tail: "handoff",
      awaiting: "none",
    },
    {
      name: "a person's turn waiting on a wake-armed background command",
      tail: "handoff",
      awaiting: "command",
      slot: "ping",
    },
    { name: "a turn that sent its final reply with the message tool", tail: "sent", slot: "ping" },
    { name: "a turn that only sent a progress update", tail: "progress", slot: "none" },
    { name: "a turn interrupted after its final send", tail: "interrupted", slot: "none" },
    { name: "a turn with a tool call still running", tail: "running", slot: "none" },
    { name: "a turn whose yield found nothing to wait on", tail: "declined", slot: "none" },
    { name: "an automation turn waiting on its children", tail: "handoff", automation: true },
    {
      name: "a scheduled job's turn waiting on its children",
      tail: "handoff",
      inputProvenance: { kind: "internal_system", sourceTool: "cron_execution" },
    },
    {
      name: "a person's turn another session steered into",
      tail: "handoff",
      steeredPeer: true,
      slot: "ping",
    },
    {
      name: "another session's turn waiting on its children",
      tail: "handoff",
      inputProvenance: { kind: "inter_session", sourceTool: "sessions_send" },
    },
    {
      name: "a child's report that waits on the rest of a person's delegation",
      ...report,
      delegations: [person],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
      slot: "ping",
    },
    {
      name: "a child's report that waits on the rest of a person's code-mode delegation",
      ...report,
      delegations: [{ ...person, codeMode: true }],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
      slot: "ping",
    },
    {
      name: "a child's report that waits on the rest of a scheduled job's delegation",
      ...report,
      delegations: [scheduledJob],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
    },
    {
      name: "a person's child reporting while a later scheduled job's child runs",
      ...report,
      delegations: [person, scheduledJob],
      children: [{ delegation: 0, reported: true }, { delegation: 1 }],
    },
    {
      name: "a scheduled job's child reporting while a later person's child runs",
      ...report,
      delegations: [scheduledJob, person],
      children: [{ delegation: 0, reported: true }, { delegation: 1 }],
      slot: "ping",
    },
    {
      name: "a child's report that waits on both a person's and a scheduled job's children",
      ...report,
      delegations: [person, scheduledJob],
      children: [{ delegation: 0 }, { delegation: 1 }],
    },
    {
      name: "a child's report that waits on a child with no recorded delegation",
      ...report,
      delegations: [person],
      children: [{ delegation: null }],
    },
    {
      name: "a child's report that waits on a retired child",
      ...report,
      delegations: [person],
      children: [{ delegation: 0, retired: true }],
    },
    {
      name: "a child's report that waits on a person's child and a retired scheduled child",
      ...report,
      delegations: [person, scheduledJob],
      children: [{ delegation: 0 }, { delegation: 1, retired: true }],
    },
    {
      name: "a child's report the registry no longer records",
      ...report,
      delegations: [person],
    },
    {
      name: "a child's report within 12 hours of a person's delegation",
      ...report,
      delegations: [person],
      delegatedAgoMs: 11 * 3_600_000,
      children: [{ delegation: 0 }],
      slot: "ping",
    },
    {
      name: "a child's report over 12 hours after a person's delegation",
      ...report,
      delegations: [person],
      delegatedAgoMs: 12 * 3_600_000,
      children: [{ delegation: 0 }],
    },
    {
      name: "a child's report whose yield found the person's yielded delegation still pending",
      ...report,
      tail: "already pending",
      runDone: true,
      batchYielded: true,
      delegations: [person],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
      slot: "ping",
    },
    {
      name: "a child's report whose already-pending yield left the turn open",
      ...report,
      tail: "already pending",
      batchYielded: true,
      delegations: [person],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
    },
    {
      name: "a child's report whose already-pending yield found only a paused child",
      ...report,
      tail: "already pending",
      pendingChild: "paused",
      runDone: true,
      batchYielded: true,
      delegations: [person],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
    },
    {
      name: "a child's report that waits on a scheduled job's yielded delegation",
      ...report,
      tail: "already pending",
      runDone: true,
      batchYielded: true,
      delegations: [scheduledJob],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
    },
    {
      name: "a person's turn waiting on its children with withdrawn peer mail",
      tail: "handoff",
      peerMail: "withdrawn",
      slot: "ping",
    },
    {
      name: "a person's turn with peer mail that arrived after it yielded",
      tail: "handoff",
      peerMail: "after marker",
    },
    {
      name: "a person's turn with a person's input where withdrawn mail goes",
      tail: "handoff",
      peerMail: "person",
    },
    {
      name: "a turn with a tool call still running and withdrawn peer mail",
      tail: "running",
      peerMail: "withdrawn",
    },
    {
      name: "a person's turn whose yield found nothing to wait on, with withdrawn peer mail",
      tail: "declined",
      peerMail: "withdrawn",
    },
    {
      name: "a child's report for a delegation whose input row also carries its run",
      ...report,
      delegations: [person],
      delegationInput: "run tagged",
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
      slot: "ping",
    },
    {
      name: "a child's report for a delegating run that recorded no input of its own",
      ...report,
      delegations: [person],
      delegationInput: "none",
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
    },
    {
      name: "a person's turn waiting on its children after a restart",
      tail: "handoff",
      restart: true,
    },
    {
      name: "a child's report that waits on a person's delegation after a restart",
      ...report,
      delegations: [person],
      children: [{ delegation: 0, reported: true }, { delegation: 0 }],
      restart: true,
    },
  ])("gives $name its slot", async ({ slot, restart, promptTokens, ...seed }) => {
    await withWarmSession(
      "keep-warm-handoff",
      async ({ seed: seedSession, workspaceDir }) => {
        try {
          const anchorEntryId = await seedSession(`orchestrator-${++sharedCase}`, {
            promptTokens: promptTokens ?? 100_000,
            pings: 2,
            ...seed,
          });
          if (restart) {
            saveSubagentRegistryToSqlite(new Map(subagentRuns));
            subagentRuns.clear();
            await restoreSubagentRunsFromDisk({ runs: subagentRuns });
          }
          await mockWorker(workspaceDir);
          const forkSpy = mockPing();

          await runPass(new AbortController().signal);
          const sent = forkSpy.mock.calls.map(([params]) => ({
            slot: params.cachePrewarm ? "ping" : "summary",
            through: params.source.entryId,
          }));
          expect(sent).toEqual(slot === "ping" ? [{ slot: "ping", through: anchorEntryId }] : []);
        } finally {
          subagentRuns.clear();
        }
      },
      { fresh: Boolean(restart) },
    );
  });

  it.each([
    ["declaring every tier", undefined],
    ["restricted to default and priority", ["default", "priority"]],
  ] as const)(
    "skips an ultrafast session on a model %s before sending, so the provider's other sessions still get pings",
    async (_label, supportedServiceTiers) => {
      const row = supportedServiceTiers ? "restricted" : "all-tiers";
      await withWarmSession(
        "keep-warm-ultrafast",
        async ({ seed, storePath, workspaceDir }) => {
          keepWarmInfo.mockClear();
          const skipReasons = () =>
            keepWarmInfo.mock.calls
              .filter(([message]) => message === "Prompt cache keep-warm skipped")
              .map(([, meta]) => (meta as { reason: string }).reason);
          await seed("ultrafast", { sessionId: `ultrafast-${row}-sid`, fastMode: "ultrafast" });
          await seed("standard", { sessionId: `standard-${row}-sid` });
          const resolved = resolvedTestModel(400_000);
          await mockWorker(workspaceDir, {
            resolved: supportedServiceTiers
              ? {
                  ...resolved,
                  model: {
                    ...resolved.model,
                    compat: {
                      ...resolved.model.compat,
                      supportedServiceTiers: [...supportedServiceTiers],
                    },
                  },
                }
              : resolved,
          });
          const forkSpy = vi
            .spyOn(sessionForkRun, "runSessionFork")
            .mockImplementation(async (params, settle) =>
              settle(
                params.source.sessionKey.endsWith("ultrafast")
                  ? { ok: false, error: new Error("400 unsupported_value"), cancelled: false }
                  : forkSuccess(),
              ),
            );

          await runPass(new AbortController().signal);
          expect(forkSpy.mock.calls.map(([params]) => params.source.sessionKey)).toEqual([
            "agent:main:dashboard:standard",
          ]);
          expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
          expect(skipReasons()).toEqual(["prewarm unsupported on the ultrafast tier"]);

          promptCacheKeepWarmState.candidates.set("main\u0000agent:main:dashboard:ultrafast", {
            agentId: "main",
            sessionKey: "agent:main:dashboard:ultrafast",
            storePath,
            dueAtMs: replyTs + 28 * 60_000,
          });
          await runPass(new AbortController().signal);
          expect(skipReasons()).toHaveLength(1);
          await seed("ultrafast", { sessionId: `ultrafast-${row}-sid-2`, fastMode: "ultrafast" });
          await runPass(new AbortController().signal);
          expect(skipReasons()).toEqual([
            "prewarm unsupported on the ultrafast tier",
            "prewarm unsupported on the ultrafast tier",
          ]);
        },
        { fresh: true },
      );
    },
  );

  it("skips keep-warm when a custom context engine owns the assembled prefix", async () => {
    await withWarmSession("keep-warm-custom-context-engine", async ({ seed, workspaceDir }) => {
      keepWarmInfo.mockClear();
      await seed("custom-engine");
      await mockWorker(workspaceDir);
      vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
        agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
        plugins: { slots: { contextEngine: "lossless-claw" } },
      });
      const forkSpy = mockPing();

      await withLosslessClawRegistered(async () => {
        await runPromptCacheKeepWarm(new AbortController().signal);
      });

      expect(forkSpy).not.toHaveBeenCalled();
      expect(
        keepWarmInfo.mock.calls
          .filter(([message]) => message === "Prompt cache keep-warm skipped")
          .map(([, meta]) => (meta as { reason: string }).reason),
      ).toEqual(["custom context engine"]);
    });
  });

  it("logs no custom context engine skip for small or non-embedded sessions", async () => {
    await withWarmSession("keep-warm-custom-engine-quiet", async ({ seed, workspaceDir }) => {
      keepWarmInfo.mockClear();
      await seed("small-custom-engine", { promptTokens: 10_000 });
      await seed("codex-custom-engine", { agentHarnessId: "codex" });
      await mockWorker(workspaceDir);
      vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
        agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
        plugins: { slots: { contextEngine: "lossless-claw" } },
      });
      const forkSpy = mockPing();

      await withLosslessClawRegistered(async () => {
        await runPromptCacheKeepWarm(new AbortController().signal);
      });

      expect(forkSpy).not.toHaveBeenCalled();
      expect(
        keepWarmInfo.mock.calls.filter(([message]) => message === "Prompt cache keep-warm skipped"),
      ).toEqual([]);
    });
  });

  it.each([
    [
      "the selected plugin entry is disabled",
      {
        slots: { contextEngine: "lossless-claw" },
        entries: { "lossless-claw": { enabled: false } },
      },
    ],
    ["plugins are disabled", { enabled: false, slots: { contextEngine: "lossless-claw" } }],
  ] as const)(
    "still pings when %s and the retained slot falls back to legacy",
    async (_label, plugins) => {
      await withWarmSession("keep-warm-disabled-context-engine", async ({ seed, workspaceDir }) => {
        await seed("disabled-engine");
        await mockWorker(workspaceDir);
        vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
          agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
          plugins,
        });
        const forkSpy = mockPing();

        await withLosslessClawRegistered(async () => {
          await runPromptCacheKeepWarm(new AbortController().signal);
        });

        expect(forkSpy.mock.calls.map(([params]) => params.source.sessionKey)).toEqual([
          "agent:main:dashboard:disabled-engine",
        ]);
      });
    },
  );

  it("still pings an ultrafast session whose route sends no service tier", async () => {
    await withWarmSession("keep-warm-ultrafast-untiered", async ({ seed, workspaceDir }) => {
      await seed("untiered", { fastMode: "ultrafast" });
      const untiered = resolvedTestModel(400_000);
      await mockWorker(workspaceDir, {
        resolved: { ...untiered, model: { ...untiered.model, provider: "example-proxy" } },
      });
      const forkSpy = mockPing();

      await runPass(new AbortController().signal);
      expect(forkSpy.mock.calls.map(([params]) => params.source.sessionKey)).toEqual([
        "agent:main:dashboard:untiered",
      ]);
    });
  });

  it.each(["near its limit", "after a model switch"])(
    "summarizes an ultrafast chat %s from its cache",
    async (reason) => {
      await withWarmSession("keep-warm-ultrafast-summary", async (session) => {
        const { seed, storePath, workspaceDir } = session;
        const switched = reason === "after a model switch";
        const name = switched ? "switched" : "limit";
        const target = { agentId: "main", sessionKey: `agent:main:dashboard:${name}`, storePath };
        await seed(name, {
          promptTokens: 150_000,
          ...(switched ? {} : { fastMode: "ultrafast" as const }),
        });
        await upsertSessionEntryCore(target, {
          contextTokens: 200_000,
          totalTokens: 150_002,
          totalTokensFresh: true,
          totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
        });
        await mockWorker(workspaceDir, { keepRecentTokens: 100 });
        mockForkPin();
        const text = checkpointText({ Goal: "Answer the greeting." });
        const fork = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) => settle(forkSuccess({ text })));

        await startEarlySummary(
          target,
          new AbortController().signal,
          switched
            ? {
                route: { provider: "openai", model: "gpt-5.6-luna" },
                authProfileId: undefined,
                onUsage: () => {},
                previous: { provider: "openai", model: "gpt-5.6", fastMode: "ultrafast" },
              }
            : undefined,
        );
        expect(fork.mock.calls.map(([params]) => params)).toMatchObject([
          { cachedReply: true, ...(switched ? { fastMode: "ultrafast" } : {}) },
        ]);
        expect(fork.mock.calls[0]?.[0]).not.toHaveProperty("cachePrewarm");
      });
    },
  );

  // A route that ignores the output cap would bill every ping as a full answer.
  it.each([
    [0, 1],
    [16, 1],
    [300, undefined],
  ])("counts a ping with %i output tokens as pings=%s", async (output, pings) => {
    await withWarmSession("keep-warm-output-cap", async ({ seed, storePath, workspaceDir }) => {
      const name = `output-${output}`;
      const target = { agentId: "main", sessionKey: `agent:main:dashboard:${name}`, storePath };
      await seed(name);
      await mockWorker(workspaceDir);
      mockPing(output);

      await runPass(new AbortController().signal);
      expect(
        (await sessionEntryRead.readSessionEntryReadOnlyInWorker(target))?.promptCacheKeepWarm
          ?.pings,
      ).toBe(pings);
    });
  });

  it.each([
    { source: "ping", expiry: "cleared" },
    { source: "ping", expiry: "renewed" },
    { source: "idle summary", expiry: "cleared" },
    { source: "early summary", expiry: "cleared" },
  ])("keeps the $expiry expiry after a late pre-rewind $source", async ({ source, expiry }) => {
    await withWarmSession("cache-touch", async ({ seed, storePath, workspaceDir }) => {
      const name = `cut-${source.replace(" ", "-")}-${expiry}`;
      const target = {
        agentId: "main",
        sessionKey: `agent:main:dashboard:${name}`,
        sessionId: `${name}-sid`,
        storePath,
      };
      const replyId = await seed(name, {
        promptTokens: 150_000,
        pings: source === "idle summary" ? 2 : 0,
      });
      const manager = await SessionManager.openAsync(target);
      const entryId = expectDefined(manager.getEntry(replyId)?.parentId, "question");
      const lifecycleRevision = source === "ping" ? undefined : "initial";
      await upsertSessionEntryCore(target, {
        lifecycleRevision,
        promptCacheExpiresAt: replyTs + 30 * 60_000,
        contextTokens: 200_000,
        totalTokens: 150_002,
        totalTokensFresh: true,
        totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
      });
      const now = await mockWorker(workspaceDir, { keepRecentTokens: 100 });
      mockForkPin();
      vi.spyOn(sessionMaintenance, "prepareSessionMaintenanceRequest").mockResolvedValue(undefined);
      const summary = checkpointText({ Goal: "Answer the greeting." });
      const fork = vi
        .spyOn(sessionForkRun, "runSessionFork")
        .mockImplementation(async ({ cachedReply }, settle) =>
          settle(forkSuccess({ text: cachedReply ? summary : undefined })),
        );
      const gate = createEnteredGate();
      const apply = sessionEntries.applySessionEntryOperation;
      vi.spyOn(sessionEntries, "applySessionEntryOperation").mockImplementationOnce(
        async (...args) => {
          await gate.hold();
          return apply(...args);
        },
      );
      const signal = new AbortController().signal;
      const pending =
        source === "early summary" ? startEarlySummary(target, signal) : runPass(signal);
      const read = async () =>
        expectDefined(await sessionEntryRead.readSessionEntryReadOnlyInWorker(target), "cache row");
      let expected: Awaited<ReturnType<typeof read>>;
      try {
        await gate.waitForEntry(pending, "cache touch never reached the writer");
        expect(fork.mock.calls[0]?.[0]).toMatchObject(
          source === "ping" ? { cachePrewarm: true } : { cachedReply: true },
        );
        expect((await rewindSessionToMessage({ ...target, entryId })).status).toBe("created");
        expected = await read();
        expect(expected.sessionId).toBe(target.sessionId);
        expect(expected.lifecycleRevision).not.toBe(lifecycleRevision);
        expect(expected.promptCacheExpiresAt).toBeUndefined();
        if (expiry === "renewed") {
          const replyTimestamp = dueNow + 60_000;
          now.mockReturnValue(replyTimestamp);
          const fresh = await seed(name, { replyTimestamp });
          now.mockReturnValue(replyTimestamp + 28 * 60_000);
          await runPass(signal);
          expected = await read();
          expect(expected.promptCacheKeepWarm?.anchorEntryId).toBe(fresh);
          expect(expected.promptCacheExpiresAt).toBe(Date.now() + 30 * 60_000);
        }
      } finally {
        gate.release();
        await pending;
        promptCacheKeepWarmState.held.clear();
      }
      const row = await read();
      expect(row.promptCacheExpiresAt).toBe(expected.promptCacheExpiresAt);
      expect(row.promptCacheKeepWarm).toEqual(expected.promptCacheKeepWarm);
    });
  });

  it("pings once more after a restart when the last ping missed the cache", async () => {
    await withWarmSession(
      "keep-warm-missed-restart",
      async ({ seed, storePath, workspaceDir }) => {
        await seed("missed");
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey: "agent:main:dashboard:missed", storePath },
          { lastActivityAt: replyTs },
        );
        const now = await mockWorker(workspaceDir);
        vi.spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync").mockResolvedValue([
          { agentId: "main", storePath },
        ]);
        const sent = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) => settle(forkSuccess({ cacheRead: 0 })));
        const pass = () => runPass(new AbortController().signal);

        await pass();
        now.mockReturnValue(dueNow + 10_000);
        await pass();
        expect(sent).toHaveBeenCalledTimes(1);

        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;
        await pass();
        await pass();
        expect(sent).toHaveBeenCalledTimes(2);
      },
      { fresh: true },
    );
  });

  // A prewarm refused before sending contacted no provider, so it pauses nobody else.
  const inactiveRun = "This agent run is no longer active. Start a new turn to retry.";
  it.each([
    ["refused before sending", "Cache prewarm is not available with budget thinking.", false, []],
    ["retargeted locally", "Cache prewarm is not available with a changed model route.", false, []],
    ["failed at the provider", "429 rate limited", true, ["model_call_started"]],
    ["rate limited during preparation", "429 rate limited", false, ["runner_entered"]],
    ["failed before a model call", inactiveRun, false, ["runner_entered", "attempt_dispatch"]],
    ["failed before the runner started", inactiveRun, false, []],
    [
      "after a model call",
      inactiveRun,
      true,
      ["runner_entered", "model_call_started", "attempt_dispatch"],
    ],
  ] as const)(
    "handles provider backoff for a ping %s",
    async (_label, failure, backsOff, phases) => {
      await withWarmSession("keep-warm-refusal", async ({ seed, workspaceDir }) => {
        await seed(`refused-${++sharedCase}`);
        await mockWorker(workspaceDir);
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
          for (const phase of phases) {
            params.onExecutionPhase?.({ phase });
          }
          return settle({ ok: false, error: new Error(failure), cancelled: false });
        });

        await runPass(new AbortController().signal);
        expect(promptCacheKeepWarmState.providerBackoffUntil.has("openai")).toBe(backsOff);
      });
    },
  );

  it.each(["without a pinned prompt", "reset while its ping is prepared"] as const)(
    "keeps pinging other chats after a chat %s fails before sending",
    async (label) => {
      await withWarmSession(
        "keep-warm-local-failure",
        async ({ seed, storePath, workspaceDir }) => {
          const failing = `failing-${++sharedCase}`;
          const healthy = `healthy-${sharedCase}`;
          const failingKey = `agent:main:dashboard:${failing}`;
          await seed(failing);
          await seed(healthy);
          await mockWorker(workspaceDir);
          const real = sessionForkRun.runSessionFork;
          const failures: string[] = [];
          const pinged: string[] = [];
          const phases: string[] = [];
          vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
            if (params.source.sessionKey !== failingKey) {
              pinged.push(params.source.sessionKey);
              return settle(forkSuccess());
            }
            if (label.startsWith("reset")) {
              await upsertSessionEntryCore(
                { agentId: "main", sessionKey: failingKey, storePath },
                { sessionId: `${failing}-after-reset` },
              );
            }
            return real(
              {
                ...params,
                onExecutionPhase: (info) => {
                  phases.push(info.phase);
                  params.onExecutionPhase?.(info);
                },
              },
              async (outcome) => {
                if (!outcome.ok) {
                  failures.push(String(outcome.error));
                }
                return settle(outcome);
              },
            );
          });

          await runPass(new AbortController().signal);
          expect(phases).toEqual([]);
          expect(failures).toEqual([
            expect.stringMatching(
              label.startsWith("reset") ? /deleted or replaced/u : /pinned prompt/u,
            ),
          ]);
          expect(promptCacheKeepWarmState.providerBackoffUntil.has("openai")).toBe(false);
          expect(pinged).toEqual([`agent:main:dashboard:${healthy}`]);
        },
      );
    },
  );

  describe("recovery of idle chats", () => {
    const keyOf = (name: string) => `agent:main:dashboard:${name}`;
    const pass = (signal = new AbortController().signal) => runPass(signal);

    function withRecoverableChat(
      name: string,
      run: (fixture: {
        now: Awaited<ReturnType<typeof mockWorker>>;
        targets: ReturnType<typeof mockTargets>;
        storePath: string;
      }) => Promise<void>,
    ) {
      return withWarmSession(
        `keep-warm-${name}`,
        async ({ seed, storePath, workspaceDir }) => {
          await seed(name);
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: keyOf(name), storePath },
            { lastActivityAt: replyTs },
          );
          const now = await mockWorker(workspaceDir);
          await run({ now, storePath, targets: mockTargets(storePath) });
        },
        { fresh: true },
      );
    }

    function mockTargets(storePath: string) {
      return vi
        .spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync")
        .mockResolvedValue([{ agentId: "main", storePath }]);
    }

    it("pings an idle chat after keep-warm is turned off and on again", async () => {
      await withRecoverableChat("toggled", async () => {
        const sent = mockPing();
        const enabled = runtimeConfig.getRuntimeConfig();
        vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
          agents: { defaults: { ...enabled.agents?.defaults, promptCacheKeepWarm: false } },
        });
        await expect(pass()).resolves.toBe(Infinity);
        vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue(enabled);
        await pass();
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it("does not repeat a missed ping after keep-warm is turned off and on again", async () => {
      await withRecoverableChat("missed-toggled", async () => {
        const sent = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) => settle(forkSuccess({ cacheRead: 0 })));
        await expect(pass()).resolves.toBe(Infinity);
        const enabled = runtimeConfig.getRuntimeConfig();
        vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
          agents: { defaults: { ...enabled.agents?.defaults, promptCacheKeepWarm: false } },
        });
        await pass();
        vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue(enabled);
        await pass();
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it.each(["the scheduler stops", "the restart drain starts", "the restart refuses the ping"])(
      "repeats only the interrupted ping after a restart when %s",
      async (label) => {
        await withWarmSession("keep-warm-interrupted", async ({ seed, workspaceDir }) => {
          const missed = `missed-${++sharedCase}`;
          const interrupted = `interrupted-${sharedCase}`;
          await seed(missed);
          await seed(interrupted);
          await mockWorker(workspaceDir);
          const stop = new AbortController();
          const sent: string[] = [];
          vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
            sent.push(params.source.sessionKey);
            if (sent.length === 1) {
              return settle(forkSuccess({ cacheRead: 0 }));
            }
            if (sent.length === 2) {
              if (label === "the scheduler stops") {
                stop.abort();
              } else {
                markGatewayRestartDraining("restart");
              }
              if (label === "the restart refuses the ping") {
                throw new Error("restarting");
              }
              return settle({ ok: false, error: new Error("restarting"), cancelled: true });
            }
            return settle(forkSuccess());
          });
          try {
            await pass(stop.signal);
            resetGatewayWorkAdmission();
            await pass();
            expect(sent).toEqual([missed, interrupted, interrupted].map(keyOf));
          } finally {
            resetGatewayWorkAdmission();
          }
        });
      },
    );

    it("counts a ping that succeeds while the scheduler stops", async () => {
      await withWarmSession("keep-warm-late-stop", async ({ seed, workspaceDir }) => {
        await seed(`late-${++sharedCase}`);
        await mockWorker(workspaceDir);
        const stop = new AbortController();
        const sent = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) => {
            stop.abort();
            return settle(forkSuccess());
          });
        const next = await pass(stop.signal);
        expect(next).toBeGreaterThan(dueNow);
        await expect(pass()).resolves.toBe(next);
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it("keeps chats that are due when a restart refuses new work", async () => {
      await withWarmSession("keep-warm-draining", async ({ seed, workspaceDir }) => {
        await seed("before-restart");
        await seed("after-restart");
        await mockWorker(workspaceDir);
        const sent: string[] = [];
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
          sent.push(params.source.sessionKey);
          if (sent.length === 1) {
            markGatewayRestartDraining("restart");
          }
          return settle(forkSuccess());
        });
        try {
          await expect(pass()).resolves.toBe(dueNow + 10_000);
          expect(sent).toEqual([keyOf("before-restart")]);
          resetGatewayWorkAdmission();
          await pass();
          expect(sent).toEqual([keyOf("before-restart"), keyOf("after-restart")]);
        } finally {
          resetGatewayWorkAdmission();
        }
      });
    });

    it("retries 10 seconds after the session databases could not be listed", async () => {
      await withRecoverableChat("unlisted", async ({ now, targets }) => {
        targets.mockRejectedValueOnce(new Error("database is locked"));
        const sent = mockPing();
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;

        await expect(pass()).resolves.toBe(dueNow + 10_000);
        await expect(pass()).resolves.toBe(dueNow + 10_000);
        expect(targets).toHaveBeenCalledTimes(1);
        expect(sent).not.toHaveBeenCalled();

        now.mockReturnValue(dueNow + 10_000);
        await pass();
        await pass();
        expect(targets).toHaveBeenCalledTimes(2);
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it("pings the chats of healthy agents while another agent's database is corrupt", async () => {
      await withRecoverableChat("healthy", async ({ targets }) => {
        targets.mockRestore();
        const database = resolveOpenClawAgentSqlitePath({ agentId: "broken" });
        await upsertSessionEntryCore(
          { agentId: "broken", sessionKey: "agent:broken:main", storePath: database },
          { sessionId: "broken-sid" },
        );
        await closeOpenClawAgentDatabasesAsync();
        await Promise.all(["-wal", "-shm"].map((suffix) => rm(database + suffix, { force: true })));
        await writeFile(database, "not a database".repeat(1_000));
        const sent = mockPing();
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;

        await expect(pass()).resolves.toBe(dueNow + 10_000);
        expect(sent.mock.calls.map(([params]) => params.source.sessionKey)).toEqual([
          keyOf("healthy"),
        ]);
      });
    });

    it.each(["fails", "succeeds"])("retries an unreadable chat when recovery %s", async (label) => {
      await withRecoverableChat("unread", async ({ now, targets, storePath }) => {
        if (label === "fails") {
          targets.mockRejectedValueOnce(new Error("database is locked"));
        }
        const read = vi
          .spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker")
          .mockRejectedValueOnce(new Error("database is locked"));
        const sent = mockPing();
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;
        promptCacheKeepWarmState.candidates.set(`main\u0000${keyOf("unread")}`, {
          agentId: "main",
          sessionKey: keyOf("unread"),
          storePath,
          dueAtMs: dueNow,
        });

        await expect(pass()).resolves.toBe(dueNow + 10_000);
        expect(read).toHaveBeenCalled();
        expect(sent).not.toHaveBeenCalled();
        now.mockReturnValue(dueNow + 10_000);
        await pass();
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it("stops reading a chat that stays unreadable for an hour", async () => {
      await withWarmSession("keep-warm-unreadable", async ({ seed, workspaceDir }) => {
        await seed(`unreadable-${++sharedCase}`);
        const now = await mockWorker(workspaceDir);
        const read = vi
          .spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker")
          .mockRejectedValue(new Error("database disk image is malformed"));
        await expect(pass()).resolves.toBe(dueNow + 10_000);
        now.mockReturnValue(dueNow + 10_000);
        await expect(pass()).resolves.toBe(dueNow + 20_000);
        expect(read).toHaveBeenCalledTimes(2);
        now.mockReturnValue(dueNow + 3_600_000);
        await expect(pass()).resolves.toBe(Infinity);
        expect(read).toHaveBeenCalledTimes(2);
      });
    });

    it("recovers idle chats after a restart refused the first recovery", async () => {
      await withRecoverableChat("refused", async ({ now }) => {
        const sent = mockPing();
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;
        try {
          markGatewayRestartDraining("restart");
          await pass();
          expect(sent).not.toHaveBeenCalled();
          resetGatewayWorkAdmission();
          now.mockReturnValue(dueNow + 10_000);
          await expect(pass()).resolves.toBeLessThanOrEqual(dueNow + 10_000);
          await pass();
          expect(sent).toHaveBeenCalledTimes(1);
        } finally {
          resetGatewayWorkAdmission();
        }
      });
    });

    it("pings a due chat before it retries an unreadable database", async () => {
      await withRecoverableChat("ordered", async ({ now, targets, storePath }) => {
        const steps: string[] = [];
        targets.mockResolvedValue([{ agentId: "broken", storePath: `${storePath}.broken` }]);
        vi.spyOn(promptCacheRecovery, "readPromptCacheRecoveryKeysInWorker").mockImplementation(
          async () => {
            steps.push("read");
            throw new Error("database disk image is malformed");
          },
        );
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (_params, settle) => {
          steps.push("ping");
          return settle(forkSuccess());
        });
        for (const candidate of promptCacheKeepWarmState.candidates.values()) {
          candidate.dueAtMs = dueNow + 10_000;
        }
        promptCacheKeepWarmState.recoverAtMs = 0;

        await expect(pass()).resolves.toBe(dueNow + 10_000);
        expect(steps).toEqual(["read"]);
        now.mockReturnValue(dueNow + 10_000);
        await expect(pass()).resolves.toBe(dueNow + 20_000);
        expect(steps).toEqual(["read", "ping", "read"]);
      });
    });

    it("retries an overdue database while slow chats keep coming due", async () => {
      await withRecoverableChat("overdue", async ({ now, targets, storePath }) => {
        targets.mockResolvedValue([{ agentId: "broken", storePath: `${storePath}.broken` }]);
        const read = vi
          .spyOn(promptCacheRecovery, "readPromptCacheRecoveryKeysInWorker")
          .mockRejectedValueOnce(new Error("database is locked"))
          .mockResolvedValue([]);
        vi.spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker").mockImplementation(
          async () => {
            now.mockReturnValue(Date.now() + 6_000);
            throw new Error("database is locked");
          },
        );
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;

        await expect(pass()).resolves.toBe(dueNow + 10_000);
        expect(read).toHaveBeenCalledTimes(1);
        for (const name of ["first", "second", "third"]) {
          promptCacheKeepWarmState.candidates.set(`main\u0000${keyOf(name)}`, {
            agentId: "main",
            sessionKey: keyOf(name),
            storePath,
            dueAtMs: dueNow + 10_000,
          });
        }
        now.mockReturnValue(dueNow + 10_000);
        await pass();
        await pass();
        expect(read).toHaveBeenCalledTimes(2);
      });
    });

    it("recovers and pings an idle chat in one pass", async () => {
      await withRecoverableChat("one-pass", async () => {
        const sent = mockPing();
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;
        await expect(pass()).resolves.toBeGreaterThan(dueNow);
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it("ends a pass after one repeat while a database stays unreadable and chats are slow", async () => {
      await withRecoverableChat("bounded", async ({ now, targets, storePath }) => {
        targets.mockResolvedValue([{ agentId: "broken", storePath: `${storePath}.broken` }]);
        const recovery = vi
          .spyOn(promptCacheRecovery, "readPromptCacheRecoveryKeysInWorker")
          .mockRejectedValue(new Error("database disk image is malformed"));
        const read = vi
          .spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker")
          .mockImplementation(async () => {
            now.mockReturnValue(Date.now() + 6_000);
            throw new Error("database is locked");
          });
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;
        for (const name of ["first", "second", "third"]) {
          promptCacheKeepWarmState.candidates.set(`main\u0000${keyOf(name)}`, {
            agentId: "main",
            sessionKey: keyOf(name),
            storePath,
            dueAtMs: dueNow,
          });
        }

        await expect(pass()).resolves.toBeLessThanOrEqual(dueNow + 36_000);
        expect(read).toHaveBeenCalledTimes(6);
        expect(recovery).toHaveBeenCalledTimes(2);
      });
    });

    it("stops reading a database that stays unreadable for an hour", async () => {
      await withRecoverableChat("forgotten", async ({ now, targets, storePath }) => {
        targets.mockResolvedValue([
          { agentId: "broken", storePath: `${storePath}.broken` },
          { agentId: "main", storePath },
        ]);
        const read = promptCacheRecovery.readPromptCacheRecoveryKeysInWorker;
        const reads: string[] = [];
        vi.spyOn(promptCacheRecovery, "readPromptCacheRecoveryKeysInWorker").mockImplementation(
          async (target, since) => {
            reads.push(target.agentId ?? "");
            if (target.agentId === "broken") {
              throw new Error("database disk image is malformed");
            }
            return read(target, since);
          },
        );
        const sent = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) => settle(forkSuccess({ cacheRead: 0 })));
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;

        await expect(pass()).resolves.toBe(dueNow + 10_000);
        now.mockReturnValue(dueNow + 10_000);
        await expect(pass()).resolves.toBe(dueNow + 20_000);
        expect(promptCacheKeepWarmState.candidates.size).toBe(1);
        now.mockReturnValue(dueNow + 3_600_000);
        await expect(pass()).resolves.toBe(Infinity);
        expect(promptCacheKeepWarmState.candidates.size).toBe(0);
        expect(reads).toEqual(["broken", "main", "broken"]);
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });

    it("retries an unreadable database without repeating newer or finished chats", async () => {
      await withRecoverableChat("readable", async ({ now, targets, storePath }) => {
        const broken = { agentId: "broken", storePath: `${storePath}.broken` };
        const brokenKey = "agent:broken:dashboard:newer";
        targets.mockResolvedValue([broken, { agentId: "main", storePath }]);
        const read = promptCacheRecovery.readPromptCacheRecoveryKeysInWorker;
        let unreadable = true;
        const reads: string[] = [];
        vi.spyOn(promptCacheRecovery, "readPromptCacheRecoveryKeysInWorker").mockImplementation(
          async (target, since) => {
            reads.push(target.agentId ?? "");
            if (target.agentId !== "broken") {
              return read(target, since);
            }
            if (unreadable) {
              throw new Error("database disk image is malformed");
            }
            return [brokenKey];
          },
        );
        const sent = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) => settle(forkSuccess({ cacheRead: 0 })));
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.recoverAtMs = 0;

        await pass();
        now.mockReturnValue(dueNow + 5_000);
        await expect(pass()).resolves.toBe(dueNow + 10_000);
        expect(sent.mock.calls.map(([params]) => params.source.sessionKey)).toEqual([
          keyOf("readable"),
        ]);

        const newer = {
          agentId: "broken",
          sessionKey: brokenKey,
          storePath: broken.storePath,
          dueAtMs: dueNow + 600_000,
        };
        promptCacheKeepWarmState.candidates.set(`broken\u0000${brokenKey}`, newer);
        unreadable = false;
        now.mockReturnValue(dueNow + 10_000);
        await expect(pass()).resolves.toBe(newer.dueAtMs);
        expect(reads).toEqual(["broken", "main", "broken"]);
        expect(promptCacheKeepWarmState.candidates.get(`broken\u0000${brokenKey}`)).toBe(newer);
        expect(sent).toHaveBeenCalledTimes(1);
      });
    });
  });

  const anthropic = {
    api: "anthropic-messages" as const,
    provider: route.provider,
    id: route.model,
    compat: undefined,
    baseUrl: "https://api.anthropic.com",
  };
  const completions = {
    api: "openai-completions" as const,
    provider: "moonshot",
    baseUrl: "https://api.moonshot.ai/v1",
  };
  it.each([
    ["a route without a known lifetime", completions, undefined, 0, undefined],
    [
      "a transport without prewarm after cache writes",
      { api: "bedrock-converse-stream" as const },
      undefined,
      10,
      undefined,
    ],
    ["disabled retention", {}, { cacheRetention: "none" }, 0, undefined],
    ["disabled retention after cache writes", anthropic, { cacheRetention: "none" }, 10, undefined],
    [
      "disabled retention after cache writes with other params",
      anthropic,
      { cacheRetention: "none", fastMode: false, promptCacheTtl: "12h" },
      10,
      undefined,
    ],
    ["disabled retention on a declared lifetime", completions, { cacheRetention: "none" }, 0, 5],
    ["a lifetime longer than an hour", {}, { promptCacheTtl: "12h" }, 0, undefined],
    [
      "anthropic-messages after cache writes",
      anthropic,
      { cacheRetention: "short" },
      10,
      undefined,
    ],
    ["anthropic-messages with omitted params", anthropic, undefined, 10, undefined],
    ["anthropic-messages with fast mode off", anthropic, { fastMode: false }, 10, undefined],
    [
      "anthropic-messages with invalid cache inputs",
      anthropic,
      { cacheRetention: "invalid", promptCacheTtl: "invalid" },
      10,
      undefined,
    ],
    [
      "anthropic-messages with a longer preference than its observed write",
      anthropic,
      { cacheRetention: "long" },
      10,
      60,
    ],
    [
      "OpenAI Responses with an observed five-minute write",
      {},
      { cacheRetention: "long" },
      10,
      undefined,
    ],
    ["a provider-declared lifetime", completions, undefined, 0, 5],
    // The first wake after a settled turn comes too late to warm a shorter cache.
    ["a provider-declared lifetime under five minutes", completions, undefined, 0, 2],
  ])(
    "decides the prewarm on %s",
    async (label, modelOverride, params, earlierCacheWrite5m, declaredMinutes) => {
      await withWarmSession("keep-warm-unrenewable", async ({ seed, workspaceDir }) => {
        const isAnthropic = "api" in modelOverride && modelOverride.api === "anthropic-messages";
        const target = isAnthropic ? route : { provider: "openai", model: "gpt-5.6" };
        const primary = `${target.provider}/${target.model}`;
        keepWarmInfo.mockClear();
        await seed(label.replaceAll(" ", "-"), {
          earlierCacheWrite5m,
          cacheRoute: isAnthropic ? { ...route, api: "anthropic-messages" } : undefined,
        });
        for (const candidate of promptCacheKeepWarmState.candidates.values()) {
          candidate.dueAtMs = replyTs;
        }
        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: {
            defaults: {
              model: { primary },
              ...(params ? { models: { [primary]: { params } } } : {}),
            },
          },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        const now = vi
          .spyOn(Date, "now")
          .mockReturnValue(
            replyTs + (earlierCacheWrite5m || declaredMinutes ? 4 : 28) * 60_000 + 1_000,
          );
        vi.spyOn(providerRuntime, "resolveProviderPromptCacheLifetimeMs").mockReturnValue(
          declaredMinutes === undefined ? undefined : declaredMinutes * 60_000,
        );
        const modelResolver = await import("./embedded-agent-runner/model.js");
        const resolved = resolvedTestModel(400_000);
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue({
          ...resolved,
          logicalRef: target,
          model: { ...resolved.model, ...modelOverride },
        });
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir,
          tools: [],
        });
        const forkSpy = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) =>
            settle({ ok: false, error: new Error("not sent"), cancelled: true }),
          );
        const longRetention =
          params && "cacheRetention" in params && params.cacheRetention === "long";
        const renews =
          longRetention ||
          label.startsWith("anthropic-messages") ||
          label === "a provider-declared lifetime";
        if (longRetention) {
          const dueAt = replyTs + (isAnthropic ? 4 : 28) * 60_000;
          now.mockReturnValue(dueAt - 1);
          expect(await runPass(new AbortController().signal)).toBe(dueAt);
          expect(forkSpy).not.toHaveBeenCalled();
          now.mockReturnValue(dueAt);
        }

        await runPass(new AbortController().signal);
        expect(forkSpy).toHaveBeenCalledTimes(renews ? 1 : 0);
        if (longRetention) {
          expect(forkSpy.mock.calls[0]?.[0].cachePrewarm).toBe(true);
        }
        expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
        expect(
          keepWarmInfo.mock.calls
            .filter(([message]) => message === "Prompt cache keep-warm skipped")
            .map(([, meta]) => (meta as { reason: string }).reason),
        ).toEqual(renews ? [] : ["no known warmable lifetime"]);
      });
    },
  );

  it("skips non-embedded runtimes, auto fast mode, and sessions near the compaction threshold", async () => {
    await withWarmSession("keep-warm-elig", async ({ seed, workspaceDir }) => {
      await seed("codex-session", {
        sessionId: "codex-sid",
        promptTokens: 80_000,
        agentHarnessId: "codex",
      });
      await seed("near-limit-session", {
        sessionId: "near-limit-sid",
        promptTokens: 190_000,
        agentHarnessId: "openclaw",
      });
      await seed("auto-fast-session", {
        sessionId: "auto-fast-sid",
        promptTokens: 80_000,
        agentHarnessId: "openclaw",
        fastMode: "auto",
      });
      await mockWorker(workspaceDir, { resolved: resolvedTestModel(200_000) });
      const forkSpy = vi.spyOn(sessionForkRun, "runSessionFork");

      await runPass(new AbortController().signal);
      expect(forkSpy).not.toHaveBeenCalled();
      expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    });
  });

  it("pings every due session a serial pass reaches before its cache expires", async () => {
    await withWarmSession("keep-warm-serial", async ({ seed, storePath, workspaceDir }) => {
      const names = ["one", "two", "three", "four", "five"];
      for (const name of names) {
        await seed(name, { promptTokens: 80_000, agentHarnessId: "openclaw" });
      }
      const now = await mockWorker(workspaceDir);
      mockForkPin();
      const sentAt: Record<string, number> = {};
      vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
        try {
          params.assertCallerCurrent?.();
        } catch (error) {
          return settle({ ok: false, error, cancelled: false });
        }
        sentAt[params.source.sessionKey] = Date.now();
        now.mockReturnValue(Date.now() + 35_000);
        return settle(forkSuccess({ durationMs: 35_000, cacheRead: 79_990, output: 5, text: "" }));
      });

      await runPass(new AbortController().signal);
      expect(sentAt).toEqual({
        "agent:main:dashboard:one": dueNow,
        "agent:main:dashboard:two": dueNow + 35_000,
        "agent:main:dashboard:three": dueNow + 70_000,
        "agent:main:dashboard:four": dueNow + 105_000,
      });
      expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      for (const [index, name] of names.entries()) {
        const entry = await sessionEntryRead.readSessionEntryReadOnlyInWorker({
          agentId: "main",
          sessionKey: `agent:main:dashboard:${name}`,
          storePath,
        });
        expect(entry?.promptCacheExpiresAt).toBe(
          index < 4 ? dueNow + index * 35_000 + 30 * 60_000 : undefined,
        );
      }
    });
  });

  it("skips a prewarm that misses its deadline without pausing the provider", async () => {
    await withWarmSession("keep-warm-deadline", async ({ seed, workspaceDir }) => {
      await seed("late", { promptTokens: 80_000, agentHarnessId: "openclaw" });
      await seed("next", {
        promptTokens: 80_000,
        agentHarnessId: "openclaw",
        replyTimestamp: replyTs + 60_000,
      });
      const now = await mockWorker(workspaceDir, { at: replyTs + 30 * 60_000 - 15_000 });
      mockForkPin();
      const sent: string[] = [];
      vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
        if (params.source.sessionKey.endsWith(":late")) {
          now.mockReturnValue(Date.now() + 10_000);
        }
        try {
          params.assertCallerCurrent?.();
        } catch (error) {
          return settle({ ok: false, error, cancelled: false });
        }
        sent.push(params.source.sessionKey);
        return settle(forkSuccess({ cacheRead: 79_990, output: 5, text: "" }));
      });

      await runPass(new AbortController().signal);
      expect(sent).toEqual(["agent:main:dashboard:next"]);
      expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
    });
  });

  it("sends a delayed prewarm but keeps an idle summary on the earlier cutoff", async () => {
    await withWarmSession("keep-warm-delayed", async ({ seed, workspaceDir }) => {
      promptCacheKeepWarmState.held.clear();
      try {
        await seed("ping", { promptTokens: 160_000, agentHarnessId: "openclaw", pings: 0 });
        await seed("summary", { promptTokens: 160_000, agentHarnessId: "openclaw", pings: 2 });
        await mockWorker(workspaceDir, {
          at: replyTs + 30 * 60_000 - 30_000,
          keepRecentTokens: 100,
        });
        mockForkPin();
        const sent: string[] = [];
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
          params.assertCallerCurrent?.();
          sent.push(params.source.sessionKey);
          return settle(
            forkSuccess({
              cacheRead: 159_990,
              output: 5,
              text: params.cachedReply ? checkpointText({ Goal: "Answer the greeting." }) : "",
            }),
          );
        });

        await runPass(new AbortController().signal);
        expect(sent).toEqual(["agent:main:dashboard:ping"]);
        expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      } finally {
        promptCacheKeepWarmState.held.clear();
      }
    });
  });

  it("still summarizes a five-minute cache after one failed read", async () => {
    await withWarmSession("keep-warm-short-retry", async ({ seed, workspaceDir }) => {
      promptCacheKeepWarmState.held.clear();
      try {
        await seed("short", { promptTokens: 160_000, agentHarnessId: "openclaw", pings: 2 });
        const dueAt = replyTs + 4 * 60_000;
        for (const candidate of promptCacheKeepWarmState.candidates.values()) {
          candidate.dueAtMs = dueAt;
        }
        const resolved = resolvedTestModel(400_000);
        const now = await mockWorker(workspaceDir, { at: dueAt + 5_000, keepRecentTokens: 100 });
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue({
          ...resolved,
          model: {
            ...resolved.model,
            api: "openai-completions",
            baseUrl: "https://api.moonshot.ai/v1",
          },
        });
        vi.spyOn(providerRuntime, "resolveProviderPromptCacheLifetimeMs").mockReturnValue(
          5 * 60_000,
        );
        mockForkPin();
        vi.spyOn(sessionEntryRead, "withSessionEntryReadOnlyInWorker").mockRejectedValueOnce(
          new Error("database is locked"),
        );
        const summaries: boolean[] = [];
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
          params.assertCallerCurrent?.();
          summaries.push(Boolean(params.cachedReply));
          return settle(
            forkSuccess({
              cacheRead: 159_990,
              output: 5,
              text: checkpointText({ Goal: "Answer the greeting." }),
            }),
          );
        });

        const retryAt = await runPass(new AbortController().signal);
        expect(summaries).toEqual([]);
        now.mockReturnValue(retryAt);
        await runPass(new AbortController().signal);
        expect(summaries).toEqual([true]);
      } finally {
        promptCacheKeepWarmState.held.clear();
      }
    });
  });

  const slotDefaults = { promptTokens: 160_000, pings: 2 };
  it.each([
    {
      name: "a replacement transcript while an append is pending",
      pending: "session",
      pings: 1,
      slot: "ping",
    },
    { name: "a replacement store while an append is pending", pending: "store", slot: "summary" },
    {
      name: "the pending transcript through a store alias",
      pending: "alias",
      idleOff: true,
      slot: "none",
    },
    ...(["prepared", "pending"] as const).map((firstSlot) => ({
      name: `two physical stores when the first summary is ${firstSlot}`,
      firstSlot,
      slot: "summary" as const,
    })),
    { name: "a generator retired by keep-warm opt-out", optOut: true, slot: "summary" },
    {
      name: "multiple session rotations with an unresolved append",
      rotate: true,
      slot: "summary",
    },
    ...(["database", "locator"] as const).map((receipt) => ({
      name: `a cold foreground alias after a ${receipt} receipt`,
      receipt,
      slot: "summary" as const,
    })),
    {
      name: "a cold foreground alias after synchronous retarget",
      receipt: "database",
      sync: true,
      slot: "summary",
    },
    { name: "a large session after two pings", slot: "summary", persists: true },
    {
      name: "a session above the history guard threshold",
      firstAnswer: { provider: "openai", bytes: 14_000_000 },
      slot: "none",
    },
    // The switch turn's runner opens the session by its logical store locator.
    {
      name: "a large session whose switch turn opens it by its store locator",
      slot: "summary",
      switchByLocator: true,
    },
    { name: "a large automation session", automation: true, slot: "summary" },
    { name: "a large session during its first pings", pings: 1, slot: "ping" },
    { name: "a smaller session", promptTokens: 100_000, slot: "ping" },
    {
      name: "a smaller automation session",
      promptTokens: 100_000,
      automation: true,
      slot: "none",
    },
    ...[true, false].map((idle) => ({
      name: `explicit compaction with idle ${idle ? "on" : "off"}`,
      explicitCompaction: { enabled: true, idle },
      slot: idle ? ("summary" as const) : ("ping" as const),
    })),
    { name: "compaction off", compactionOff: true, slot: "ping" },
    { name: "a direct chat with a native memory provider", nativeMemory: true, slot: "summary" },
    { name: "a chat whose applied summary still owes notes", owesNotes: true, slot: "ping" },
    {
      name: "a group chat with a native memory provider",
      nativeMemory: true,
      group: true,
      slot: "summary",
    },
    { name: "idle compaction off", idleOff: true, slot: "ping" },
    {
      name: "a large session whose selected context engine plugin is disabled",
      contextEngine: "disabled",
      slot: "summary",
    },
    {
      name: "a summary held before a custom context engine took over",
      contextEngine: "active",
      heldBefore: true,
      slot: "none",
    },
    {
      name: "an automation session with idle compaction off",
      automation: true,
      idleOff: true,
      slot: "none",
    },
    {
      name: "a summary held before idle compaction was turned off",
      idleOff: true,
      heldBefore: true,
      slot: "ping",
    },
    {
      name: "a session below the idle summary size that holds its early summary",
      promptTokens: 140_000,
      heldBefore: true,
      keepsHeld: true,
      slot: "ping",
    },
    {
      name: "a session whose early summary is still queued",
      promptTokens: 140_000,
      early: "queued",
      slot: "ping",
    },
    {
      name: "a session whose early summary is being written",
      promptTokens: 140_000,
      early: "sent",
      slot: "none",
    },
    // Its history fits whole, so no switch view reads the other model's summary: it retires and
    // this route takes its own summary slot.
    {
      name: "a large session switched away from its held summary's model",
      heldOther: true,
      retiresHeld: true,
      slot: "summary",
    },
    // Its own summary would replace the one the switch view reads, so it waits.
    {
      name: "a large session whose switch view reads another model's held summary",
      heldOther: true,
      firstAnswer: { provider: "anthropic", bytes: 9_000_000 },
      slot: "ping",
    },
    // Its requests continue its own idle return view: the summary compacts that view, so the
    // next cold return applies it instead of opening another view.
    { name: "a large session inside its own idle return view", idleView: true, slot: "summary" },
    // Another model's large answer makes this route's next request a switch view, so it pings.
    {
      name: "a large session another model answered earlier, beyond the switch cap",
      firstAnswer: { provider: "anthropic", bytes: 200_000 },
      slot: "ping",
    },
    // The summary request reads only the history window, and its cut would replace the
    // earlier turns the window left out, so the session pings instead.
    {
      name: "a large group session whose history window leaves out earlier turns",
      historyLimit: 1,
      slot: "ping",
    },
    {
      name: "a large group session whose history window covers its history",
      historyLimit: 50,
      slot: "summary",
    },
    // The DM's per-peer window, resolved as the foreground reads it, leaves out another
    // model's answer that the summary's cut would replace.
    {
      name: "a large DM whose per-peer history window excludes another model's answer",
      firstAnswer: { provider: "anthropic", bytes: 200_000 },
      routePeer: "direct:peer",
      slot: "ping",
    },
    // The final transcript byte cut leaves out earlier messages the summary would replace.
    { name: "byte limit below a large session's history", maxBytes: 4_000, slot: "ping" },
    // A warm return replays the whole history, so the idle summary stays eligible.
    {
      name: "a large session that returned warm from another model",
      middleProvider: "anthropic",
      slot: "summary",
    },
    // The request drops another model's reasoning, so the history fits the byte limit and the
    // idle summary stays eligible. The model's own reasoning is sent and counts.
    {
      name: "a session that returned warm from another model, without that model's reasoning",
      middleProvider: "anthropic",
      signedReasoning: 200_000,
      maxBytes: 100_000,
      slot: "summary",
    },
    {
      name: "a session whose own reasoning exceeds the byte limit",
      signedReasoning: 200_000,
      maxBytes: 100_000,
      slot: "ping",
    },
    // The same, when that answer lies before the bounded suffix the plan reads: the summary
    // refuses on the full source and the slot pings instead.
    {
      name: "a large session another model answered before the planning window",
      firstAnswer: { provider: "anthropic", bytes: 9_000_000 },
      slot: "ping",
    },
    {
      name: "a refused summary while another chat's summary is written",
      firstAnswer: { provider: "anthropic", bytes: 9_000_000 },
      busy: true,
      slot: "ping",
    },
    {
      name: "a session above the history guard while another chat's summary is written",
      firstAnswer: { provider: "anthropic", bytes: 14_000_000 },
      busy: true,
      slot: "none",
    },
    {
      name: "a last look to a waiting summary",
      busy: true,
      afterDueMs: 50_000,
      slot: "none",
    },
    // The full source refuses the summary, and the copied chat still gets no ping.
    {
      name: "a copied chat another model answered before the planning window",
      copiedFork: true,
      firstAnswer: { provider: "anthropic", bytes: 9_000_000 },
      slot: "none",
    },
    // A fallback answered while the held summary's model stays selected: the fallback's switch
    // view reads that summary, so maintenance keeps it.
    {
      name: "a session a fallback answered while its held summary's model stays selected",
      promptTokens: 100_000,
      heldOther: true,
      fallbackAnswered: true,
      slot: "none",
    },
    {
      name: "inputs appended through a store alias during generation and validation",
      append: true,
      slot: "summary",
    },
    { name: "a validated summary on a cache miss", cacheMiss: true, slot: "summary" },
    { name: "a rewrite during generation", rewrite: true, slot: "summary" },
    { name: "a cancellation during generation", cancel: true, slot: "summary" },
    { name: "a checked summary without usage", noUsage: true, slot: "summary" },
    { name: "a regenerated summary hits after a miss", retryHit: true, slot: "summary" },
    { name: "a regenerated summary misses after a hit", retryHit: false, slot: "summary" },
    { name: "a summary queued past expiry", late: "queued", slot: "summary" },
    { name: "a summary still generating at expiry", late: "generating", slot: "summary" },
  ] as const)("gives $name its slot: $slot", async (scenario) => {
    const row = { ...slotDefaults, ...scenario };
    const fresh = "pending" in row || "receipt" in row || "rotate" in row || "firstSlot" in row;
    await withState("keep-warm-slot", { fresh }, async ({ scope, state: fixtureState }) => {
      const reads = vi.spyOn(SessionManager, "openModelContextAsync");
      const { recoverAtMs } = promptCacheKeepWarmState;
      promptCacheKeepWarmState.recoverAtMs = Infinity;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      promptCacheKeepWarmState.held.clear();
      promptCacheKeepWarmState.summaries.clear();
      const sessionKey =
        "historyLimit" in row
          ? `agent:main:telegram:group:${scope.sessionId}`
          : "routePeer" in row
            ? "agent:main:telegram:direct:direct:peer"
            : `agent:main:dashboard:${scope.sessionId}`;
      const target = captureSessionTranscriptTargetBinding({
        ...scope,
        ...("receipt" in row
          ? { storePath: fixtureState.statePath("custom", "sessions.json") }
          : {}),
        sessionKey,
      });
      const key = `main\u0000${sessionKey}`;
      let pending: PromptCacheIdleCompaction | undefined;
      let originalManager: SessionManager | undefined;
      try {
        const anchorEntryId = await seedKeepWarmCandidate({
          ...target,
          promptTokens: row.promptTokens,
          replyTimestamp: replyTs,
          pings: row.pings,
          ...("automation" in row ? { automation: true as const } : {}),
          ...("nativeMemory" in row && !("group" in row) ? { direct: true as const } : {}),
          ...("firstAnswer" in row ? { firstAnswer: row.firstAnswer } : {}),
          ...("middleProvider" in row ? { middleProvider: row.middleProvider } : {}),
          ...("signedReasoning" in row ? { signedReasoning: row.signedReasoning } : {}),
          ...("copiedFork" in row ? { copiedFork: true as const } : {}),
          ...("idleView" in row ? { idleView: true as const } : {}),
        });
        if ("nativeMemory" in row) {
          vi.spyOn(memoryState, "getMemoryProviderRuntime").mockReturnValue({} as never);
        }
        if ("owesNotes" in row) {
          await upsertSessionEntryCore(target, {
            idleSummary: appliedIdleSummary({
              source: {
                ...target,
                generation: "1",
                entryId: "earlier",
                rawSeq: 1,
                effectiveParentId: null,
                activeMessagePosition: 0,
              },
              route: { provider: "openai", model: "gpt-5.6" },
              expiresAt: 1,
              endedAt: 1,
              result: { summary: "Earlier", firstKeptEntryId: "earlier", tokensBefore: 1 },
            }),
          });
        }
        let foregroundPath: string | undefined;
        if ("receipt" in row) {
          const source = await readActiveTranscriptEntryAnchorAsync({
            ...target,
            entryId: anchorEntryId,
          });
          if (!source || source.storePath === target.storePath) {
            throw new Error("Expected a physical anchor distinct from the custom store locator");
          }
          foregroundPath = row.receipt === "database" ? target.storePath : source.storePath;
          const storePath = row.receipt === "database" ? source.storePath : target.storePath;
          notePromptCacheKeepWarmChange(
            { scope: "transcript", sessionKey, agentId: target.agentId, storePath },
            replyTs,
          );
        }
        const cancelEarly = vi.fn();
        if ("early" in row || "busy" in row) {
          promptCacheKeepWarmState.summaries.set("busy" in row ? "main\u0000other" : key, {
            route: { provider: "openai", model: "gpt-5.6" },
            ...("busy" in row ? { idle: Promise.resolve() } : {}),
            ...("early" in row && row.early === "sent"
              ? {
                  sent: {
                    throughEntryId: anchorEntryId,
                    firstKeptEntryId: anchorEntryId,
                    tokensBefore: 0,
                    ended: Promise.resolve(),
                    end: () => {},
                  },
                }
              : {}),
            cancel: cancelEarly,
            cancelIfReplaced: () => {},
            signal: new AbortController().signal,
            onAttempt: () => {},
            onProgress: () => {},
            end: () => {},
            done: Promise.resolve(),
          });
        }
        if ("heldBefore" in row || "heldOther" in row) {
          // The fallback's reply follows the turn the summary was held at.
          const heldEntryId =
            "fallbackAnswered" in row
              ? (await SessionManager.openAsync({ ...scope, sessionKey }))
                  .getBranch()
                  .filter((item) => item.type === "message" && item.message.role === "assistant")
                  .at(-2)?.id
              : anchorEntryId;
          const source = await readActiveTranscriptEntryAnchorAsync({
            ...scope,
            sessionKey,
            entryId: expectDefined(heldEntryId, "held reply"),
          });
          if (!source) {
            throw new Error("Missing original reply");
          }
          promptCacheKeepWarmState.held.prepare(key, target, source.storePath).hold({
            source,
            route: { provider: "heldOther" in row ? "anthropic" : "openai", model: "gpt-5.6" },
            expiresAt: replyTs + 30 * 60_000,
            endedAt: replyTs,
            result: {
              summary: "held",
              firstKeptEntryId: anchorEntryId,
              tokensBefore: row.promptTokens,
            },
          });
        }
        if ("pending" in row) {
          const original = {
            agentId: "main",
            sessionKey,
            sessionId: row.pending === "session" ? "original" : scope.sessionId,
            storePath:
              row.pending === "store"
                ? path.join(path.dirname(scope.storePath), "other", "sessions.json")
                : scope.storePath,
          };
          const originalAnchor =
            row.pending === "alias"
              ? anchorEntryId
              : await seedKeepWarmCandidate({
                  ...original,
                  promptTokens: row.promptTokens,
                  replyTimestamp: replyTs,
                });
          const source = await readActiveTranscriptEntryAnchorAsync({
            ...original,
            entryId: originalAnchor,
          });
          if (!source) {
            throw new Error("Missing original anchor");
          }
          originalManager = await SessionManager.openAsync(original);
          pending = {
            source,
            route: { provider: "openai", model: "gpt-5.6" },
            endedAt: replyTs,
            expiresAt: replyTs,
            applicationAttempted: true,
            result: {
              summary: "original",
              firstKeptEntryId: originalAnchor,
              tokensBefore: row.promptTokens,
            },
          };
          promptCacheKeepWarmState.held.beginAppend(pending, {
            itemId: "original-checkpoint",
            before: captureSessionModelContextView(originalManager),
          });
          if (row.pending === "session") {
            await upsertSessionEntryCore(
              { agentId: original.agentId, sessionKey, storePath: original.storePath },
              {
                sessionId: scope.sessionId,
                updatedAt: replyTs,
                lastInteractionAt: replyTs,
                modelProvider: "openai",
                model: "gpt-5.6",
              },
            );
          }
          let storePath = scope.storePath;
          if (row.pending === "alias") {
            const alias = fixtureState.statePath("store-alias");
            await symlink(path.dirname(storePath), alias, "junction");
            storePath = path.join(alias, path.basename(storePath));
            const admitted = await SessionManager.openAsync({ ...original, storePath });
            expect(admitted.getLeafId()).toBe(originalAnchor);
            expect(promptCacheKeepWarmState.held.get(key, admitted.getSessionTarget())).toBe(
              pending,
            );
          }
          promptCacheKeepWarmState.candidates.set(key, {
            agentId: "main",
            sessionKey,
            storePath,
            dueAtMs: replyTs + 28 * 60_000,
          });
        }
        const routePeer: string | undefined = "routePeer" in row ? row.routePeer : undefined;
        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: {
            defaults: {
              model: {
                primary: "fallbackAnswered" in row ? "anthropic/gpt-5.6" : "openai/gpt-5.6",
                ...("fallbackAnswered" in row ? { fallbacks: ["openai/gpt-5.6"] } : {}),
              },
              compaction: {
                keepRecentTokens: 100,
                ...("explicitCompaction" in row ? row.explicitCompaction : {}),
                ...("idleOff" in row ? { idle: false } : {}),
                ...("compactionOff" in row ? { enabled: false } : {}),
                ...("maxBytes" in row ? { maxActiveTranscriptBytes: row.maxBytes } : {}),
              },
            },
          },
          ...("contextEngine" in row
            ? {
                plugins: {
                  slots: { contextEngine: "lossless-claw" },
                  ...(row.contextEngine === "disabled"
                    ? { entries: { "lossless-claw": { enabled: false } } }
                    : {}),
                },
              }
            : {}),
          ...("historyLimit" in row
            ? { channels: { telegram: { historyLimit: row.historyLimit } } }
            : {}),
          ...(routePeer
            ? {
                channels: {
                  telegram: { dmHistoryLimit: 50, dms: { [routePeer]: { historyLimit: 1 } } },
                },
              }
            : {}),
        });
        if (routePeer) {
          vi.spyOn(
            conversationRegistry,
            "resolveCurrentSessionPrimaryConversation",
          ).mockResolvedValue({ routeContext: { peerId: routePeer } } as never);
        }
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        const now = vi
          .spyOn(Date, "now")
          .mockReturnValue(
            replyTs + 28 * 60_000 + ("afterDueMs" in row ? (row.afterDueMs ?? 0) : 1_000),
          );
        const lateAt = replyTs + 3 * 3_600_000;
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(400_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
          tools: [],
        });
        mockForkPin();
        const maintenanceRequest = vi
          .spyOn(sessionMaintenance, "prepareSessionMaintenanceRequest")
          .mockImplementation(async (request) =>
            "persists" in row ? undefined : (request as never),
          );
        const scheduled = vi
          .spyOn(sessionMaintenance, "scheduleSessionMaintenance")
          .mockImplementation(() => {});
        let secondAppend: string | null | undefined;
        let summaryCall = 0;
        const controller = new AbortController();
        const forkSpy = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (params, settle) => {
            summaryCall++;
            if ("retryHit" in row) {
              now.mockReturnValue(replyTs + 28 * 60_000 + 1_000 + summaryCall * 10_000);
            }
            if ("append" in row) {
              const writer = await SessionManager.openAsync(params.source);
              await writer.appendMessageAsync({
                role: "user",
                content: "new request",
                timestamp: Date.now(),
              });
              const file = path.parse(params.source.storePath);
              const alias = `${file.dir}${path.sep}.${path.sep}${file.base}`;
              const change = { ...params.source, storePath: alias, scope: "transcript" as const };
              notePromptCacheKeepWarmChange(change, Date.now());
              const openContext = SessionManager.openModelContextAsync.bind(SessionManager);
              vi.spyOn(SessionManager, "openModelContextAsync").mockImplementationOnce(
                async (...args) => {
                  const view = await openContext(...args);
                  secondAppend = await writer.appendMessageAsync({
                    role: "user",
                    content: "newer request",
                    timestamp: Date.now(),
                  });
                  notePromptCacheKeepWarmChange(change, Date.now());
                  return view;
                },
              );
            }
            if ("rewrite" in row) {
              const writer = await SessionManager.openAsync(params.source);
              const original = writer
                .getBranch()
                .find((entry) => entry.type === "message" && entry.message.role === "user");
              if (!original) {
                throw new Error("Missing user input");
              }
              const anchor = await readActiveTranscriptEntryAnchorAsync({
                ...params.source,
                entryId: original.id,
              });
              if (!anchor) {
                throw new Error("Missing original input anchor");
              }
              await rewritePreparedTranscriptMessageAtAnchor(anchor, () => ({
                role: "user",
                content: "corrected input",
                timestamp: Date.now(),
              }));
              notePromptCacheKeepWarmChange({ ...params.source, scope: "transcript" }, Date.now());
            }
            if ("optOut" in row) {
              const cfg = runtimeConfig.getRuntimeConfig();
              vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
                agents: { defaults: { promptCacheKeepWarm: false } },
              });
              await runPromptCacheKeepWarm(controller.signal);
              vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue(cfg);
              notePromptCacheKeepWarmChange({ ...params.source, scope: "transcript" }, Date.now());
            }
            if ("cancel" in row) {
              controller.abort();
            }
            if ("late" in row && params.cachedReply) {
              if (row.late === "generating") {
                params.onExecutionPhase?.({ phase: "model_call_started" });
              }
              now.mockReturnValue(lateAt);
              try {
                params.assertCallerCurrent?.();
              } catch (error) {
                return settle({ ok: false, error, cancelled: false });
              }
            }
            return settle({
              ok: true,
              result: {
                meta: {
                  durationMs: 1,
                  stopReason: "stop",
                  finalAssistantMessageRawText: params.cachedReply
                    ? "retryHit" in row && summaryCall === 1
                      ? "Missing sections"
                      : checkpointText({ Goal: "Answer the greeting." })
                    : "",
                  agentMeta: {
                    sessionId: "fork",
                    provider: "openai",
                    model: "gpt-5.6",
                    usage:
                      "noUsage" in row
                        ? undefined
                        : {
                            input: 10,
                            cacheRead:
                              "cacheMiss" in row ||
                              ("retryHit" in row && row.retryHit !== (summaryCall === 2))
                                ? 0
                                : row.promptTokens - 10,
                            cacheWrite: 0,
                            // A summary answers in full; only pings are held to the output cap.
                            output: params.cachedReply ? 300 : 5,
                          },
                  },
                },
              },
            });
          });

        if ("contextEngine" in row) {
          await withLosslessClawRegistered(async () => {
            await runPass(controller.signal);
          });
        } else {
          await runPass(controller.signal);
        }
        const sent = forkSpy.mock.calls.map(([params]) =>
          params.cachedReply && params.prompt.includes(CHECKPOINT_INSTRUCTION_MARKER)
            ? "summary"
            : params.cachePrewarm
              ? "ping"
              : "other",
        );
        expect(sent).toEqual(
          row.slot === "none" ? [] : "retryHit" in row ? ["summary", "summary"] : [row.slot],
        );
        if ("afterDueMs" in row) {
          const next = promptCacheKeepWarmState.candidates.get(key)?.dueAtMs;
          expect(next).toBeGreaterThan(Date.now());
          expect(next).toBeLessThan(replyTs + 29 * 60_000);
          const fullReads = () => reads.mock.calls.filter(([, options]) => options?.through).length;
          expect(fullReads()).toBe(1);
          promptCacheKeepWarmState.candidates.get(key)!.dueAtMs = 0;
          await runPass(controller.signal);
          expect(fullReads()).toBe(1);
        }
        if ("late" in row) {
          expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
        }
        if ("early" in row) {
          expect(cancelEarly).toHaveBeenCalledTimes(row.early === "queued" ? 1 : 0);
        }
        if ("idleView" in row) {
          // The summary reads only the view, so it must not quote the request the view left out,
          // whose outcome it cannot see.
          const instruction = expectDefined(
            forkSpy.mock.calls.find(([params]) => params.cachedReply)?.[0].prompt,
            "summary instruction",
          );
          expect(instruction).not.toContain("earlier question 1");
        }
        if ("switchByLocator" in row) {
          const held = expectDefined(promptCacheKeepWarmState.held.get(key, target), "held");
          const locator = {
            ...target,
            storePath: path.join(
              path.dirname(path.dirname(target.storePath)),
              "sessions",
              "sessions.json",
            ),
          };
          const runner = await SessionManager.openAsync(locator);
          const runnerTarget = expectDefined(runner.getSessionTarget(), "runner target");
          expect(runnerTarget.storePath).not.toBe(held.source.storePath);
          expect(promptCacheKeepWarmState.held.get(key, runnerTarget)).toBe(held);
          await expect(readsForeignIdleSummary(held, runner)).resolves.toBe(true);
        }
        if ("heldOther" in row) {
          expect(promptCacheKeepWarmState.held.get(key, target)?.route.provider).toBe(
            "idleOff" in row ? undefined : "retiresHeld" in row ? "openai" : "anthropic",
          );
        }
        if (row.slot === "ping") {
          // The ping rebuilds the source's switch view, held summary included.
          expect(forkSpy.mock.calls.at(-1)?.[0].sourceTarget).toMatchObject({
            sessionKey,
            sessionId: scope.sessionId,
          });
        }
        if (row.slot === "ping" && !("pending" in row)) {
          expect(
            (await sessionEntryRead.readSessionEntryReadOnlyInWorker(target))?.promptCacheExpiresAt,
          ).toBe(replyTs + 28 * 60_000 + 1_000 + 30 * 60_000);
        }
        if (foregroundPath) {
          const other = { ...target, storePath: fixtureState.statePath("alternate.sqlite") };
          await upsertSessionEntryCore(other, { sessionId: target.sessionId, updatedAt: replyTs });
          const alternate =
            "sync" in row ? SessionManager.open(other) : await SessionManager.openAsync(other);
          expect(
            promptCacheKeepWarmState.held.get(key, alternate.getSessionTarget()),
          ).toBeUndefined();
          const foregroundScope = { ...target, storePath: foregroundPath };
          const foreground =
            "sync" in row ? alternate : await SessionManager.openAsync(foregroundScope);
          if ("sync" in row) {
            foreground.setSessionTarget(foregroundScope);
            const held = promptCacheKeepWarmState.held.get(key, foreground.getSessionTarget());
            expect(held).toBeDefined();
            const bounded = SessionManager.openBounded(foregroundScope, {
              maxEvents: 2,
              maxBytes: 4096,
            });
            expect(promptCacheKeepWarmState.held.get(key, bounded.getSessionTarget())).toBe(held);
            expect(promptCacheKeepWarmState.held.get(key, foregroundScope)).toBeUndefined();
          }
          expect(foreground.getLeafId()).toBe(anchorEntryId);
          const model = resolvedTestModel(200_000).model;
          const { createTestSession, createAutoCompactionSettings } =
            await import("./sessions/agent-session-loop-correctness.test-support.js");
          const { createRequestBoundaryCompaction } =
            await import("./embedded-agent-runner/run/request-boundary-compaction.js");
          const { withSessionManagerWrite } =
            await import("./sessions/session-manager-write-admission.js");
          const { session } = await createTestSession({
            model,
            sessionManager: foreground,
            settingsManager: createAutoCompactionSettings({
              keepRecentTokens: 100,
              reserveTokens: 2_000,
            }),
          });
          try {
            now.mockReturnValue(replyTs + 90 * 60_000);
            const send = vi.fn(() => {
              throw new Error("Unexpected cold provider request");
            });
            const compactBeforeRequest = createRequestBoundaryCompaction({
              session,
              contextTokenBudget: 200_000,
              reserveTokens: 2_000,
              timeoutMs: 30_000,
              isToolBoundarySafe: () => true,
              assertActive: () => {},
              onCompacted: () => {},
              withTranscriptWrite: (write) => withSessionManagerWrite(foreground, write),
              postCompaction: {
                agentId: target.agentId,
                sessionKey,
                sessionFile: "",
                config: { agents: { defaults: { compaction: { idle: true } } } },
              },
            });
            const { submitEmbeddedAttemptPrompt } =
              await import("./embedded-agent-runner/run/attempt-prompt-submit.js");
            const { createToolResultPromptProjectionState } =
              await import("./embedded-agent-runner/session-prompt-state.js");
            session.agent.streamFn = send;
            await submitEmbeddedAttemptPrompt({
              attempt: { sessionId: target.sessionId, sessionKey },
              activeSession: session,
              contextTokenBudget: 200_000,
              compactBeforeRequest,
              images: [],
              modelPrompt: "Continue the greeting.",
              transcriptPrompt: "Continue the greeting.",
              onFinalPromptText: () => {},
              persistToolResultProjections: async () => {},
              withTranscriptWrite: (write) => withSessionManagerWrite(foreground, write),
              promptActiveSession: (prompt, options) => session.prompt(prompt, options),
              runtimeOnly: false,
              systemPrompt: "Test session prompt",
              toolResultAggregateMaxChars: 80_000,
              toolResultMaxChars: 80_000,
              toolResultPromptProjectionState: createToolResultPromptProjectionState(),
              trajectoryRecorder: null,
            });
            expect(send).not.toHaveBeenCalled();
            expect(
              foreground.getEntries().findLast((entry) => entry.type === "compaction")?.summary,
            ).toContain("Answer the greeting.");
            expect(forkSpy).toHaveBeenCalledTimes(1);
          } finally {
            session.dispose();
          }
          return;
        }
        const held = promptCacheKeepWarmState.held.get(key, target);
        if (
          row.slot === "summary" &&
          !("late" in row && row.late === "queued") &&
          !("rewrite" in row) &&
          !("optOut" in row) &&
          !("cancel" in row)
        ) {
          if ("retryHit" in row) {
            expect(held?.expiresAt).toBe(
              replyTs + 28 * 60_000 + 1_000 + (row.retryHit ? 10_000 : 0) + 30 * 60_000,
            );
          }
          if ("cacheMiss" in row || "noUsage" in row) {
            expect(held?.expiresAt).toBe(replyTs + 30 * 60_000);
          }
          if ("append" in row) {
            expect(secondAppend).toBeTruthy();
            now.mockReturnValue(replyTs + 35 * 60_000);
            await runPass(new AbortController().signal);
            expect(forkSpy).toHaveBeenCalledTimes(1);
            expect(promptCacheKeepWarmState.held.get(key, target)).toBe(held);
          }
          expect(held?.result.summary).toContain("Answer the greeting.");
          expect(held?.endedAt).toBe(
            "late" in row
              ? lateAt
              : replyTs + 28 * 60_000 + 1_000 + ("retryHit" in row ? 20_000 : 0),
          );
          if ("nativeMemory" in row && !("group" in row)) {
            expect(scheduled).not.toHaveBeenCalled();
            expect(held?.notesDue).toBe(true);
          } else if ("append" in row) {
            expect(scheduled).not.toHaveBeenCalled();
          } else {
            expect(scheduled).toHaveBeenCalledTimes("persists" in row ? 0 : 1);
            expect(maintenanceRequest.mock.calls[0]?.[0]).toMatchObject({
              compactionPending: true,
              followupRun: { run: { provider: "openai", model: "gpt-5.6" } },
            });
          }
        } else if (!("pending" in row && row.pending === "alias") && !("heldOther" in row)) {
          expect(held?.result.summary).toBe("keepsHeld" in row ? "held" : undefined);
          if (row.slot !== "summary") {
            expect(scheduled).not.toHaveBeenCalled();
          }
        }
        if ("rotate" in row) {
          if (!held) {
            throw new Error("Missing prepared summary");
          }
          const manager = await SessionManager.openAsync(held.source);
          pending = held;
          promptCacheKeepWarmState.held.beginAppend(held, {
            itemId: "unresolved-checkpoint",
            before: captureSessionModelContextView(manager),
          });
          const other = {
            ...target,
            sessionId: "other-store",
            storePath: path.join(path.dirname(target.storePath), "other", "sessions.json"),
          };
          const rotated: (typeof target)[] = [];
          for (const binding of [
            other,
            { ...target, sessionId: "second" },
            { ...target, sessionId: "third" },
            { ...target, sessionId: "fourth" },
          ]) {
            const entryId = await seedKeepWarmCandidate({
              ...binding,
              replyTimestamp: replyTs,
              promptTokens: row.promptTokens,
              pings: row.pings,
            });
            await runPass(controller.signal);
            expect(promptCacheKeepWarmState.held.get(key, binding)?.source.entryId).toBe(entryId);
            expect(promptCacheKeepWarmState.held.get(key, target)).toBe(held);
            expect(promptCacheKeepWarmState.held.get(key, other)?.source.sessionId).toBe(
              "other-store",
            );
            for (const previous of rotated) {
              expect(promptCacheKeepWarmState.held.get(key, previous)).toBeUndefined();
            }
            if (binding !== other) {
              rotated.push(binding);
            }
          }
          await manager.reloadPersistedTranscriptAsync();
          expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
          promptCacheKeepWarmState.held.settleAppend(held);
          expect(promptCacheKeepWarmState.held.get(key, target)).toBe(held);
        }
        if ("firstSlot" in row) {
          if (!held) {
            throw new Error("Missing first prepared summary");
          }
          const manager = await SessionManager.openAsync(held.source);
          if (row.firstSlot === "pending") {
            pending = held;
            pending.applicationAttempted = true;
            promptCacheKeepWarmState.held.beginAppend(pending, {
              itemId: "first-checkpoint",
              before: captureSessionModelContextView(manager),
            });
          }
          const operation = held.pendingAppend;
          const secondTarget = {
            ...target,
            storePath: path.join(path.dirname(target.storePath), "other", "sessions.json"),
          };
          const secondAnchor = await seedKeepWarmCandidate({
            ...secondTarget,
            replyTimestamp: replyTs,
            promptTokens: row.promptTokens,
            pings: row.pings,
          });
          await runPass(controller.signal);
          expect(forkSpy).toHaveBeenCalledTimes(2);
          const second = promptCacheKeepWarmState.held.get(key, secondTarget);
          expect(second?.source.entryId).toBe(secondAnchor);
          expect(second?.result.summary).toContain("Answer the greeting.");
          for (const [binding, anchor] of [
            [target, anchorEntryId],
            [secondTarget, secondAnchor],
          ] as const) {
            const stored = await sessionEntryRead.readSessionEntryReadOnlyInWorker(binding);
            expect(stored?.promptCacheKeepWarm).toMatchObject({ pings: 3, anchorEntryId: anchor });
          }
          expect(held.pendingAppend).toBe(operation);
          if (operation) {
            expect(promptCacheKeepWarmState.held.get(key, target)).toBe(held);
            await manager.reloadPersistedTranscriptAsync();
            expect(operation.before.isCurrent(manager)).toBe(true);
            expect(manager.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
            promptCacheKeepWarmState.held.settleAppend(held);
          }
          expect(promptCacheKeepWarmState.held.get(key, target)).toBe(held);
          promptCacheKeepWarmState.held.discard(key, held);
          expect(promptCacheKeepWarmState.held.get(key, target)).toBeUndefined();
          expect(promptCacheKeepWarmState.held.get(key, secondTarget)).toBe(second);
        }
        if (originalManager && pending) {
          expect(promptCacheKeepWarmState.held.get(key, originalManager.getSessionTarget())).toBe(
            pending,
          );
          vi.mocked(runtimeConfig.getRuntimeConfig).mockReturnValue({
            agents: { defaults: { promptCacheKeepWarm: false } },
          });
          await runPass(new AbortController().signal);
          expect(promptCacheKeepWarmState.held.get(key, originalManager.getSessionTarget())).toBe(
            pending,
          );
          if (row.slot === "summary") {
            expect(promptCacheKeepWarmState.held.get(key, target)).toBeUndefined();
          }
        }
        // A read without either option loads everything behind the last compaction.
        expect(
          reads.mock.calls.filter(([, options]) => !options?.limits && !options?.forkRead),
        ).toEqual([]);
        if ("persists" in row) {
          expect(
            (await sessionEntryRead.readSessionEntryReadOnlyInWorker(target))?.idleSummary,
          ).toMatchObject({ notesOwed: true });
          await settleIdleSummaryNotes(key, target);
          const stillHeld = expectDefined(promptCacheKeepWarmState.held.get(key, target), "held");
          const stored = await sessionEntryRead.readSessionEntryReadOnlyInWorker(target);
          expect(stored?.idleSummary?.source.entryId).toBe(stillHeld.source.entryId);
          expect(stored?.idleSummary?.result.summary).toBe(stillHeld.result.summary);
          expect(stored?.idleSummary?.notesOwed).toBe(false);
          // A restart forgets what memory held; the row keeps it.
          promptCacheKeepWarmState.held.clear();
          expect(promptCacheKeepWarmState.held.get(key, target)).toBeUndefined();
          const sessionRow = { agentId: "main", sessionKey, storePath: target.storePath };
          // Another value under the key (a plugin projection from before it was reserved) is
          // never held.
          expect(
            restoreHeldIdleSummary({
              key,
              target,
              entry: { idleSummary: { count: 1 } },
              row: sessionRow,
              config: undefined,
            }),
          ).toBeUndefined();
          // Pre-upgrade checkpoints already included advice from a stale tool list.
          expect(
            restoreHeldIdleSummary({
              key,
              target,
              entry: { idleSummary: { ...stored?.idleSummary, deferredRecovery: undefined } },
              row: sessionRow,
              config: undefined,
            }),
          ).toBeUndefined();
          const fromOlderRelease = restoreHeldIdleSummary({
            key,
            target,
            entry: { idleSummary: { ...stored?.idleSummary, notesOwed: undefined } },
            row: sessionRow,
            config: undefined,
          });
          expect(fromOlderRelease?.notesDue).toBe(true);
          promptCacheKeepWarmState.held.clear();
          const restored = expectDefined(
            restoreHeldIdleSummary({
              key,
              target,
              entry: stored,
              row: sessionRow,
              config: undefined,
            }),
            "restored",
          );
          expect(restored.source.entryId).toBe(stillHeld.source.entryId);
          expect(restored.result.summary).toBe(stillHeld.result.summary);
          expect(restored.notesDue).toBeUndefined();
          expect(promptCacheKeepWarmState.held.get(key, target)).toBe(restored);
          // Compaction turned off while the Gateway runs: the next request drops the held
          // summary and its row.
          const disabled = { agents: { defaults: { compaction: { enabled: false } } } };
          expect(
            restoreHeldIdleSummary({
              key,
              target,
              entry: stored,
              row: sessionRow,
              config: disabled,
            }),
          ).toBeUndefined();
          expect(promptCacheKeepWarmState.held.get(key, target)).toBeUndefined();
          await vi.waitFor(async () =>
            expect(
              (await sessionEntryRead.readSessionEntryReadOnlyInWorker(target))?.idleSummary,
            ).toBeUndefined(),
          );
          // With idle summaries turned off, a request retires a stored one instead of holding it.
          await persistIdleSummary(restored);
          expect(
            (await sessionEntryRead.readSessionEntryReadOnlyInWorker(target))?.idleSummary,
          ).toBeDefined();
          expect(
            restoreHeldIdleSummary({
              key,
              target,
              entry: stored,
              row: sessionRow,
              config: disabled,
            }),
          ).toBeUndefined();
          expect(promptCacheKeepWarmState.held.get(key, target)).toBeUndefined();
          await vi.waitFor(async () =>
            expect(
              (await sessionEntryRead.readSessionEntryReadOnlyInWorker(target))?.idleSummary,
            ).toBeUndefined(),
          );
        }
      } finally {
        if (pending) {
          promptCacheKeepWarmState.held.settleAppend(pending);
        }
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.held.clear();
        promptCacheKeepWarmState.summaries.clear();
        promptCacheKeepWarmState.recoverAtMs = recoverAtMs;
        vi.restoreAllMocks();
      }
    });
  });
});
