import os from "node:os";
import { describe, expect, it, vi } from "vitest";
import * as runtimeConfig from "../config/config.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import * as sessionTargets from "../config/sessions/targets-runtime.js";
import * as hostMemory from "../infra/host-memory.js";
import { resetGatewayWorkAdmission } from "../process/gateway-work-admission.js";
import { makeResponsesModel } from "./openai-transport-stream.test-harness.js";
import { promptCacheKeepWarmState } from "./prompt-cache-keep-warm-candidates.js";
import {
  readObservedPromptCacheTtlMs,
  readStoredPromptCacheKeepWarm,
  resolvePromptCacheKeepWarmMaxPings,
  runPromptCacheKeepWarm,
} from "./prompt-cache-keep-warm.js";
import * as sessionForkRun from "./session-fork-run.js";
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

it.skipIf(Boolean(process.versions.bun))(
  "defers keep-warm session recovery until host memory returns",
  async () => {
    const recovered = promptCacheKeepWarmState.recovered;
    promptCacheKeepWarmState.recovered = false;
    resetGatewayWorkAdmission();
    vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({});
    const targets = vi
      .spyOn(sessionTargets, "resolveAllAgentSessionStoreTargetsAsync")
      .mockResolvedValue([]);
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
    vi.spyOn(os, "totalmem").mockReturnValue(353 * 1024 ** 2);
    const free = vi.spyOn(os, "freemem").mockReturnValue(40 * 1024 ** 2);
    vi.spyOn(Date, "now").mockReturnValue(10_000);
    try {
      const signal = new AbortController().signal;
      await expect(runPromptCacheKeepWarm(signal)).resolves.toBe(70_000);
      expect(targets).not.toHaveBeenCalled();
      expect(promptCacheKeepWarmState.recovered).toBe(false);

      free.mockReturnValue(200 * 1024 ** 2);
      await expect(runPromptCacheKeepWarm(signal)).resolves.toBe(Infinity);
      expect(targets).toHaveBeenCalledOnce();
    } finally {
      promptCacheKeepWarmState.recovered = recovered;
      vi.restoreAllMocks();
      resetGatewayWorkAdmission();
    }
  },
);

describe("keep-warm eligibility and route miss circuit breaker", () => {
  async function seedKeepWarmCandidate(params: {
    storePath: string;
    sessionKey: string;
    sessionId: string;
    promptTokens: number;
    agentHarnessId?: string;
    agentRuntimeOverride?: string;
    fastMode?: "auto";
    replyTimestamp: number;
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
      lastInteractionAt: params.replyTimestamp - 1_000,
      modelProvider: "openai",
      model: "gpt-5.6",
      ...(params.agentHarnessId ? { agentHarnessId: params.agentHarnessId } : {}),
      ...(params.agentRuntimeOverride ? { agentRuntimeOverride: params.agentRuntimeOverride } : {}),
      ...(params.fastMode ? { fastMode: params.fastMode } : {}),
    });
    const manager = SessionManager.open(scope);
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
  }

  it("skips non-embedded runtimes, auto fast mode, and sessions near the compaction threshold", async () => {
    await withSessionState("keep-warm-elig", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      promptCacheKeepWarmState.routeMissStreaks.clear();
      promptCacheKeepWarmState.routeBackoffUntil.clear();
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
        promptCacheKeepWarmState.routeMissStreaks.clear();
        promptCacheKeepWarmState.routeBackoffUntil.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });

  it("pauses a route for 60m after 5 consecutive cold misses", async () => {
    await withSessionState("keep-warm-breaker", async ({ scope, state: fixtureState }) => {
      const recovered = promptCacheKeepWarmState.recovered;
      promptCacheKeepWarmState.recovered = true;
      promptCacheKeepWarmState.candidates.clear();
      promptCacheKeepWarmState.providerBackoffUntil.clear();
      promptCacheKeepWarmState.routeMissStreaks.clear();
      promptCacheKeepWarmState.routeBackoffUntil.clear();
      const replyTs = 1_700_000_000_000;
      const dueNow = replyTs + 28 * 60_000 + 1_000;
      try {
        for (let i = 1; i <= 6; i += 1) {
          await seedKeepWarmCandidate({
            storePath: scope.storePath,
            sessionKey: `agent:main:dashboard:miss-${i}`,
            sessionId: `miss-sid-${i}`,
            promptTokens: 80_000,
            agentHarnessId: "openclaw",
            replyTimestamp: replyTs,
          });
        }

        vi.spyOn(runtimeConfig, "getRuntimeConfig").mockReturnValue({
          agents: { defaults: { model: { primary: "openai/gpt-5.6" } } },
        });
        vi.spyOn(hostMemory, "isMemoryPressureHigh").mockReturnValue(false);
        vi.spyOn(Date, "now").mockReturnValue(dueNow);
        const modelResolver = await import("./embedded-agent-runner/model.js");
        vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue(resolvedTestModel(400_000));
        vi.spyOn(sessionForkRun, "prepareSessionFork").mockResolvedValue({
          workspaceDir: fixtureState.workspaceDir,
        });
        const forkSpy = vi
          .spyOn(sessionForkRun, "runSessionFork")
          .mockImplementation(async (_params, settle) =>
            settle({
              ok: true,
              result: {
                payloads: [],
                meta: {
                  durationMs: 1,
                  agentMeta: {
                    sessionId: "fork",
                    provider: "openai",
                    model: "gpt-5.6",
                    lastCallUsage: { cacheRead: 0, cacheWrite: 80_000, output: 0 },
                  },
                },
              },
            }),
          );

        await runPromptCacheKeepWarm(new AbortController().signal);
        expect(forkSpy).toHaveBeenCalledTimes(5);
        expect(
          promptCacheKeepWarmState.routeBackoffUntil.get("main\u0000\u0000openai/gpt-5.6"),
        ).toBe(dueNow + 60 * 60_000);
      } finally {
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.providerBackoffUntil.clear();
        promptCacheKeepWarmState.routeMissStreaks.clear();
        promptCacheKeepWarmState.routeBackoffUntil.clear();
        promptCacheKeepWarmState.recovered = recovered;
        vi.restoreAllMocks();
      }
    });
  });
});
