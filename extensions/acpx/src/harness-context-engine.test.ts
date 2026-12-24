import fs from "node:fs/promises";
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
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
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
import { createAcpAgentHarness, createAcpNativeSessionControls } from "./harness.js";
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

    expect(
      decideAcpContextEngineProjection({
        ...base,
        storedBinding: undefined,
        resumedNativeSession: true,
      }),
    ).toEqual({
      shouldRotateSession: false,
      shouldProject: false,
      reason: "resumed-native-session",
    });
    expect(
      decideAcpContextEngineProjection({
        engineId: "per-turn-engine",
        projection: { mode: "per_turn" },
        hasExistingAcpHistory: true,
        resumedNativeSession: true,
      }),
    ).toEqual({
      shouldRotateSession: false,
      shouldProject: false,
      reason: "resumed-native-session",
    });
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

  it.each([
    { label: "resumed", backendSessionId: "native-source" },
    { label: "forked", backendSessionId: "native-fork" },
  ])(
    "preserves explicitly $label native sessions without rotating or projecting OpenClaw history",
    async ({ backendSessionId }) => {
      const agentId = "agent-resume";
      const sessionId = `ce-${backendSessionId}`;
      const sessionKey = `agent:${agentId}:${sessionId}`;
      const storePath = resolveStorePath(undefined, { agentId });
      await fs.writeFile(pathJoin(state.workspaceDir, "AGENTS.md"), "STARTUP_BOOTSTRAP_FILE\n");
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
      await appendSessionTranscriptMessageByIdentity({
        agentId,
        sessionId,
        sessionKey,
        storePath,
        message: {
          role: "user",
          content: "UNRELATED_OPENCLAW_HISTORY",
          timestamp: 1,
          idempotencyKey: "run-0:user",
        },
      });

      const { store, data } = createInMemoryBindingStore();
      const resourceKey = harnessSessionKey(agentId, "acp-opencode", sessionId);
      let currentLastRequestId: string | undefined;
      const sentPrompts: string[] = [];
      const prepareFreshSession = vi.fn(async () => {});
      const runtime = {
        ensureSession: vi.fn(async ({ sessionKey: key }: { sessionKey: string }) => ({
          backend: "acpx",
          runtimeSessionName: key,
          sessionKey: key,
          backendSessionId,
        })),
        getStatus: vi.fn(async () => ({
          sessionOrigin: "resume" as const,
          backendSessionId,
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

      const bootstrapSpy = vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 }));
      const assembleSpy = vi.fn(async () => ({
        messages: [{ role: "user", content: "CE_PROJECTED_HISTORY", timestamp: 1 }],
        estimatedTokens: 80,
        systemPromptAddition: "CE_SYSTEM_GUIDE",
        contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-1" },
      }));
      const contextEngine = {
        info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
        bootstrap: bootstrapSpy,
        ingest: vi.fn(async () => ({ ingested: true })),
        assemble: assembleSpy,
        compact: vi.fn(async () => ({ ok: true, compacted: false })),
      } as unknown as HarnessContextEngine;

      const runResumedTurn = async (prompt: string) => {
        streamMock.consume.mockImplementationOnce(
          async ({ turn }: { turn: { text: string; requestId: string } }) => {
            sentPrompts.push(turn.text);
            currentLastRequestId = turn.requestId;
            return { sawOutput: true, terminalStatus: "completed" as const };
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
        return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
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
      };

      const t1 = await runResumedTurn("First turn on attached native session");
      expect(t1.terminal).toEqual({ kind: "ok" });
      const t2 = await runResumedTurn("Second turn on attached native session");
      expect(t2.terminal).toEqual({ kind: "ok" });

      expect(prepareFreshSession).not.toHaveBeenCalled();
      expect(bootstrapSpy).not.toHaveBeenCalled();
      expect(assembleSpy).not.toHaveBeenCalled();
      expect(data.has(resourceKey)).toBe(false);
      for (const sent of sentPrompts) {
        expect(sent).not.toContain("UNRELATED_OPENCLAW_HISTORY");
        expect(sent).not.toContain("STARTUP_BOOTSTRAP_FILE");
        expect(sent).not.toContain("CE_PROJECTED_HISTORY");
        expect(sent).not.toContain("CE_SYSTEM_GUIDE");
      }
      expect(sentPrompts[0]).toContain("First turn on attached native session");
      expect(sentPrompts[1]).toContain("Second turn on attached native session");
    },
  );

  it("clears stale projection bindings when attaching a native session via controls.bind", async () => {
    const { store, data } = createInMemoryBindingStore();
    const resourceKey = harnessSessionKey("main", "acp-opencode", "sess-bind");
    await store.register(resourceKey, {
      schemaVersion: 1,
      engineId: "lossless-claw",
      mode: "thread_bootstrap",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "old-acp",
      updatedAtMs: 1,
    });
    const controls = createAcpNativeSessionControls({
      agent: "opencode",
      label: "OpenCode",
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { opencode: { command: process.execPath } } },
        runtime: createPluginRuntimeMock({
          state: {
            openKeyedStoreV2: <T>() => store as unknown as PluginStateKeyedStore<T, 2>,
          },
        }),
      }),
      getRuntime: async () =>
        ({
          findSession: async () => undefined,
          ensureSession: async ({ sessionKey }: { sessionKey: string }) => ({
            backend: "acpx",
            runtimeSessionName: sessionKey,
            sessionKey,
            backendSessionId: "native-source",
          }),
          close: async () => {},
        }) as unknown as CompleteAcpRuntime,
    });

    await controls.bind(
      {
        agentId: "main",
        sessionId: "sess-bind",
        sessionKey: "agent:main:sess-bind",
        workspaceDir: state.workspaceDir,
        cwd: state.workspaceDir,
      },
      "native-source",
    );
    expect(data.has(resourceKey)).toBe(false);
  });

  it("invalidates warm bindings on automatic native compaction and re-projects on the next turn", async () => {
    const agentId = "agent-compact";
    const sessionId = "ce-non-owning-compact";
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

    const observedAssembleContexts: Array<Record<string, unknown> | undefined> = [];
    const contextEngine = {
      info: { id: "non-owning-ce", name: "Non-Owning CE", ownsCompaction: false },
      bootstrap: vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 })),
      ingest: vi.fn(async () => ({ ingested: true })),
      assemble: vi.fn(async ({ runtimeContext }: { runtimeContext?: Record<string, unknown> }) => {
        observedAssembleContexts.push(runtimeContext);
        return {
          messages: [{ role: "user", content: "STABLE_PROJECTION_CONTEXT", timestamp: 1 }],
          estimatedTokens: 120,
          systemPromptAddition: "CE_NON_OWNING_GUIDE",
          contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-1" },
        };
      }),
      compact: vi.fn(async () => ({ ok: true, compacted: false })),
    } as unknown as HarnessContextEngine;

    const runTurn = async (params: {
      prompt: string;
      reportHighContextUsage?: boolean;
      expectCompactBeforePrompt?: boolean;
      contextWindowInfo?: { source: "model" | "modelsConfig" | "default"; tokens: number };
      modelContextWindow?: number;
    }) => {
      if (params.expectCompactBeforePrompt) {
        streamMock.consume.mockImplementationOnce(
          async ({ turn }: { turn: { text: string; requestId: string } }) => {
            sentPrompts.push(turn.text);
            currentLastRequestId = turn.requestId;
            return { sawOutput: true, terminalStatus: "completed" as const };
          },
        );
      }
      streamMock.consume.mockImplementationOnce(
        async ({
          turn,
          onEvent,
        }: {
          turn: { text: string; requestId: string };
          onEvent?: (event: { type: "status"; tag?: string; used?: number; size?: number }) => void;
        }) => {
          sentPrompts.push(turn.text);
          if (params.reportHighContextUsage) {
            onEvent?.({ type: "status", tag: "usage_update", used: 120_000, size: 128_000 });
          }
          currentLastRequestId = turn.requestId;
          return { sawOutput: true, terminalStatus: "completed" as const };
        },
      );
      const input = {
        runId: `run-compact-${sentPrompts.length + 1}`,
        agentId,
        config: {},
        sessionId,
        sessionKey,
        sessionFile: pathJoin(state.workspaceDir, `${sessionId}.jsonl`),
        workspaceDir: state.workspaceDir,
        provider: "acp-opencode",
        modelId: "test-model",
        model: {
          id: "test-model",
          api: "acp",
          contextWindow: params.modelContextWindow ?? 128_000,
        },
        modelContextWindow: params.modelContextWindow,
        contextWindowInfo: params.contextWindowInfo,
        contextTokenBudget: 128_000,
        prompt: params.prompt,
        timeoutMs: 30_000,
        suppressNextUserMessagePersistence: true,
        contextEngine,
        hostCapabilities: {
          assertActive: () => {},
          requestApproval: vi.fn(),
          waitForApproval: vi.fn(),
        },
      } as unknown as AgentHarnessAttemptParamsV2;
      return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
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
    };

    // Turn 1: fresh session projects and reports high usage; verified modelContextWindow flows to assemble().
    const t1 = await runTurn({
      prompt: "Turn 1",
      reportHighContextUsage: true,
      contextWindowInfo: { source: "model", tokens: 1_048_576 },
      modelContextWindow: 1_048_576,
    });
    expect(t1.terminal).toEqual({ kind: "ok" });
    expect(observedAssembleContexts[0]?.modelContextWindow).toBe(1_048_576);
    expect(data.get(resourceKey)?.state).toBe("acked");

    // Turn 2: crosses budget -> native /compact runs, then normal prompt overwrites lastRequestId.
    // The warm binding must be invalidated at compaction so Turn 3 rotates and re-projects.
    const t2 = await runTurn({
      prompt: "Turn 2 crossing budget",
      expectCompactBeforePrompt: true,
      contextWindowInfo: { source: "default", tokens: 200_000 },
      modelContextWindow: 200_000,
    });
    expect(t2.terminal).toEqual({ kind: "ok" });
    expect(observedAssembleContexts[1]).not.toHaveProperty("modelContextWindow");
    expect(sentPrompts[1]).toBe("/compact");
    expect(sentPrompts[2]).toContain("Turn 2 crossing budget");
    expect(data.has(resourceKey)).toBe(false);
    expect(prepareFreshSession).toHaveBeenCalledTimes(0);

    // Turn 3: lastRequestId is now the normal Turn 2 prompt, yet missing binding forces rotation + re-projection.
    const t3 = await runTurn({ prompt: "Turn 3 after native compact" });
    expect(t3.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[3]).toContain("STABLE_PROJECTION_CONTEXT");
    expect(sentPrompts[3]).toContain("CE_NON_OWNING_GUIDE");
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "non-owning-ce",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-backend-2",
    });
  });

  it("reports native session context ownership for explicitly resumed sessions and context-engine otherwise", async () => {
    let sessionOrigin: "new" | "resume" | undefined = "resume";
    let hasSession = true;
    const runtime = {
      findSession: vi.fn(async ({ sessionKey }: { sessionKey: string }) =>
        hasSession ? { sessionKey, acpxRecordId: "rec-1" } : undefined,
      ),
      getStatus: vi.fn(async () => ({
        backendSessionId: "native-1",
        ...(sessionOrigin ? { sessionOrigin } : {}),
      })),
    } as unknown as CompleteAcpRuntime;
    const harness = createAcpAgentHarness({
      agent: "opencode",
      label: "OpenCode",
      isEnabled: () => true,
      shutdown: () => {},
      api: {
        config: {},
        pluginConfig: {},
        logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
        runtime: { state: { resolveStateDir: () => "/tmp/test-state" } },
      } as unknown as Parameters<typeof createAcpAgentHarness>[0]["api"],
      getRuntime: async () => runtime,
    });

    await expect(
      harness.resolveSessionContextOwner?.({
        agentId: "main",
        sessionId: "sess-1",
        sessionKey: "agent:main:sess-1",
      }),
    ).resolves.toBe("native");

    sessionOrigin = "new";
    await expect(
      harness.resolveSessionContextOwner?.({
        agentId: "main",
        sessionId: "sess-1",
        sessionKey: "agent:main:sess-1",
      }),
    ).resolves.toBe("context-engine");

    hasSession = false;
    await expect(
      harness.resolveSessionContextOwner?.({
        agentId: "main",
        sessionId: "sess-1",
        sessionKey: "agent:main:sess-1",
      }),
    ).resolves.toBeUndefined();
  });

  it("checks the :contained Antigravity resource for restricted tool surfaces instead of the resumed unrestricted session", async () => {
    const unrestrictedKey = harnessSessionKey("main", "acp-antigravity", "sess-1");
    const containedKey = `${unrestrictedKey}:contained`;
    const sessionState: { containedOrigin?: "new" | "resume" } = {};
    const findSession = vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
      if (sessionKey === unrestrictedKey) {
        return { sessionKey, acpxRecordId: "rec-unrestricted" };
      }
      if (sessionKey === containedKey && sessionState.containedOrigin) {
        return { sessionKey, acpxRecordId: "rec-contained" };
      }
      return undefined;
    });
    const getStatus = vi.fn(async ({ handle }: { handle: { sessionKey: string } }) => ({
      backendSessionId:
        handle.sessionKey === containedKey ? "native-contained" : "native-unrestricted",
      sessionOrigin: handle.sessionKey === containedKey ? sessionState.containedOrigin : "resume",
    }));
    const runtime = {
      findSession,
      getStatus,
    } as unknown as CompleteAcpRuntime;
    const harness = createAcpAgentHarness({
      agent: "antigravity",
      label: "Google Antigravity",
      isEnabled: () => true,
      shutdown: () => {},
      api: {
        config: {},
        pluginConfig: {},
        logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
        runtime: { state: { resolveStateDir: () => "/tmp/test-state" } },
      } as unknown as Parameters<typeof createAcpAgentHarness>[0]["api"],
      getRuntime: async () => runtime,
    });

    await expect(
      harness.resolveSessionContextOwner?.({
        agentId: "main",
        sessionId: "sess-1",
        sessionKey: "agent:main:sess-1",
        nativeToolSurface: "unrestricted",
      }),
    ).resolves.toBe("native");
    expect(findSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionKey: unrestrictedKey }),
    );

    await expect(
      harness.resolveSessionContextOwner?.({
        agentId: "main",
        sessionId: "sess-1",
        sessionKey: "agent:main:sess-1",
        nativeToolSurface: "host-isolated",
      }),
    ).resolves.toBeUndefined();
    expect(findSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionKey: containedKey }),
    );

    sessionState.containedOrigin = "new";
    await expect(
      harness.resolveSessionContextOwner?.({
        agentId: "main",
        sessionId: "sess-1",
        sessionKey: "agent:main:sess-1",
        nativeToolSurface: "unrestricted",
        pluginHarnessToolPolicySafeDeniedTools: ["exec"],
      }),
    ).resolves.toBe("context-engine");
    expect(findSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionKey: containedKey }),
    );
  });

  it("durably invalidates warm projection bindings on spontaneous compaction even when the turn fails", async () => {
    const agentId = "main";
    const sessionId = "sess-spontaneous-compact-fail";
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
    let currentBackendId = "acp-spont-1";
    let currentLastRequestId: string | undefined;
    const sentPrompts: string[] = [];
    const prepareFreshSession = vi.fn(async () => {
      backendSeq += 1;
      currentBackendId = `acp-spont-${backendSeq + 1}`;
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
      })),
      getCapabilities: vi.fn(async () => ({ steer: false })),
      advertisesHttpMcp: vi.fn(async () => false),
      advertisesAntigravity: vi.fn(async () => false),
      advertisesSystemPromptAppend: vi.fn(async () => false),
      setModel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      prepareFreshSession,
    } as unknown as CompleteAcpRuntime;

    const contextEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
      bootstrap: vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 })),
      ingest: vi.fn(async () => ({ ingested: true })),
      assemble: vi.fn(async () => ({
        messages: [{ role: "user", content: "SPONT_PROJECTION_CONTEXT", timestamp: 1 }],
        estimatedTokens: 100,
        systemPromptAddition: "SPONT_CE_GUIDE",
        contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-1" },
      })),
      compact: vi.fn(async () => ({ ok: true, compacted: false })),
    } as unknown as HarnessContextEngine;

    const runTurn = async (prompt: string) => {
      const input = {
        runId: `run-spont-${sentPrompts.length + 1}`,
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
      return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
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
    };

    // Turn 1 establishes an acknowledged warm thread-bootstrap binding.
    streamMock.consume.mockImplementationOnce(
      async ({ turn }: { turn: { text: string; requestId: string } }) => {
        sentPrompts.push(turn.text);
        currentLastRequestId = turn.requestId;
        return { sawOutput: true, terminalStatus: "completed" as const };
      },
    );
    const t1 = await runTurn("Warm setup");
    expect(t1.terminal).toEqual({ kind: "ok" });
    expect(data.get(resourceKey)?.state).toBe("acked");

    // Turn 2 emits a spontaneous compaction completed event, persists an ordinary requestId,
    // and then fails mid-stream before transcript append.
    streamMock.consume.mockImplementationOnce(
      async ({
        turn,
        onEvent,
      }: {
        turn: { text: string; requestId: string };
        onEvent?: (event: {
          type: "status";
          compaction?: { status: "in_progress" | "completed" };
        }) => Promise<void> | void;
      }) => {
        sentPrompts.push(turn.text);
        currentLastRequestId = turn.requestId;
        await onEvent?.({ type: "status", compaction: { status: "completed" } });
        throw new Error("simulated backend failure after spontaneous compaction");
      },
    );
    const t2 = await runTurn("Turn that spontaneously compacts then fails");
    expect(t2.terminal.kind).toBe("failed");
    // The durable binding must already be gone so the next turn cannot accept a warm match.
    expect(data.has(resourceKey)).toBe(false);

    // Turn 3 reconciles the ordinary requestId from Turn 2, sees the deleted binding,
    // and must rotate and re-project.
    streamMock.consume.mockImplementationOnce(
      async ({ turn }: { turn: { text: string; requestId: string } }) => {
        sentPrompts.push(turn.text);
        currentLastRequestId = turn.requestId;
        return { sawOutput: true, terminalStatus: "completed" as const };
      },
    );
    const t3 = await runTurn("Turn after failed spontaneous compaction");
    expect(t3.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[2]).toContain("SPONT_PROJECTION_CONTEXT");
    expect(sentPrompts[2]).toContain("SPONT_CE_GUIDE");
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-spont-2",
    });
  });

  it("invalidates prior projection bindings when native budget compaction runs during a legacy turn", async () => {
    const agentId = "main";
    const sessionId = "sess-legacy-budget-compact";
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
    let currentBackendId = "acp-legacy-1";
    let currentLastRequestId: string | undefined;
    const sentPrompts: string[] = [];
    const prepareFreshSession = vi.fn(async () => {
      backendSeq += 1;
      currentBackendId = `acp-legacy-${backendSeq + 1}`;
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

    const harness = createAcpAgentHarness({
      agent: "opencode",
      label: "OpenCode",
      isEnabled: () => true,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { opencode: { command: process.execPath } } },
        runtime: createPluginRuntimeMock({
          state: {
            openKeyedStoreV2: <T>() => store as unknown as PluginStateKeyedStore<T, 2>,
          },
        }),
      }),
      getRuntime: async () => runtime,
    });

    const owningEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
      bootstrap: vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 })),
      ingest: vi.fn(async () => ({ ingested: true })),
      assemble: vi.fn(async () => ({
        messages: [{ role: "user", content: "LEGACY_REENABLE_CONTEXT", timestamp: 1 }],
        estimatedTokens: 120,
        systemPromptAddition: "LEGACY_REENABLE_GUIDE",
        contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-1" },
      })),
      compact: vi.fn(async () => ({ ok: true, compacted: false })),
    } as unknown as HarnessContextEngine;

    const legacyEngine = {
      info: { id: "legacy", name: "Legacy" },
    } as unknown as HarnessContextEngine;

    const runViaHarness = async (params: {
      prompt: string;
      contextEngine?: HarnessContextEngine;
      reportHighContextUsage?: boolean;
      expectCompactBeforePrompt?: boolean;
    }) => {
      if (params.expectCompactBeforePrompt) {
        streamMock.consume.mockImplementationOnce(
          async ({ turn }: { turn: { text: string; requestId: string } }) => {
            sentPrompts.push(turn.text);
            currentLastRequestId = turn.requestId;
            return { sawOutput: true, terminalStatus: "completed" as const };
          },
        );
      }
      streamMock.consume.mockImplementationOnce(
        async ({
          turn,
          onEvent,
        }: {
          turn: { text: string; requestId: string };
          onEvent?: (event: { type: "status"; tag?: string; used?: number; size?: number }) => void;
        }) => {
          sentPrompts.push(turn.text);
          if (params.reportHighContextUsage) {
            onEvent?.({ type: "status", tag: "usage_update", used: 120_000, size: 128_000 });
          }
          currentLastRequestId = turn.requestId;
          return { sawOutput: true, terminalStatus: "completed" as const };
        },
      );
      const input = {
        runId: `run-legacy-compact-${sentPrompts.length + 1}`,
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
        prompt: params.prompt,
        timeoutMs: 30_000,
        suppressNextUserMessagePersistence: true,
        contextEngine: params.contextEngine,
        hostCapabilities: {
          assertActive: () => {},
          requestApproval: vi.fn(),
          waitForApproval: vi.fn(),
        },
      } as unknown as AgentHarnessAttemptParamsV2;
      return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
        harness.runAttempt(prepared as AgentHarnessAttemptParamsV2),
      );
    };

    // Turn 1: active owning engine establishes an acked thread-bootstrap binding and reports high usage.
    const t1 = await runViaHarness({
      prompt: "Turn 1 active engine",
      contextEngine: owningEngine,
      reportHighContextUsage: true,
    });
    expect(t1.terminal).toEqual({ kind: "ok" });
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-legacy-1",
    });

    // Turn 2: engine switches to legacy and crosses budget -> native /compact runs, then normal prompt overwrites lastRequestId.
    const t2 = await runViaHarness({
      prompt: "Turn 2 legacy crossing budget",
      contextEngine: legacyEngine,
      expectCompactBeforePrompt: true,
    });
    expect(t2.terminal).toEqual({ kind: "ok" });
    expect(sentPrompts[1]).toBe("/compact");
    expect(sentPrompts[2]).toContain("Turn 2 legacy crossing budget");
    expect(data.has(resourceKey)).toBe(false);
    expect(prepareFreshSession).toHaveBeenCalledTimes(0);

    // Turn 3: re-enabling the same engine with the same epoch must rotate and re-project instead of matching warm-ack.
    const t3 = await runViaHarness({
      prompt: "Turn 3 re-enabled engine",
      contextEngine: owningEngine,
    });
    expect(t3.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[3]).toContain("LEGACY_REENABLE_CONTEXT");
    expect(sentPrompts[3]).toContain("LEGACY_REENABLE_GUIDE");
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-legacy-2",
    });
  });

  it("invalidates prior projection bindings on manual pending-success native compaction and preserves no-ops", async () => {
    const agentId = "main";
    const sessionId = "sess-manual-native-compact";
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
    let currentBackendId = "acp-manual-1";
    let currentLastRequestId: string | undefined;
    let availableCommands: Array<{ name: string }> = [{ name: "compact" }];
    const sentPrompts: string[] = [];
    const prepareFreshSession = vi.fn(async () => {
      backendSeq += 1;
      currentBackendId = `acp-manual-${backendSeq + 1}`;
      currentLastRequestId = undefined;
    });
    const runtime = {
      ensureSession: vi.fn(async ({ sessionKey: key }: { sessionKey: string }) => ({
        backend: "acpx",
        runtimeSessionName: key,
        sessionKey: key,
        backendSessionId: currentBackendId,
      })),
      findSession: vi.fn(async ({ sessionKey: key }: { sessionKey: string }) => ({
        backend: "acpx",
        runtimeSessionName: key,
        sessionKey: key,
        backendSessionId: currentBackendId,
      })),
      getStatus: vi.fn(async () => ({
        backendSessionId: currentBackendId,
        lastRequestId: currentLastRequestId,
        availableCommands,
      })),
      getCapabilities: vi.fn(async () => ({ steer: false })),
      advertisesHttpMcp: vi.fn(async () => false),
      advertisesAntigravity: vi.fn(async () => false),
      advertisesSystemPromptAppend: vi.fn(async () => false),
      setModel: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      prepareFreshSession,
    } as unknown as CompleteAcpRuntime;

    const harness = createAcpAgentHarness({
      agent: "opencode",
      label: "OpenCode",
      isEnabled: () => true,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { opencode: { command: process.execPath } } },
        runtime: createPluginRuntimeMock({
          state: {
            openKeyedStoreV2: <T>() => store as unknown as PluginStateKeyedStore<T, 2>,
          },
        }),
      }),
      getRuntime: async () => runtime,
    });

    const owningEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
      bootstrap: vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 })),
      ingest: vi.fn(async () => ({ ingested: true })),
      assemble: vi.fn(async () => ({
        messages: [{ role: "user", content: "MANUAL_COMPACT_REENABLE_CONTEXT", timestamp: 1 }],
        estimatedTokens: 120,
        systemPromptAddition: "MANUAL_COMPACT_REENABLE_GUIDE",
        contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-1" },
      })),
      compact: vi.fn(async () => ({ ok: true, compacted: false })),
    } as unknown as HarnessContextEngine;

    const legacyEngine = {
      info: { id: "legacy", name: "Legacy" },
    } as unknown as HarnessContextEngine;

    const runViaHarness = async (params: {
      prompt: string;
      contextEngine?: HarnessContextEngine;
    }) => {
      streamMock.consume.mockImplementationOnce(
        async ({ turn }: { turn: { text: string; requestId: string } }) => {
          sentPrompts.push(turn.text);
          currentLastRequestId = turn.requestId;
          return { sawOutput: true, terminalStatus: "completed" as const };
        },
      );
      const input = {
        runId: `run-manual-compact-${sentPrompts.length + 1}`,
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
        prompt: params.prompt,
        timeoutMs: 30_000,
        suppressNextUserMessagePersistence: true,
        contextEngine: params.contextEngine,
        hostCapabilities: {
          assertActive: () => {},
          requestApproval: vi.fn(),
          waitForApproval: vi.fn(),
        },
      } as unknown as AgentHarnessAttemptParamsV2;
      return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
        harness.runAttempt(prepared as AgentHarnessAttemptParamsV2),
      );
    };

    const compactInput = {
      agentId,
      sessionId,
      sessionKey,
      sessionFile: pathJoin(state.workspaceDir, `${sessionId}.jsonl`),
      workspaceDir: state.workspaceDir,
      config: {},
      hostCapabilities: { assertActive: () => {} },
    };

    // Turn 1: active owning engine establishes an acked epoch-1 binding.
    const t1 = await runViaHarness({
      prompt: "Turn 1 active engine",
      contextEngine: owningEngine,
    });
    expect(t1.terminal).toEqual({ kind: "ok" });
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-manual-1",
    });

    // No-op 1: no chat history must preserve the existing binding.
    const savedRequestId = currentLastRequestId;
    currentLastRequestId = undefined;
    const noHistoryResult = await harness.compact?.(compactInput as never);
    expect(noHistoryResult).toMatchObject({
      ok: true,
      compacted: false,
      reason: "No chat history to compact.",
    });
    expect(data.has(resourceKey)).toBe(true);
    currentLastRequestId = savedRequestId;

    // No-op 2: unsupported_harness_compaction must preserve the existing binding.
    availableCommands = [];
    const unsupportedResult = await harness.compact?.(compactInput as never);
    expect(unsupportedResult).toMatchObject({
      ok: false,
      compacted: false,
      failure: { reason: "unsupported_harness_compaction" },
    });
    expect(data.has(resourceKey)).toBe(true);
    availableCommands = [{ name: "compact" }];

    // Dispatched manual /compact returns ok:true, compacted:false, compactionKind:"native-harness", pending:true
    // and must invalidate the binding immediately.
    streamMock.consume.mockImplementationOnce(
      async ({ turn }: { turn: { text: string; requestId: string } }) => {
        sentPrompts.push(turn.text);
        currentLastRequestId = turn.requestId;
        return { sawOutput: true, terminalStatus: "completed" as const };
      },
    );
    const manualCompact = await harness.compact?.(compactInput as never);
    expect(manualCompact).toMatchObject({
      ok: true,
      compacted: false,
      compactionKind: "native-harness",
      result: { details: { backend: "acpx", pending: true } },
    });
    expect(sentPrompts[1]).toBe("/compact");
    expect(data.has(resourceKey)).toBe(false);

    // Ordinary legacy turn overwrites the compaction-marked lastRequestId on the unchanged backend session.
    const t2 = await runViaHarness({
      prompt: "Turn 2 ordinary legacy turn",
      contextEngine: legacyEngine,
    });
    expect(t2.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(0);

    // Re-enabling the same engine and epoch must rotate and re-project instead of matching warm-ack.
    const t3 = await runViaHarness({
      prompt: "Turn 3 re-enabled engine",
      contextEngine: owningEngine,
    });
    expect(t3.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[3]).toContain("MANUAL_COMPACT_REENABLE_CONTEXT");
    expect(sentPrompts[3]).toContain("MANUAL_COMPACT_REENABLE_GUIDE");
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-manual-2",
    });
  });

  it("invalidates prior projection bindings when manual native compaction emits compaction update and then fails the stream", async () => {
    const agentId = "main";
    const sessionId = "sess-manual-native-compact-throw";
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
    let currentBackendId = "acp-manual-throw-1";
    let currentLastRequestId: string | undefined;
    const sentPrompts: string[] = [];
    const prepareFreshSession = vi.fn(async () => {
      backendSeq += 1;
      currentBackendId = `acp-manual-throw-${backendSeq + 1}`;
      currentLastRequestId = undefined;
    });
    const runtime = {
      ensureSession: vi.fn(async ({ sessionKey: key }: { sessionKey: string }) => ({
        backend: "acpx",
        runtimeSessionName: key,
        sessionKey: key,
        backendSessionId: currentBackendId,
      })),
      findSession: vi.fn(async ({ sessionKey: key }: { sessionKey: string }) => ({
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

    const harness = createAcpAgentHarness({
      agent: "opencode",
      label: "OpenCode",
      isEnabled: () => true,
      shutdown: () => {},
      api: createTestPluginApi({
        id: "acpx",
        pluginConfig: { agents: { opencode: { command: process.execPath } } },
        runtime: createPluginRuntimeMock({
          state: {
            openKeyedStoreV2: <T>() => store as unknown as PluginStateKeyedStore<T, 2>,
          },
        }),
      }),
      getRuntime: async () => runtime,
    });

    const owningEngine = {
      info: { id: "lossless-claw", name: "Lossless Claw", ownsCompaction: true },
      bootstrap: vi.fn(async () => ({ bootstrapped: true, importedMessages: 0 })),
      ingest: vi.fn(async () => ({ ingested: true })),
      assemble: vi.fn(async () => ({
        messages: [{ role: "user", content: "THROWN_COMPACT_REENABLE_CONTEXT", timestamp: 1 }],
        estimatedTokens: 120,
        systemPromptAddition: "THROWN_COMPACT_REENABLE_GUIDE",
        contextProjection: { mode: "thread_bootstrap" as const, epoch: "epoch-1" },
      })),
      compact: vi.fn(async () => ({ ok: true, compacted: false })),
    } as unknown as HarnessContextEngine;

    const legacyEngine = {
      info: { id: "legacy", name: "Legacy" },
    } as unknown as HarnessContextEngine;

    const runViaHarness = async (params: {
      prompt: string;
      contextEngine?: HarnessContextEngine;
    }) => {
      streamMock.consume.mockImplementationOnce(
        async ({ turn }: { turn: { text: string; requestId: string } }) => {
          sentPrompts.push(turn.text);
          currentLastRequestId = turn.requestId;
          return { sawOutput: true, terminalStatus: "completed" as const };
        },
      );
      const input = {
        runId: `run-manual-compact-throw-${sentPrompts.length + 1}`,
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
        prompt: params.prompt,
        timeoutMs: 30_000,
        suppressNextUserMessagePersistence: true,
        contextEngine: params.contextEngine,
        hostCapabilities: {
          assertActive: () => {},
          requestApproval: vi.fn(),
          waitForApproval: vi.fn(),
        },
      } as unknown as AgentHarnessAttemptParamsV2;
      return await runInHarnessToolAuthorityForTest(input, "acpx", async (prepared) =>
        harness.runAttempt(prepared as AgentHarnessAttemptParamsV2),
      );
    };

    const compactInput = {
      agentId,
      sessionId,
      sessionKey,
      sessionFile: pathJoin(state.workspaceDir, `${sessionId}.jsonl`),
      workspaceDir: state.workspaceDir,
      config: {},
      hostCapabilities: { assertActive: () => {} },
    };

    // Turn 1: active owning engine establishes an acked epoch-1 binding.
    const t1 = await runViaHarness({
      prompt: "Turn 1 active engine",
      contextEngine: owningEngine,
    });
    expect(t1.terminal).toEqual({ kind: "ok" });
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-manual-throw-1",
    });

    // Dispatched manual /compact emits a compaction status update and then fails the stream.
    streamMock.consume.mockImplementationOnce(
      async ({
        turn,
        onEvent,
      }: {
        turn: { text: string; requestId: string };
        onEvent?: (event: Record<string, unknown>) => Promise<void> | void;
      }) => {
        sentPrompts.push(turn.text);
        currentLastRequestId = turn.requestId;
        await onEvent?.({
          type: "status",
          text: "compacted",
          compaction: { status: "completed" },
        });
        throw new Error("ACP turn failed before completion.");
      },
    );
    await expect(harness.compact?.(compactInput as never)).rejects.toThrow(
      "ACP turn failed before completion.",
    );
    expect(sentPrompts[1]).toBe("/compact");
    expect(data.has(resourceKey)).toBe(false);

    // Ordinary legacy turn overwrites the compaction-marked lastRequestId on the unchanged backend session.
    const t2 = await runViaHarness({
      prompt: "Turn 2 ordinary legacy turn",
      contextEngine: legacyEngine,
    });
    expect(t2.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(0);

    // Re-enabling the same engine and epoch must rotate and re-project instead of matching warm-ack.
    const t3 = await runViaHarness({
      prompt: "Turn 3 re-enabled engine",
      contextEngine: owningEngine,
    });
    expect(t3.terminal).toEqual({ kind: "ok" });
    expect(prepareFreshSession).toHaveBeenCalledTimes(1);
    expect(sentPrompts[3]).toContain("THROWN_COMPACT_REENABLE_CONTEXT");
    expect(sentPrompts[3]).toContain("THROWN_COMPACT_REENABLE_GUIDE");
    expect(data.get(resourceKey)).toMatchObject({
      engineId: "lossless-claw",
      epoch: "epoch-1",
      state: "acked",
      acpSessionId: "acp-manual-throw-2",
    });
  });
});

function pathJoin(dir: string, file: string): string {
  return `${dir}/${file}`;
}
