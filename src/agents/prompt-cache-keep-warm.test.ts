import { symlink } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as runtimeConfig from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../config/sessions/session-message-rewrite.js";
import { captureSessionModelContextView } from "../config/sessions/session-model-context-view.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import * as sessionTargets from "../config/sessions/targets-runtime.js";
import { captureSessionTranscriptTargetBinding } from "../config/sessions/transcript-target-binding.js";
import * as hostMemory from "../infra/host-memory.js";
import * as memoryState from "../plugins/memory-state.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { readObservedPromptCacheTtlMs } from "./embedded-agent-runner/cache-ttl.js";
import { makeResponsesModel } from "./openai-transport-stream.test-harness.js";
import {
  notePromptCacheKeepWarmChange,
  promptCacheKeepWarmState,
  type PromptCacheIdleCompaction,
} from "./prompt-cache-keep-warm-candidates.js";
import {
  readStoredPromptCacheKeepWarm,
  resolvePromptCacheKeepWarmMaxPings,
  runPromptCacheKeepWarm,
} from "./prompt-cache-keep-warm.js";
import * as sessionForkRun from "./session-fork-run.js";
import * as sessionMaintenance from "./session-maintenance/run.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "./sessions/compaction/checkpoint.js";
import { checkpointText } from "./sessions/compaction/checkpoint.test-support.js";
import { AuthStorage, ModelRegistry } from "./sessions/index.js";
import { withSessionState } from "./sessions/session-manager-fixtures.test-support.js";
import { SessionManager } from "./sessions/session-manager.js";
import type { SessionEntry as TranscriptEntry } from "./sessions/session-manager.js";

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
    // A pure read keeps the tier an earlier response proved; a proxy that forces 1h shows here.
    expect(
      readObservedPromptCacheTtlMs([reply({ cacheWrite1h: 10 }), reply({ cacheRead: 90 })], route),
    ).toBe(60 * 60_000);
    // Both tiers in one response: the shorter one expires first.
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
  // Opus 5.5 list prices per million: input 4, cache read 0.2, 5m write 5.
  const opus = { input: 4, cacheRead: 0.2, cacheWrite: 5 };
  it("keeps all pings below half of one cache rewrite", () => {
    expect(resolvePromptCacheKeepWarmMaxPings(opus, 5 * 60_000)).toBe(12);
    // The 1h tier writes at 2x input.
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
    // A wake or cron reply re-anchors: the old prewarm no longer touched this prefix.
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
  const recovered = promptCacheKeepWarmState.recovered;
  promptCacheKeepWarmState.recovered = false;
  resetGatewayWorkAdmission();
  const targets = vi
    .spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync")
    .mockResolvedValue([]);
  vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({});
  vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
  try {
    await expect(runPromptCacheKeepWarm(new AbortController().signal)).resolves.toBe(Infinity);
    expect(targets).toHaveBeenCalledOnce();
    expect(modelRuntime.loaded).toBe(false);
  } finally {
    promptCacheKeepWarmState.recovered = recovered;
    vi.restoreAllMocks();
    resetGatewayWorkAdmission();
  }
});

it("defers keep-warm session recovery until host memory returns", async () => {
  const recovered = promptCacheKeepWarmState.recovered;
  promptCacheKeepWarmState.recovered = false;
  resetGatewayWorkAdmission();
  vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({});
  const targets = vi
    .spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync")
    .mockResolvedValue([]);
  const pressure = vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(true);
  vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    const signal = new AbortController().signal;
    await expect(runPromptCacheKeepWarm(signal)).resolves.toBe(70_000);
    expect(targets).not.toHaveBeenCalled();
    expect(promptCacheKeepWarmState.recovered).toBe(false);

    pressure.mockReturnValue(false);
    await expect(runPromptCacheKeepWarm(signal)).resolves.toBe(Infinity);
    expect(targets).toHaveBeenCalledOnce();
  } finally {
    promptCacheKeepWarmState.recovered = recovered;
    vi.restoreAllMocks();
    resetGatewayWorkAdmission();
  }
});

