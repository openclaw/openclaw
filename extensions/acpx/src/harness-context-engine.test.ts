import type {
  AgentHarnessAttemptParamsV2,
  AgentMessage,
  HarnessContextEngine,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { resetGlobalHookRunner } from "openclaw/plugin-sdk/hook-runtime";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  createPluginRuntimeMock,
  runInHarnessToolAuthorityForTest,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath, upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSqliteSessionTranscriptEventForTest } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEmptyAcpxKeyedStore } from "./empty-keyed-store.test-support.js";
import { runAcpHarnessAttempt } from "./harness-attempt.js";
import {
  ACP_CONTEXT_ENGINE_HOST_CAPABILITIES,
  decideAcpContextEngineProjection,
  type AcpContextEngineBinding,
} from "./harness-context-engine.js";
import { harnessSessionKey } from "./harness-session-key.js";
import { createAcpAgentHarness } from "./harness.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const streamMock = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock("openclaw/plugin-sdk/acp-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/acp-runtime")>()),
  consumeAcpTurnStream: streamMock.consume,
}));

function createInMemoryBindingStore(): {
  store: PluginStateKeyedStore<AcpContextEngineBinding, 2>;
  data: Map<string, AcpContextEngineBinding>;
} {
  const data = new Map<string, AcpContextEngineBinding>();
  const base = createEmptyAcpxKeyedStore<AcpContextEngineBinding>();
  const store: PluginStateKeyedStore<AcpContextEngineBinding, 2> = {
    ...base,
    lookup: async (key) => data.get(key),
    register: async (key, value) => {
      data.set(key, value);
    },
    delete: async (key) => data.delete(key),
    clear: async () => data.clear(),
  };
  return { store, data };
}

describe("decideAcpContextEngineProjection", () => {
  const acked: AcpContextEngineBinding = {
    schemaVersion: 1,
    engineId: "lossless-claw",
    mode: "thread_bootstrap",
    epoch: "e1",
    fingerprint: "fp1",
    state: "acked",
    acpSessionId: "acp-1",
    updatedAtMs: 1,
  };

  it("covers fresh, warm-ack, rotation triggers, and per-turn modes", () => {
    expect(
      decideAcpContextEngineProjection({
        engineId: "lossless-claw",
        projection: { mode: "thread_bootstrap", epoch: "e1", fingerprint: "fp1" },
        hasExistingAcpHistory: false,
      }),
    ).toEqual({ shouldRotateSession: false, shouldProject: true, reason: "fresh-session" });

    expect(
      decideAcpContextEngineProjection({
        engineId: "lossless-claw",
        projection: { mode: "thread_bootstrap", epoch: "e1", fingerprint: "fp1" },
        storedBinding: acked,
        hasExistingAcpHistory: true,
        acpSessionId: "acp-1",
      }),
    ).toEqual({ shouldRotateSession: false, shouldProject: false, reason: "warm-ack-match" });

    const base = {
      engineId: "lossless-claw",
      projection: { mode: "thread_bootstrap" as const, epoch: "e1", fingerprint: "fp1" },
      storedBinding: acked,
      hasExistingAcpHistory: true,
      acpSessionId: "acp-1",
    };
    const rotateCases: Array<
      [Partial<Parameters<typeof decideAcpContextEngineProjection>[0]>, string]
    > = [
      [
        { projection: { mode: "thread_bootstrap", epoch: "e2", fingerprint: "fp1" } },
        "epoch-changed",
      ],
      [
        { projection: { mode: "thread_bootstrap", epoch: "e1", fingerprint: "fp2" } },
        "fingerprint-changed",
      ],
      [{ storedBinding: { ...acked, state: "pending" } }, "pending-binding"],
      [{ storedBinding: undefined }, "no-binding"],
      [{ engineId: "other-engine" }, "engine-changed"],
      [{ acpSessionId: "acp-2" }, "acp-session-changed"],
      [{ unreconcilableHistory: true }, "unreconcilable-history"],
      [{ nativelyCompacted: true }, "natively-compacted"],
      [{ engineId: "per-turn-engine", projection: { mode: "per_turn" } }, "per-turn-mode"],
    ];
    for (const [overrides, reason] of rotateCases) {
      expect(decideAcpContextEngineProjection({ ...base, ...overrides })).toEqual({
        shouldRotateSession: true,
        shouldProject: true,
        reason,
      });
    }
  });
});