describe("keep-warm eligibility", () => {
  async function seedKeepWarmCandidate(params: {
    storePath: string;
    sessionKey: string;
    sessionId: string;
    promptTokens: number;
    agentHarnessId?: string;
    agentRuntimeOverride?: string;
    fastMode?: "auto";
    replyTimestamp: number;
    /** Automation started the last turn: the row's last human interaction is an hour older. */
    automation?: true;
    /** Pings an earlier keep-warm series recorded on this idle stretch. */
    pings?: number;
    direct?: true;
  }) {
    const scope = {
      agentId: "main",
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    };
    await upsertSessionEntryCore(scope, {
      sessionId: params.sessionId,
      updatedAt: params.replyTimestamp,
      lastInteractionAt: params.replyTimestamp - (params.automation ? 3_600_000 : 1_000),
      modelProvider: "openai",
      model: "gpt-5.6",
      ...(params.agentHarnessId ? { agentHarnessId: params.agentHarnessId } : {}),
      ...(params.agentRuntimeOverride ? { agentRuntimeOverride: params.agentRuntimeOverride } : {}),
      ...(params.fastMode ? { fastMode: params.fastMode } : {}),
      ...(params.direct ? { chatType: "direct" as const } : {}),
      ...(params.pings
        ? {
            promptCacheKeepWarm: {
              anchorEntryId: "earlier-reply",
              provider: "openai",
              model: "gpt-5.6",
              lastPingAt: params.replyTimestamp - 500,
              pings: params.pings,
            },
          }
        : {}),
    });
    const manager = await SessionManager.openAsync(scope);
    // Earlier turns give an idle summary history to compact before the kept tail.
    for (let turn = 0; turn < 3; turn++) {
      await manager.appendMessageAsync({
        role: "user",
        content: `earlier question ${turn}`,
        timestamp: params.replyTimestamp - 10_000 + turn * 2,
      });
      await manager.appendMessageAsync({
        role: "assistant",
        content: [{ type: "text", text: `earlier answer ${turn}. `.repeat(200) }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-5.6",
        usage: {
          input: 10,
          output: 2,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 12,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: params.replyTimestamp - 10_000 + turn * 2 + 1,
      });
    }
    await manager.appendMessageAsync({
      role: "user",
      content: "hello",
      timestamp: params.replyTimestamp - 2_000,
    });
    await manager.appendMessageAsync({
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-5.6",
      usage: {
        input: 10,
        output: 2,
        cacheRead: params.promptTokens - 10,
        cacheWrite: 0,
        totalTokens: params.promptTokens + 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: params.replyTimestamp,
    });
    promptCacheKeepWarmState.candidates.set(`main\u0000${params.sessionKey}`, {
      agentId: "main",
      sessionKey: params.sessionKey,
      storePath: params.storePath,
      dueAtMs: params.replyTimestamp + 28 * 60_000,
    });
    // The reply a series anchors on.
    return manager.getBranch().at(-1)!.id;
  }

  it("skips non-embedded runtimes, auto fast mode, and sessions near the compaction threshold", async () => {
    await withSessionState("keep-warm-elig", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      const replyTs = 1_700_000_000_000;
      const dueNow = replyTs + 28 * 60_000 + 1_000;
      try {
        await seedKeepWarmCandidate({
          storePath: scope.storePath,
          sessionKey: "agent:main:dashboard:codex-session",
          sessionId: "codex-sid",
          promptTokens: 80_000,
          agentHarnessId: "codex",
          replyTimestamp: replyTs,
        });
        await seedKeepWarmCandidate({
          storePath: scope.storePath,
          sessionKey: "agent:main:dashboard:near-limit-session",
          sessionId: "near-limit-sid",
          promptTokens: 190_000,
          agentHarnessId: "openclaw",
          replyTimestamp: replyTs,
        });
        await seedKeepWarmCandidate({
          storePath: scope.storePath,
          sessionKey: "agent:main:dashboard:auto-fast-session",
          sessionId: "auto-fast-sid",
          promptTokens: 80_000,
          agentHarnessId: "openclaw",
          fastMode: "auto",
          replyTimestamp: replyTs,
        });

        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        vi.spyOn(Date, "now").mockReturnValue(dueNow);
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(200_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
        });
        const forkSpy = vi.spyOn(sessionForkRun, "runSessionFork");

        await runPromptCacheKeepWarm(new AbortController().signal);
        expect(forkSpy).not.toHaveBeenCalled();
        expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      } finally {
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.providerBackoffUntil.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });

  it("pings every due session a serial pass reaches before its cache expires", async () => {
    await withSessionState("keep-warm-serial", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      const replyTs = 1_700_000_000_000;
      const dueNow = replyTs + 28 * 60_000 + 1_000;
      const names = ["one", "two", "three", "four", "five"];
      try {
        for (const name of names) {
          await seedKeepWarmCandidate({
            storePath: scope.storePath,
            sessionKey: `agent:main:dashboard:${name}`,
            sessionId: `${name}-sid`,
            promptTokens: 80_000,
            agentHarnessId: "openclaw",
            replyTimestamp: replyTs,
          });
        }
        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        const now = vi.spyOn(Date, "now").mockReturnValue(dueNow);
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(400_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
        });
        vi.spyOn(sessionForkRun, "readSessionForkPin").mockResolvedValue({
          prefix: "stable system",
          tools: [],
        });
        const sentAt: Record<string, number> = {};
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
          try {
            params.assertCallerCurrent?.();
          } catch (error) {
            return settle({ ok: false, error, cancelled: false });
          }
          sentAt[params.source.sessionKey] = Date.now();
          now.mockReturnValue(Date.now() + 35_000);
          return settle({
            ok: true,
            result: {
              meta: {
                durationMs: 35_000,
                stopReason: "stop",
                finalAssistantMessageRawText: "",
                agentMeta: {
                  sessionId: "fork",
                  provider: "openai",
                  model: "gpt-5.6",
                  usage: { input: 10, cacheRead: 79_990, cacheWrite: 0, output: 5 },
                },
              },
            },
          });
        });

        await runPromptCacheKeepWarm(new AbortController().signal);
        expect(sentAt).toEqual({
          "agent:main:dashboard:one": dueNow,
          "agent:main:dashboard:two": dueNow + 35_000,
          "agent:main:dashboard:three": dueNow + 70_000,
          "agent:main:dashboard:four": dueNow + 105_000,
        });
        expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
        for (const [index, name] of names.entries()) {
          const entry = await readSessionEntryReadOnlyInWorker({
            agentId: "main",
            sessionKey: `agent:main:dashboard:${name}`,
            storePath: scope.storePath,
          });
          expect(entry?.promptCacheExpiresAt).toBe(
            index < 4 ? dueNow + index * 35_000 + 30 * 60_000 : undefined,
          );
        }
      } finally {
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.providerBackoffUntil.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });

  it("skips a prewarm that misses its deadline without pausing the provider", async () => {
    await withSessionState("keep-warm-deadline", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      const replyTs = 1_700_000_000_000;
      try {
        for (const [name, replyTimestamp] of [
          ["late", replyTs],
          ["next", replyTs + 60_000],
        ] as const) {
          await seedKeepWarmCandidate({
            storePath: scope.storePath,
            sessionKey: `agent:main:dashboard:${name}`,
            sessionId: `${name}-sid`,
            promptTokens: 80_000,
            agentHarnessId: "openclaw",
            replyTimestamp,
          });
        }
        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        const now = vi.spyOn(Date, "now").mockReturnValue(replyTs + 30 * 60_000 - 15_000);
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(400_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
        });
        vi.spyOn(sessionForkRun, "readSessionForkPin").mockResolvedValue({
          prefix: "stable system",
          tools: [],
        });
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
          return settle({
            ok: true,
            result: {
              meta: {
                durationMs: 1,
                stopReason: "stop",
                finalAssistantMessageRawText: "",
                agentMeta: {
                  sessionId: "fork",
                  provider: "openai",
                  model: "gpt-5.6",
                  usage: { input: 10, cacheRead: 79_990, cacheWrite: 0, output: 5 },
                },
              },
            },
          });
        });

        await runPromptCacheKeepWarm(new AbortController().signal);
        expect(sent).toEqual(["agent:main:dashboard:next"]);
        expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      } finally {
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.providerBackoffUntil.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });

  it("sends a delayed prewarm but keeps an idle summary on the earlier cutoff", async () => {
    await withSessionState("keep-warm-delayed", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      promptCacheKeepWarmState.held.clear();
      const replyTs = 1_700_000_000_000;
      try {
        for (const [name, pings] of [
          ["ping", 0],
          ["summary", 2],
        ] as const) {
          await seedKeepWarmCandidate({
            storePath: scope.storePath,
            sessionKey: `agent:main:dashboard:${name}`,
            sessionId: `${name}-sid`,
            promptTokens: 160_000,
            agentHarnessId: "openclaw",
            replyTimestamp: replyTs,
            pings,
          });
        }
        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: {
            defaults: {
              model: { primary: "openai/gpt-5.6" },
              compaction: { keepRecentTokens: 100 },
            },
          },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        vi.spyOn(Date, "now").mockReturnValue(replyTs + 30 * 60_000 - 30_000);
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(400_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
        });
        vi.spyOn(sessionForkRun, "readSessionForkPin").mockResolvedValue({
          prefix: "stable system",
          tools: [],
        });
        const sent: string[] = [];
        vi.spyOn(sessionForkRun, "runSessionFork").mockImplementation(async (params, settle) => {
          params.assertCallerCurrent?.();
          sent.push(params.source.sessionKey);
          return settle({
            ok: true,
            result: {
              meta: {
                durationMs: 1,
                stopReason: "stop",
                finalAssistantMessageRawText: params.cachedReply
                  ? checkpointText({ Goal: "Answer the greeting." })
                  : "",
                agentMeta: {
                  sessionId: "fork",
                  provider: "openai",
                  model: "gpt-5.6",
                  usage: { input: 10, cacheRead: 159_990, cacheWrite: 0, output: 5 },
                },
              },
            },
          });
        });

        await runPromptCacheKeepWarm(new AbortController().signal);
        expect(sent).toEqual(["agent:main:dashboard:ping"]);
        expect(promptCacheKeepWarmState.providerBackoffUntil.size).toBe(0);
      } finally {
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.providerBackoffUntil.clear();
        promptCacheKeepWarmState.held.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });

  it.each([
    {
      name: "a replacement transcript while an append is pending",
      pending: "session",
      promptTokens: 160_000,
      pings: 1,
      slot: "ping",
    },
    {
      name: "a replacement store while an append is pending",
      pending: "store",
      promptTokens: 160_000,
      pings: 2,
      slot: "summary",
    },
    {
      name: "the pending transcript through a store alias",
      pending: "alias",
      idleOff: true,
      promptTokens: 160_000,
      pings: 2,
      slot: "none",
    },
    ...(["prepared", "pending"] as const).map((firstSlot) => ({
      name: `two physical stores when the first summary is ${firstSlot}`,
      firstSlot,
      promptTokens: 160_000,
      pings: 2,
      slot: "summary" as const,
    })),
    {
      name: "a generator retired by keep-warm opt-out",
      optOut: true,
      promptTokens: 160_000,
      pings: 2,
      slot: "summary",
    },
    {
      name: "multiple session rotations with an unresolved append",
      rotate: true,
      promptTokens: 160_000,
      pings: 2,
      slot: "summary",
    },
    ...(["database", "locator"] as const).map((receipt) => ({
      name: `a cold foreground alias after a ${receipt} receipt`,
      receipt,
      promptTokens: 160_000,
      pings: 2,
      slot: "summary" as const,
    })),
    {
      name: "a cold foreground alias after synchronous retarget",
      receipt: "database",
      sync: true,
      promptTokens: 160_000,
      pings: 2,
      slot: "summary",
    },
    { name: "a large session after two pings", promptTokens: 160_000, pings: 2, slot: "summary" },
    {
      name: "a large automation session",
      promptTokens: 160_000,
      pings: 2,
      automation: true,
      slot: "summary",
    },
    {
      name: "a large session during its first pings",
      promptTokens: 160_000,
      pings: 1,
      slot: "ping",
    },
    { name: "a smaller session", promptTokens: 100_000, pings: 2, slot: "ping" },
    {
      name: "a smaller automation session",
      promptTokens: 100_000,
      pings: 2,
      automation: true,
      slot: "none",
    },
    { name: "compaction off", promptTokens: 160_000, pings: 2, compactionOff: true, slot: "ping" },
    {
      name: "a direct chat with a native memory provider",
      promptTokens: 160_000,
      pings: 2,
      nativeMemory: true,
      slot: "ping",
    },
    {
      name: "a group chat with a native memory provider",
      promptTokens: 160_000,
      pings: 2,
      nativeMemory: true,
      group: true,
      slot: "summary",
    },
    // Turned off, keep-warm sends today's prewarm series and keeps the interactive gate.
    {
      name: "idle compaction off",
      promptTokens: 160_000,
      pings: 2,
      idleOff: true,
      slot: "ping",
    },
    {
      name: "an automation session with idle compaction off",
      promptTokens: 160_000,
      pings: 2,
      automation: true,
      idleOff: true,
      slot: "none",
    },
    {
      name: "a summary held before idle compaction was turned off",
      promptTokens: 160_000,
      pings: 2,
      idleOff: true,
      heldBefore: true,
      slot: "ping",
    },
    {
      name: "inputs appended through a store alias during generation and validation",
      promptTokens: 160_000,
      pings: 2,
      append: true,
      slot: "summary",
    },
    {
      name: "a validated summary on a cache miss",
      promptTokens: 160_000,
      pings: 2,
      cacheMiss: true,
      slot: "summary",
    },
    {
      name: "a rewrite during generation",
      promptTokens: 160_000,
      pings: 2,
      rewrite: true,
      slot: "summary",
    },
    {
      name: "a cancellation during generation",
      promptTokens: 160_000,
      pings: 2,
      cancel: true,
      slot: "summary",
    },
    {
      name: "a checked summary without usage",
      promptTokens: 160_000,
      pings: 2,
      noUsage: true,
      slot: "summary",
    },
    {
      name: "a regenerated summary hits after a miss",
      promptTokens: 160_000,
      pings: 2,
      retryHit: true,
      slot: "summary",
    },
    {
      name: "a regenerated summary misses after a hit",
      promptTokens: 160_000,
      pings: 2,
      retryHit: false,
      slot: "summary",
    },
    // The cache expires while the summary waits in the runner's queue: nothing is sent.
    {
      name: "a summary queued past expiry",
      promptTokens: 160_000,
      pings: 2,
      late: "queued",
      slot: "summary",
    },
    // A summary whose model call started warm finishes after the expiry margin.
    {
      name: "a summary still generating at expiry",
      promptTokens: 160_000,
      pings: 2,
      late: "generating",
      slot: "summary",
    },
  ] as const)("gives $name its slot: $slot", async (row) => {
    await withSessionState("keep-warm-slot", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      promptCacheKeepWarmState.held.clear();
      const replyTs = 1_700_000_000_000;
      const sessionKey = "agent:main:dashboard:slot-session";
      const target = captureSessionTranscriptTargetBinding({
        ...scope,
        ...("receipt" in row
          ? { storePath: fixtureState.statePath("custom", "sessions.json") }
          : {}),
        sessionKey,
        sessionId: "slot-sid",
      });
      const key = `main\u0000${sessionKey}`;
      let pending: PromptCacheIdleCompaction | undefined;
      let originalManager: SessionManager | undefined;
      try {
        const anchorEntryId = await seedKeepWarmCandidate({
          storePath: target.storePath,
          sessionKey,
          sessionId: "slot-sid",
          promptTokens: row.promptTokens,
          replyTimestamp: replyTs,
          pings: row.pings,
          ...("automation" in row ? { automation: true as const } : {}),
          ...("nativeMemory" in row && !("group" in row) ? { direct: true as const } : {}),
        });
        if ("nativeMemory" in row) {
          vi.spyOn(memoryState, "getMemoryProviderRuntime").mockReturnValue({} as never);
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
        if ("heldBefore" in row) {
          const source = await readActiveTranscriptEntryAnchorAsync({
            ...scope,
            sessionKey,
            sessionId: "slot-sid",
            entryId: anchorEntryId,
          });
          if (!source) {
            throw new Error("Missing original reply");
          }
          promptCacheKeepWarmState.held.prepare(key, target, source.storePath).hold({
            source,
            route: { provider: "openai", model: "gpt-5.6" },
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
            sessionId: row.pending === "session" ? "original" : "slot-sid",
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
                sessionId: "slot-sid",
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
        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: {
            defaults: {
              model: { primary: "openai/gpt-5.6" },
              compaction: {
                keepRecentTokens: 100,
                ...("idleOff" in row ? { idle: false } : {}),
                ...("compactionOff" in row ? { enabled: false } : {}),
              },
            },
          },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        const now = vi.spyOn(Date, "now").mockReturnValue(replyTs + 28 * 60_000 + 1_000);
        const lateAt = replyTs + 3 * 3_600_000;
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(400_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
        });
        vi.spyOn(sessionForkRun, "readSessionForkPin").mockResolvedValue({
          prefix: "stable system",
          tools: [],
        });
        const maintenanceRequest = vi
          .spyOn(sessionMaintenance, "prepareSessionMaintenanceRequest")
          .mockImplementation(async (request) => request as never);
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
              // The runner rechecks the caller at its source fences, including after its queue.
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
                            output: 5,
                          },
                  },
                },
              },
            });
          });

        await runPromptCacheKeepWarm(controller.signal);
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
        if (row.slot === "ping" && !("pending" in row)) {
          expect((await readSessionEntryReadOnlyInWorker(target))?.promptCacheExpiresAt).toBe(
            replyTs + 28 * 60_000 + 1_000 + 30 * 60_000,
          );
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
              transcriptLeafId: foreground.getLeafId(),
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
              replyTs + 28 * 60_000 + 1_000 + (row.retryHit ? 20_000 : 10_000) + 30 * 60_000,
            );
          }
          if ("cacheMiss" in row || "noUsage" in row) {
            expect(held?.expiresAt).toBe(replyTs + 30 * 60_000);
          }
          if ("append" in row) {
            expect(secondAppend).toBeTruthy();
            now.mockReturnValue(replyTs + 35 * 60_000);
            await runPromptCacheKeepWarm(new AbortController().signal);
            expect(forkSpy).toHaveBeenCalledTimes(1);
            expect(promptCacheKeepWarmState.held.get(key, target)).toBe(held);
          }
          expect(held?.result.summary).toContain("Answer the greeting.");
          expect(held?.endedAt).toBe(
            "late" in row
              ? lateAt
              : replyTs + 28 * 60_000 + 1_000 + ("retryHit" in row ? 20_000 : 0),
          );
          if ("append" in row) {
            expect(scheduled).not.toHaveBeenCalled();
          } else {
            expect(scheduled).toHaveBeenCalledTimes(1);
            expect(maintenanceRequest.mock.calls[0]?.[0]).toMatchObject({
              compactionPending: true,
              followupRun: { run: { provider: "openai", model: "gpt-5.6" } },
            });
          }
        } else if (!("pending" in row && row.pending === "alias")) {
          expect(held).toBeUndefined();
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
            await runPromptCacheKeepWarm(controller.signal);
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
          await runPromptCacheKeepWarm(controller.signal);
          expect(forkSpy).toHaveBeenCalledTimes(2);
          const second = promptCacheKeepWarmState.held.get(key, secondTarget);
          expect(second?.source.entryId).toBe(secondAnchor);
          expect(second?.result.summary).toContain("Answer the greeting.");
          for (const [binding, anchor] of [
            [target, anchorEntryId],
            [secondTarget, secondAnchor],
          ] as const) {
            const stored = await readSessionEntryReadOnlyInWorker(binding);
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
          await runPromptCacheKeepWarm(new AbortController().signal);
          expect(promptCacheKeepWarmState.held.get(key, originalManager.getSessionTarget())).toBe(
            pending,
          );
          if (row.slot === "summary") {
            expect(promptCacheKeepWarmState.held.get(key, target)).toBeUndefined();
          }
        }
      } finally {
        if (pending) {
          promptCacheKeepWarmState.held.settleAppend(pending);
        }
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.held.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });
});