describe("ACP harness context-engine lifecycle", () => {
  let state: OpenClawTestState;

  beforeEach(async () => {
    state = await createOpenClawTestState({ prefix: "acpx-ce-", applyEnv: true });
    resetGlobalHookRunner();
    streamMock.consume.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await state.cleanup();
  });

  it("advertises context-engine capabilities and clears bindings on reset", async () => {
    const { store, data } = createInMemoryBindingStore();
    const baseKey = harnessSessionKey("main", "acp-antigravity", "sess-1");
    const sample: AcpContextEngineBinding = {
      schemaVersion: 1,
      engineId: "lossless-claw",
      mode: "thread_bootstrap",
      epoch: "e1",
      state: "acked",
      updatedAtMs: 1,
    };
    await store.register(baseKey, sample);
    await store.register(`${baseKey}:contained`, sample);

    const prepareFreshSession = vi.fn(async () => {});
    const harness = createAcpAgentHarness({
      agent: "antigravity",
      label: "Antigravity",
      isEnabled: () => true,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        runtime: createPluginRuntimeMock({
          state: {
            openKeyedStoreV2: <T>() => store as unknown as PluginStateKeyedStore<T, 2>,
          },
        }),
      }),
      getRuntime: async () =>
        ({
          findSession: async () => undefined,
          prepareFreshSession,
        }) as unknown as CompleteAcpRuntime,
    });

    expect(harness.contextEngineHostCapabilities).toEqual(ACP_CONTEXT_ENGINE_HOST_CAPABILITIES);
    await harness.reset?.({
      reason: "reset",
      agentId: "main",
      sessionId: "sess-1",
      sessionKey: "agent:main:sess-1",
    });
    expect(data.size).toBe(0);
  });

  it("projects on fresh turn, skips replay on warm match, rotates on epoch change, and leaves pending on cancel", async () => {
    const agentId = "agent-1";
    const sessionId = "ce-session-1";
    const sessionKey = `agent:${agentId}:${sessionId}`;
    const storePath = resolveStorePath(undefined, { agentId });
    await upsertSessionEntry({
      agentId,
      sessionKey,
      storePath,
      entry: { sessionId, updatedAt: 1 },
    });
    await appendSqliteSessionTranscriptEventForTest({
      agentId,
      sessionId,
      sessionKey,
      storePath,
      event: { type: "session", id: sessionId, version: 3, cwd: state.workspaceDir },
    });

    const { store, data } = createInMemoryBindingStore();
    const resourceKey = harnessSessionKey(agentId, "acp-opencode", sessionId);
    let backendSeq = 0;
    let currentBackendId = "acp-backend-1";
    let currentLastRequestId: string | undefined;
    const sentPrompts: string[] = [];
    const prepareFreshSession = vi.fn(async () => {
      backendSeq += 1;
      currentBackendId = `acp-backend-${backendSeq + 1}`;
      currentLastRequestId = undefined;
    });
    const runtime = {
      ensureSession: vi.fn(async ({ sessionKey: key }: { sessionKey: string }) => ({
        backend: "acpx",
        runtimeSessionName: key,
        sessionKey: key,
        backendSessionId: currentBackendId,
      })),
      getStatus: vi.fn(async () => ({
        backendSessionId: currentBackendId,
        lastRequestId: currentLastRequestId,
        availableCommands: [{ name: "compact" }],
      })),
      getCapabilities: vi.fn(async () => ({ steer: false })),
      advertisesHttpMcp: vi.fn(async () => false),
      advertisesAntigravity: vi.fn(async () => false),
      advertisesSystemPromptAppend: vi.fn(async () => false),
      setModel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      prepareFreshSession,
    } as unknown as CompleteAcpRuntime;

    let currentEpoch = "epoch-1";
    let assembledHistory: AgentMessage[] = [
      { role: "user", content: "SUMMARY_E1_CONTEXT", timestamp: 1 },
    ];
    const bootstrapSpy = vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 }));
    const contextEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
      bootstrap: bootstrapSpy,
      ingest: vi.fn(async () => ({ ingested: true })),
      assemble: vi.fn(async () => ({
        messages: assembledHistory,
        estimatedTokens: 120,
        systemPromptAddition: "CE_SYSTEM_GUIDE",
        contextProjection: { mode: "thread_bootstrap" as const, epoch: currentEpoch },
      })),
      compact: vi.fn(async () => ({ ok: true, compacted: false })),
    } as unknown as HarnessContextEngine;

    const runTurn = async (
      prompt: string,
      terminalStatus: "completed" | "cancelled" = "completed",
      reportHighContextUsage = false,
    ) => {
      let stateDuringStream: AcpContextEngineBinding["state"] | undefined;
      streamMock.consume.mockImplementationOnce(
        async ({
          turn,
          onEvent,
        }: {
          turn: { text: string; requestId: string };
          onEvent?: (event: { type: "status"; tag?: string; used?: number; size?: number }) => void;
        }) => {
          sentPrompts.push(turn.text);
          stateDuringStream = data.get(resourceKey)?.state;
          if (reportHighContextUsage) {
            onEvent?.({ type: "status", tag: "usage_update", used: 120_000, size: 128_000 });
          }
          currentLastRequestId = turn.requestId;
          return { sawOutput: true, terminalStatus };
        },
      );
      const input = {
        runId: `run-${sentPrompts.length + 1}`,
        agentId,
        config: {},
        sessionId,
        sessionKey,
        sessionFile: pathJoin(state.workspaceDir, `${sessionId}.jsonl`),
        workspaceDir: state.workspaceDir,
        provider: "acp-opencode",
        modelId: "test-model",
        model: { id: "test-model", api: "acp", contextWindow: 128_000 },
        contextTokenBudget: 128_000,
        prompt,
        timeoutMs: 30_000,
        suppressNextUserMessagePersistence: true,
        contextEngine,
        hostCapabilities: {
          assertActive: () => {},
          requestApproval: vi.fn(),
          waitForApproval: vi.fn(),
        },
      } as unknown as AgentHarnessAttemptParamsV2;
      const result = await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
        runAcpHarnessAttempt({
          input: prepared as AgentHarnessAttemptParamsV2,
          runtime,
          agent: "opencode",
          harnessId: "acp-opencode",
          label: "OpenCode",
          command: [process.execPath],
          generationSignal: new AbortController().signal,
          contextEngineBindings: store,
        }),
      );
      return { result, stateDuringStream };
    };

    // Turn 1: fresh session projects assembled context + system prompt addition, pending -> acked.
    const t1 = await runTurn("Turn 1 question", "completed", true);
    expect(t1.result.terminal).toEqual({ kind: "ok" });
    expect(t1.stateDuringStream).toBe("pending");
    expect(bootstrapSpy).toHaveBeenCalledTimes(1);
    expect(prepareFreshSession).toHaveBeenCalledTimes(0);
    expect(sentPrompts[0]).toContain("CE_SYSTEM_GUIDE");
    expect(sentPrompts[0]).toContain("SUMMARY_E1_CONTEXT");
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-backend-1",
    });

    // Turn 2: warm-ack match skips rotation, skips replay/guide duplication, suppresses native /compact.
    const t2 = await runTurn("Turn 2 question");
    expect(t2.result.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(0);
    expect(streamMock.consume).toHaveBeenCalledTimes(2);
    expect(sentPrompts[1]).not.toContain("/compact");
    expect(sentPrompts[1]).not.toContain("SUMMARY_E1_CONTEXT");
    expect(sentPrompts[1]).not.toContain("CE_SYSTEM_GUIDE");
    expect(sentPrompts[1]).toContain("Turn 2 question");

    // Turn 3: compaction epoch changes -> rotates session, projects new summary, cancelled leaves pending.
    currentEpoch = "epoch-2";
    assembledHistory = [{ role: "user", content: "COMPACTED_E2_SUMMARY", timestamp: 20 }];
    const t3 = await runTurn("Turn 3 question", "cancelled");
    expect(t3.result.terminal.kind).toBe("aborted");
    expect(prepareFreshSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[2]).toContain("COMPACTED_E2_SUMMARY");
    expect(sentPrompts[2]).toContain("CE_SYSTEM_GUIDE");
    expect(data.get(resourceKey)).toMatchObject({
      epoch: "epoch-2",
      state: "pending",
      acpSessionId: "acp-backend-2",
    });

    // Turn 4: previous pending binding forces clean rotation + re-projection and acks on success.
    const t4 = await runTurn("Turn 4 question");
    expect(t4.result.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(2);
    expect(sentPrompts[3]).toContain("COMPACTED_E2_SUMMARY");
    expect(data.get(resourceKey)).toMatchObject({
      epoch: "epoch-2",
      state: "acked",
      acpSessionId: "acp-backend-3",
    });
  });
});

function pathJoin(dir: string, file: string): string {
  return `${dir}/${file}`;
}
