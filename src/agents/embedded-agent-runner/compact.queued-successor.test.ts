import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ContextEngine, ContextEngineRuntimeContext } from "../../context-engine/types.js";
import {
  acquireAgentRunPreparedModelRuntimeMock,
  contextEngineCompactMock,
  hookRunner,
  loadCompactHooksHarness,
  maybeCompactAgentHarnessSessionMock,
  resetCompactHooksHarnessMocks,
  resolveContextEngineMock,
} from "./compact.hooks.harness.js";
import type { QueuedCompactionHostOptions } from "./compact.types.js";
import type { AcceptedCompactionSuccessor } from "./compaction-successor.js";

const { compactEmbeddedAgentSession: compact } = await loadCompactHooksHarness({
  durableSession: true,
});
const [
  { incrementCompactionCount },
  {
    loadSessionEntry,
    loadTranscriptEventsSync,
    patchSessionEntryCore,
    replaceSessionEntrySync,
    upsertSessionEntryCore,
  },
  { closeOpenClawAgentDatabasesAsync, closeOpenClawAgentDatabasesForTest },
  { SessionManager: PersistentSessionManager },
  sessionManagerViews,
  safetyTimeout,
  realSafetyTimeout,
  { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot },
  { getSessionControllerOperation },
  { readCompactionAccountingRecorder },
] = await Promise.all([
  import("../../auto-reply/reply/session-updates.js"),
  import("../../config/sessions/session-accessor.js"),
  import("../../state/openclaw-agent-db.js"),
  import("../sessions/session-manager.js"),
  import("../sessions/session-manager-view-types.js"),
  import("./compaction-safety-timeout.js"),
  vi.importActual<typeof import("./compaction-safety-timeout.js")>(
    "./compaction-safety-timeout.js",
  ),
  import("../../config/runtime-snapshot.js"),
  import("../../sessions/session-controller.js"),
  import("./run/compaction-accounting-bridge.js"),
]);

let restoreTranscriptBridge: (() => void) | undefined;
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    restoreTranscriptBridge?.();
    restoreTranscriptBridge = undefined;
    await closeOpenClawAgentDatabasesAsync();
    closeOpenClawAgentDatabasesForTest();
    cleanup();
    clearRuntimeConfigSnapshot();
  }),
);
let workspaceDir: string;
const sessionId = "predecessor";
const sessionKey = "agent:main:queued-successor";
const owner = { sessionId, lifecycleRevision: "lifecycle", activeWriterRunId: "writer" };
const successor = { ...owner, sessionId: "successor", previousSessionId: sessionId };
const hostCommit = { entry: successor, tokensAfter: 40 };
const unchangedMaintenance = () => ({ changed: false, bytesFreed: 0, rewrittenEntries: 0 });
const maintain = vi.fn<NonNullable<ContextEngine["maintain"]>>(async () => unchangedMaintenance());
const target = () => ({
  agentId: "main",
  sessionId,
  sessionKey,
  storePath: join(workspaceDir, "sessions.sqlite"),
});
const latestEntry = () => loadSessionEntry({ ...target(), readConsistency: "latest" });
const entryForWriter = (activeWriterRunId?: string) => ({
  ...owner,
  updatedAt: 1,
  activeWriterRunId,
});
const engine = (ownsCompaction = true) => ({
  info: { id: "test-engine", name: "Test engine", ownsCompaction },
  compact: contextEngineCompactMock,
  maintain,
});
const success = { ok: true, compacted: true };

function expectUnchanged(transcript: unknown[], entry: unknown) {
  expect(loadTranscriptEventsSync(target())).toEqual(transcript);
  expect(latestEntry()).toEqual(entry);
}

function expectPostCompactionCalls(count = 0) {
  for (const effect of [
    maintain,
    hookRunner.runAfterCompaction,
    maybeCompactAgentHarnessSessionMock,
  ]) {
    expect(effect).toHaveBeenCalledTimes(count);
  }
}

async function waitForCheckpoint(checkpoint: Promise<unknown>, pending: Promise<unknown>) {
  await awaitGateBeforeSettlement(
    checkpoint,
    pending,
    "Queued compaction settled before the checkpoint",
  );
}
const compactParams = (abortSignal?: AbortSignal) => ({
  ...target(),
  sessionTarget: target(),
  sessionFile: sessionKey,
  sessionEntry: { ...owner, updatedAt: 1 },
  workspaceDir,
  provider: "codex",
  model: "test-model",
  agentHarnessId: "codex",
  abortSignal,
  enqueue: async <T>(task: () => Promise<T> | T) => await task(),
});
const completed = (resultSessionId = "successor") => ({
  ok: true,
  compacted: true,
  result: { sessionId: resultSessionId, summary: "summary", tokensBefore: 120, tokensAfter: 40 },
});

const backendCompactParams = (abortSignal?: AbortSignal) => ({
  ...compactParams(abortSignal),
  provider: "openai",
  agentHarnessId: "openclaw",
});

function createBackendAppend(firstKeptEntryId: string) {
  const manager = PersistentSessionManager.open(target(), workspaceDir);
  return () => {
    try {
      manager.appendCompaction("backend summary", firstKeptEntryId, 120);
      return { written: true as const };
    } catch (error) {
      return { written: false as const, error };
    }
  };
}

type BackendAppendOutcome = ReturnType<ReturnType<typeof createBackendAppend>>;
type TranscriptRewrite = NonNullable<ContextEngineRuntimeContext["rewriteTranscriptEntries"]>;

async function transcriptFixture() {
  const originalOpenAsync = PersistentSessionManager.openAsync.bind(PersistentSessionManager);
  const openAsync = vi.spyOn(PersistentSessionManager, "openAsync");
  const hooks: { beforeBranchRead?: () => void } = {};
  openAsync.mockImplementation(async (...args) => {
    const manager = await originalOpenAsync(...args);
    const readBranch =
      manager[sessionManagerViews.sessionManagerReadTranscriptBranch].bind(manager);
    vi.spyOn(manager, sessionManagerViews.sessionManagerReadTranscriptBranch).mockImplementation(
      (...branchArgs) => {
        hooks.beforeBranchRead?.();
        return readBranch(...branchArgs);
      },
    );
    return manager;
  });
  restoreTranscriptBridge = () => openAsync.mockRestore();
  const manager = PersistentSessionManager.open(target(), workspaceDir);
  const entryId = manager.appendMessage({
    role: "user",
    content: "original history ".repeat(20),
    timestamp: 1,
  });
  const request: Parameters<TranscriptRewrite>[0] = {
    replacements: [{ entryId, message: { role: "user", content: "rewritten", timestamp: 2 } }],
  };
  return { entryId, request, transcriptBefore: loadTranscriptEventsSync(target()), hooks };
}

function observeHydration() {
  const calls = [
    vi.spyOn(PersistentSessionManager, "openAsync"),
    vi.spyOn(PersistentSessionManager.prototype, "reloadPersistedTranscriptAsync"),
  ];
  onTestFinished(() => calls.forEach((spy) => spy.mockRestore()));
  return (opens: number) => expect(calls.map((spy) => spy.mock.calls.length)).toEqual([opens, 0]);
}

beforeEach(async () => {
  workspaceDir = await realpath(tempDirs.make("openclaw-queued-successor-"));
  resetCompactHooksHarnessMocks(workspaceDir);
  setRuntimeConfigSnapshot({});
  maintain.mockReset();
  hookRunner.hasHooks.mockReturnValue(true);
  resolveContextEngineMock.mockResolvedValue(engine() as never);
  contextEngineCompactMock.mockResolvedValue(completed());
  await upsertSessionEntryCore(target(), { ...owner, updatedAt: 1 });
});

it.each(["compact", "maintain"] as const)(
  "does not dispatch plugin %s after its writer is replaced",
  async (effect) => {
    const pluginStore = ["retained history"];
    const replaceWriter = async () => {
      await patchSessionEntryCore(target(), () => ({ activeWriterRunId: "replacement-writer" }));
      return undefined;
    };
    contextEngineCompactMock.mockImplementationOnce(async () => {
      if (effect === "compact") {
        pluginStore.length = 0;
      }
      return completed(sessionId);
    });
    if (effect === "compact") {
      hookRunner.runBeforeCompaction.mockImplementationOnce(replaceWriter);
    } else {
      maintain.mockImplementationOnce(async () => {
        pluginStore.length = 0;
        return { changed: true, bytesFreed: 1, rewrittenEntries: 1 };
      });
    }

    await compact(
      backendCompactParams(),
      effect === "maintain" ? { onHostCompactionCommitted: replaceWriter } : {},
    ).catch(() => undefined);

    expect(pluginStore).toEqual(["retained history"]);
    expect(loadSessionEntry(target())?.activeWriterRunId).toBe("replacement-writer");
    expect(maintain).not.toHaveBeenCalled();
    if (effect === "compact") {
      expect(contextEngineCompactMock).not.toHaveBeenCalled();
    }
  },
);

it("hydrates post-compaction history only once for a requested rewrite", async () => {
  const { request } = await transcriptFixture();
  const expectHydration = observeHydration();
  contextEngineCompactMock.mockResolvedValueOnce(completed(sessionId));
  maintain.mockImplementationOnce(
    async ({ runtimeContext }) => await runtimeContext!.rewriteTranscriptEntries!(request),
  );
  await expect(compact(compactParams())).resolves.toMatchObject(success);
  expect(maintain).toHaveBeenCalledOnce();
  expectHydration(1);
  expect(loadTranscriptEventsSync(target())).toContainEqual(
    expect.objectContaining({
      type: "message",
      message: { role: "user", content: "rewritten", timestamp: 2 },
    }),
  );
});

it.each([
  { nativePinned: false, observedHarness: "openclaw" },
  { nativePinned: true, observedHarness: "codex" },
])(
  "keeps manual compaction with its transcript owner after authored runtime fallback (nativePinned=$nativePinned, observed=$observedHarness)",
  async ({ nativePinned, observedHarness }) => {
    const [
      { resolveManualCompactionCliTarget },
      registry,
      selection,
      actualSelection,
      { requireActivePluginRegistry },
    ] = await Promise.all([
      import("../session-runtime-compat.js"),
      import("../harness/registry.js"),
      import("../harness/selection.js"),
      vi.importActual<typeof import("../harness/selection.js")>("../harness/selection.js"),
      import("../../plugins/runtime.js"),
    ]);
    const select = vi.mocked(selection.selectAgentHarness);
    const selectPrepared = vi.mocked(selection.selectAgentHarnessForPreparedModelProviders);
    const previousSelect = select.getMockImplementation()!;
    const previousSelectPrepared = selectPrepared.getMockImplementation()!;
    select.mockImplementation(actualSelection.selectAgentHarness);
    selectPrepared.mockImplementation(actualSelection.selectAgentHarnessForPreparedModelProviders);
    registry.registerAgentHarness({
      id: "codex",
      label: "Native compaction owner",
      authBootstrap: "harness",
      supports: (context) =>
        context.modelProvider?.requestTransportOverrides === "present"
          ? {
              supported: false,
              reason: "authored request requires host transport",
              fallbackRuntime: "openclaw",
            }
          : { supported: true },
      runAttempt: vi.fn(),
    });
    const pluginRegistry = requireActivePluginRegistry();
    const previousAcquire = acquireAgentRunPreparedModelRuntimeMock.getMockImplementation()!;
    acquireAgentRunPreparedModelRuntimeMock.mockImplementation(async (input) => {
      const lease = await previousAcquire(input);
      return { ...lease, snapshot: { ...lease.snapshot, pluginRegistry } };
    });
    const provider = {
      api: "openai-responses" as const,
      baseUrl: "https://api.openai.com/v1",
      models: [],
      ...(!nativePinned ? { headers: { "X-Compaction-Fixture": "preserve" } } : {}),
    };
    const config: OpenClawConfig = { models: { providers: { openai: provider } } };
    if (!nativePinned) {
      config.agents = {
        defaults: { models: { "openai/gpt-5.6-luna": { params: { temperature: 0.2 } } } },
      };
    }
    setRuntimeConfigSnapshot(config, config);
    const entry: SessionEntry = {
      ...owner,
      updatedAt: 1,
      modelSelectionLocked: true,
      modelProvider: "openai",
      model: "gpt-5.6-luna",
      agentRuntimeOverride: nativePinned ? "openclaw" : "codex",
      agentHarnessId: observedHarness,
      ...(!nativePinned ? { pluginOwnerId: "model-owner" } : {}),
    };
    try {
      replaceSessionEntrySync(target(), entry);
      contextEngineCompactMock.mockResolvedValueOnce(completed(sessionId));
      const manualTarget = resolveManualCompactionCliTarget({
        provider: "openai",
        entry,
        cfg: config,
      });
      const result = await compact({
        ...compactParams(),
        ...manualTarget,
        provider: "openai",
        model: "gpt-5.6-luna",
        authProfileId: "openai:test",
        authProfileIdSource: "user",
        sessionEntry: { ...entry, pluginOwnerId: nativePinned ? "stale-owner" : undefined },
        agentHarnessId: nativePinned ? "openclaw" : manualTarget.agentHarnessId,
        modelSelectionLocked: true,
        config,
        trigger: "manual",
      });

      expect(result).toMatchObject(
        nativePinned
          ? { ok: false, compacted: false, failure: { reason: "model_selection_locked" } }
          : success,
      );
      expect(contextEngineCompactMock).toHaveBeenCalledTimes(nativePinned ? 0 : 1);
      expect(maybeCompactAgentHarnessSessionMock).toHaveBeenCalledTimes(nativePinned ? 1 : 0);
      if (!nativePinned) {
        expect(contextEngineCompactMock.mock.calls[0]?.[0].runtimeContext).toMatchObject({
          config,
          provider: "openai",
          model: "gpt-5.6-luna",
          agentHarnessId: "openclaw",
          modelSelectionLocked: true,
        });
      }
      expect(loadSessionEntry(target())).toMatchObject({
        sessionId,
        modelSelectionLocked: true,
        agentRuntimeOverride: entry.agentRuntimeOverride,
        agentHarnessId: entry.agentHarnessId,
        ...(!nativePinned ? { pluginOwnerId: "model-owner" } : {}),
      });
    } finally {
      acquireAgentRunPreparedModelRuntimeMock.mockImplementation(previousAcquire);
      registry.clearAgentHarnesses();
      select.mockImplementation(previousSelect);
      selectPrepared.mockImplementation(previousSelectPrepared);
    }
  },
);

it("retains the successor while the entry patch reply is held", async () => {
  const { holdEntryPatchReply } =
    await import("../../config/sessions/session-execution-delivery.test-support.js");
  const reply = await holdEntryPatchReply();
  const controller = new AbortController();
  const onCommitted = vi.fn();
  const pending = compact(
    {
      ...backendCompactParams(controller.signal),
      trigger: "manual",
      compactionDeadlineAt: Date.now() + 60_000,
    },
    { onCommitted },
  );
  try {
    await waitForCheckpoint(reply.entered, pending);
    expect(stopCompactionTurn()).toBe(false);
    expect(onCommitted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: "successor" }),
    );
    controller.abort(new Error("cleanup expired"));
    await expect(pending).resolves.toMatchObject(completed());
  } finally {
    reply.release();
    await pending.catch(() => undefined);
  }
  expect(latestEntry()).toMatchObject(successor);
  expect(onCommitted).toHaveBeenCalledOnce();
});

it("preserves a committed successor when secondary native dispatch never returns", async () => {
  const registry = await import("../harness/registry.js");
  const harness = await import("../harness/compaction.js");
  const actual = await vi.importActual<typeof harness>("../harness/compaction.js");
  const started = createDeferred<AbortSignal | undefined>();
  const selection = await import("../harness/selection.js");
  const fixture = {
    id: "codex",
    label: "Native fixture",
    authBootstrap: "harness" as const,
    nativeModelPolicySupport: "exact" as const,
    conversationToolPolicySupport: "exact" as const,
    supports: () => ({ supported: true as const }),
    runAttempt: vi.fn(),
  };
  registry.registerAgentHarness(fixture, {
    ownerPluginId: "codex",
    nativeCompaction: async (params) => {
      started.resolve(params.abortSignal);
      return new Promise<never>(() => {});
    },
  });
  onTestFinished(() => registry.clearAgentHarnesses());
  const pluginRegistry = (await import("../../plugins/runtime.js")).requireActivePluginRegistry();
  const acquire = acquireAgentRunPreparedModelRuntimeMock.getMockImplementation()!;
  acquireAgentRunPreparedModelRuntimeMock.mockImplementationOnce(async (input) => {
    const lease = await acquire(input);
    return { ...lease, snapshot: { ...lease.snapshot, pluginRegistry } };
  });
  const registered = registry.getRegisteredAgentHarness("codex")!.harness;
  const select = vi.mocked(selection.selectAgentHarness);
  const selectPrepared = vi.mocked(selection.selectAgentHarnessForPreparedModelProviders);
  const previousSelect = select.getMockImplementation()!;
  const previousSelectPrepared = selectPrepared.getMockImplementation()!;
  onTestFinished(() => {
    vi.useRealTimers();
    select.mockImplementation(previousSelect);
    selectPrepared.mockImplementation(previousSelectPrepared);
  });
  select.mockReturnValue(registered);
  selectPrepared.mockReturnValue(registered);
  vi.mocked(harness.maybeCompactAgentHarnessSession).mockImplementationOnce((params, options) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return actual.maybeCompactAgentHarnessSession(params, options);
  });
  const pending = compact({
    ...compactParams(),
    trigger: "manual",
    compactionDeadlineAt: Date.now() + 30_000,
    config: { agents: { defaults: { compaction: { timeoutSeconds: 3 } } } },
  });
  const signal = await awaitGateBeforeSettlement(
    started.promise,
    pending,
    "Secondary dispatch skipped",
  );
  expect(loadSessionEntry(target())).toMatchObject(successor);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(pending).resolves.toMatchObject(success);
  expect(signal?.aborted).toBe(true);
  expect(maybeCompactAgentHarnessSessionMock).toHaveBeenCalledOnce();
  expect(loadSessionEntry(target())).toMatchObject(successor);
});

it.each([false, true])(
  "commits the successor before observers, with caller abort=%s",
  async (abortAfterCommit) => {
    const controller = new AbortController();
    const hostCommitHeld = createDeferred();
    const releaseHostCommit = createDeferred();
    let observerReturned = false;
    const onCommitted = vi.fn((accepted: AcceptedCompactionSuccessor) => {
      expect(loadSessionEntry(target())).toMatchObject(successor);
      expect(accepted.entry).toMatchObject(successor);
      if (abortAfterCommit) {
        controller.abort(new Error("caller closed after commit"));
      }
      observerReturned = true;
    });
    const onHostCompactionCommitted = vi.fn<
      NonNullable<QueuedCompactionHostOptions["onHostCompactionCommitted"]>
    >(async (commit) => {
      expect(observerReturned).toBe(true);
      expect(commit).toMatchObject(hostCommit);
      hostCommitHeld.resolve();
      await releaseHostCommit.promise;
    });
    const pending = compact(compactParams(controller.signal), {
      onCommitted,
      onHostCompactionCommitted,
    });
    try {
      await waitForCheckpoint(hostCommitHeld.promise, pending);
      expect(onHostCompactionCommitted).toHaveBeenCalledOnce();
      expectPostCompactionCalls();
      releaseHostCommit.resolve();

      const result = await pending;
      expect(result).toMatchObject({
        ...success,
        result: { sessionId: "successor", tokensAfter: 40 },
      });
      expect(onCommitted).toHaveBeenCalledOnce();
      expect(onHostCompactionCommitted).toHaveBeenCalledOnce();
      expect(loadSessionEntry(target())).toMatchObject(successor);
      expectPostCompactionCalls(abortAfterCommit ? 0 : 1);
      if (!abortAfterCommit) {
        expect(hookRunner.runAfterCompaction).toHaveBeenCalledWith(
          expect.objectContaining({ previousSessionId: sessionId }),
          expect.objectContaining({ sessionId: "successor" }),
        );
      }
      const engineInput = contextEngineCompactMock.mock.calls[0]?.[0];
      expect(engineInput).toBeDefined();
      expect(engineInput?.runtimeContext).not.toHaveProperty("onCommitted");
      expect(engineInput?.runtimeContext?.sessionEntry).not.toHaveProperty("activeWriterRunId");
    } finally {
      releaseHostCommit.resolve();
      await pending.catch(() => undefined);
    }
  },
);

it.each([
  { name: "same-ID compaction", successorId: sessionId, tokensAfter: 40 },
  { name: "declared but unaccepted successor", successorId: "successor", tokensAfter: undefined },
])("preserves completed $name when the first post-backend gate closes", async (scenario) => {
  const controller = new AbortController();
  let backendCompleted = false;
  contextEngineCompactMock.mockImplementationOnce(async () => {
    backendCompleted = true;
    return completed(scenario.successorId);
  });
  const onCommitted = vi.fn();
  const pending = compact(compactParams(controller.signal), {
    onCommitted,
    assertActive: () => {
      if (backendCompleted) {
        controller.abort(new Error("caller closed after backend completion"));
      }
      controller.signal.throwIfAborted();
    },
  });

  const result = await pending;
  expect(result).toMatchObject(success);
  expect(controller.signal.aborted).toBe(true);
  expect(result.result?.sessionId).toBeUndefined();
  expect(result.result?.sessionFile).toBeUndefined();
  expect(result.result?.tokensAfter).toBe(scenario.tokensAfter);
  expect(onCommitted).not.toHaveBeenCalled();
  expect(loadSessionEntry(target())).toMatchObject(owner);
  expectPostCompactionCalls();

  const count =
    result.ok && result.compacted
      ? await incrementCompactionCount({
          agentId: "main",
          sessionKey,
          storePath: target().storePath,
          sessionStore: { [sessionKey]: { ...owner, updatedAt: 1 } },
          expectedSession: owner,
          tokensAfter: result.result?.tokensAfter,
        })
      : undefined;
  expect(count).toBe(1);
  expect(loadSessionEntry(target())).toMatchObject({ ...owner, compactionCount: 1 });
  expect(loadSessionEntry(target())?.totalTokens).toBe(scenario.tokensAfter);
});

it("rejects an owner changed while compaction awaited", async () => {
  const replacement = { lifecycleRevision: "replacement-lifecycle" };
  contextEngineCompactMock.mockImplementationOnce(async () => {
    await patchSessionEntryCore(target(), () => replacement);
    return completed();
  });
  const onCommitted = vi.fn();

  await expect(compact(compactParams(), { onCommitted })).rejects.toThrow();

  expect(loadSessionEntry(target())).toMatchObject({ ...owner, ...replacement });
  expect(onCommitted).not.toHaveBeenCalled();
  expectPostCompactionCalls();
});

it.each([
  { capturedWriter: "writer", takeover: false },
  { capturedWriter: undefined, takeover: true },
])(
  "binds backend append to the captured writer (captured=$capturedWriter, takeover=$takeover)",
  async ({ capturedWriter, takeover }) => {
    const capturedEntry = entryForWriter(capturedWriter);
    replaceSessionEntrySync(target(), capturedEntry);
    const { entryId, transcriptBefore } = await transcriptFixture();
    const entered = createDeferred();
    const release = createDeferred();
    const observed = createDeferred<BackendAppendOutcome>();
    contextEngineCompactMock.mockImplementationOnce(async () => {
      const append = createBackendAppend(entryId);
      entered.resolve();
      await release.promise;
      const outcome = append();
      observed.resolve(outcome);
      if (!outcome.written) {
        throw outcome.error;
      }
      return completed(sessionId);
    });
    const pending = compact({ ...backendCompactParams(), sessionEntry: capturedEntry }).catch(
      (error: unknown) => error,
    );
    try {
      await waitForCheckpoint(entered.promise, pending);
      if (takeover) {
        replaceSessionEntrySync(target(), {
          ...capturedEntry,
          updatedAt: 2,
          activeWriterRunId: "replacement-writer",
        });
      } else {
        await patchSessionEntryCore(target(), () => ({ label: "renamed while compacting" }));
      }
      const entryBeforeAppend = structuredClone(latestEntry());
      expect(entryBeforeAppend).toBeDefined();
      release.resolve();
      const result = await pending;
      const outcome = await observed.promise;
      const transcriptAfter = loadTranscriptEventsSync(target());
      const after = latestEntry();

      if (takeover) {
        expectUnchanged(transcriptBefore, entryBeforeAppend);
        expect(outcome).toMatchObject({ written: false, error: expect.any(Error) });
        expect(result).toMatchObject({ ok: false, compacted: false });
      } else {
        expect(transcriptAfter.slice(0, transcriptBefore.length)).toEqual(transcriptBefore);
        expect(transcriptAfter).toHaveLength(transcriptBefore.length + 1);
        expect(transcriptAfter.at(-1)).toMatchObject({
          type: "compaction",
          summary: "backend summary",
          firstKeptEntryId: entryId,
          tokensBefore: 120,
        });
        expect(after).toMatchObject({
          ...owner,
          activeWriterRunId: capturedWriter,
          label: "renamed while compacting",
        });
        expect(outcome).toEqual({ written: true });
        expect(result).toMatchObject(success);
      }
      expect(contextEngineCompactMock).toHaveBeenCalledOnce();
      expect(maintain).toHaveBeenCalledTimes(takeover ? 0 : 1);
    } finally {
      release.resolve();
      await pending;
    }
  },
);

it("rejects an inherited backend continuation after the queued owner closes", async () => {
  const { entryId, transcriptBefore } = await transcriptFixture();
  const release = createDeferred();
  let continuation: Promise<BackendAppendOutcome> | undefined;
  contextEngineCompactMock.mockImplementationOnce(async () => {
    const append = createBackendAppend(entryId);
    continuation = (async () => {
      await release.promise;
      return append();
    })();
    return { ok: true, compacted: false };
  });
  const pending = compact(backendCompactParams());
  try {
    await expect(pending).resolves.toMatchObject({ ok: true, compacted: false });
    const retained = expectDefined(continuation, "backend continuation");
    const closedEntry = structuredClone(latestEntry());
    expect(closedEntry).toBeDefined();
    release.resolve();
    const outcome = await retained;

    expectUnchanged(transcriptBefore, closedEntry);
    expect(outcome).toMatchObject({ written: false, error: expect.any(Error) });
    expect(contextEngineCompactMock).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    await pending.catch(() => undefined);
    await continuation;
  }
});

it("fences a synchronous timeout-listener append while the caller remains active", async () => {
  const { entryId, transcriptBefore } = await transcriptFixture();
  const boundedCompact = vi.mocked(safetyTimeout.compactContextEngineWithSafetyTimeout);
  const previousImplementation = expectDefined(
    boundedCompact.getMockImplementation(),
    "safety-timeout mock",
  );
  const caller = new AbortController();
  const backendEntered = createDeferred();
  const releaseBackend = createDeferred();
  const observed = createDeferred<{
    outcome: BackendAppendOutcome;
    callerAborted: boolean;
    queuedSettled: boolean;
  }>();
  let backendSignal: AbortSignal | undefined;
  let backendWork: ReturnType<ContextEngine["compact"]> | undefined;
  let queuedSettled = false;
  resolveContextEngineMock.mockResolvedValueOnce(engine(false));
  contextEngineCompactMock.mockImplementationOnce((backendParams) => {
    const signal = expectDefined(backendParams.abortSignal, "composed backend signal");
    backendSignal = signal;
    const append = createBackendAppend(entryId);
    const onAbort = AsyncLocalStorage.bind(() => {
      observed.resolve({ callerAborted: caller.signal.aborted, queuedSettled, outcome: append() });
    });
    signal.addEventListener("abort", onAbort, { once: true });
    backendWork = (async () => {
      try {
        await releaseBackend.promise;
        return { ok: true, compacted: false };
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    })();
    backendEntered.resolve();
    return backendWork;
  });
  const entryBefore = structuredClone(latestEntry());
  expect(entryBefore).toBeDefined();
  boundedCompact.mockImplementation((ownedCompactor, params, _timeoutMs, signal) =>
    realSafetyTimeout.compactContextEngineWithSafetyTimeout(ownedCompactor, params, 1, signal),
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const pending = compact(backendCompactParams(caller.signal)).finally(() => {
    queuedSettled = true;
  });
  try {
    await waitForCheckpoint(backendEntered.promise, pending);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toMatchObject({ ok: false, compacted: false });
    expect(backendSignal).not.toBe(caller.signal);
    expect(backendSignal?.aborted).toBe(true);
    const observation = await observed.promise;

    expect(observation).toMatchObject({
      callerAborted: false,
      queuedSettled: false,
      outcome: { written: false, error: expect.any(Error) },
    });
    expect(caller.signal.aborted).toBe(false);
    expectUnchanged(transcriptBefore, entryBefore);
    expect(contextEngineCompactMock).toHaveBeenCalledOnce();
    expect(maintain).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    boundedCompact.mockImplementation(previousImplementation);
    releaseBackend.resolve();
    await pending.catch(() => undefined);
    await backendWork;
  }
});

it("does not resolve or adopt successor fields from a failed compaction", async () => {
  contextEngineCompactMock.mockResolvedValueOnce({
    ok: false,
    compacted: true,
    reason: "provider failed",
    result: {
      tokensBefore: 120,
      sessionTarget: { sessionId: "untrusted", sessionKey: "agent:other:other" },
    },
  });

  await expect(compact(compactParams())).resolves.toMatchObject({
    ok: false,
    reason: "provider failed",
  });

  expect(loadSessionEntry(target())).toMatchObject(owner);
  expect(maintain).not.toHaveBeenCalled();
  expect(hookRunner.runAfterCompaction).not.toHaveBeenCalled();
});

it("rejects retained queued maintenance rewrites after normal closure", async () => {
  const { request, transcriptBefore } = await transcriptFixture();
  const expectHydration = observeHydration();
  const retained: { rewrite?: TranscriptRewrite } = {};
  contextEngineCompactMock.mockResolvedValueOnce(completed(sessionId));
  maintain.mockImplementationOnce(async ({ runtimeContext }) => {
    retained.rewrite = runtimeContext?.rewriteTranscriptEntries;
    return unchangedMaintenance();
  });

  await expect(compact(compactParams())).resolves.toMatchObject(success);
  expect(maintain).toHaveBeenCalledOnce();
  expectHydration(0);
  expect(loadTranscriptEventsSync(target())).toEqual(transcriptBefore);
  await expect(expectDefined(retained.rewrite, "retained rewrite")(request)).rejects.toThrow();

  expect(loadTranscriptEventsSync(target())).toEqual(transcriptBefore);
  expect(loadSessionEntry(target())).toMatchObject(owner);
});

it.each([
  { replacementPoint: "before rewrite", capturedWriter: "writer" },
  { replacementPoint: "during branch read", capturedWriter: undefined },
] as const)(
  "fences a queued maintenance writer replacement after acceptance: $replacementPoint (captured=$capturedWriter)",
  async ({ replacementPoint, capturedWriter }) => {
    const capturedEntry = entryForWriter(capturedWriter);
    replaceSessionEntrySync(target(), capturedEntry);
    const { request, transcriptBefore, hooks } = await transcriptFixture();
    const observed: { rewriteRejected?: boolean } = {};
    contextEngineCompactMock.mockResolvedValueOnce(completed(sessionId));
    maintain.mockImplementationOnce(async ({ runtimeContext }) => {
      const rewrite = expectDefined(runtimeContext?.rewriteTranscriptEntries, "active rewrite");
      const replaceWriter = () => {
        replaceSessionEntrySync(target(), {
          ...owner,
          updatedAt: 2,
          activeWriterRunId: "replacement-writer",
        });
      };
      if (replacementPoint === "before rewrite") {
        replaceWriter();
      } else {
        hooks.beforeBranchRead = () => {
          hooks.beforeBranchRead = undefined;
          replaceWriter();
        };
      }
      observed.rewriteRejected = await rewrite(request).then(
        () => false,
        () => true,
      );
      return unchangedMaintenance();
    });

    await compact(
      { ...compactParams(), sessionEntry: capturedEntry },
      {
        assertActive: () => {
          const current = loadSessionEntry(target());
          if (
            current?.sessionId !== owner.sessionId ||
            current.lifecycleRevision !== owner.lifecycleRevision
          ) {
            throw new Error("caller session changed");
          }
        },
      },
    ).catch(() => undefined);

    expect(observed.rewriteRejected).toBe(true);
    expect(loadSessionEntry(target())).toMatchObject({
      ...owner,
      activeWriterRunId: "replacement-writer",
    });
    expect(loadTranscriptEventsSync(target())).toEqual(transcriptBefore);
  },
);

it("preserves a committed maintenance rewrite after cancellation", async () => {
  const { request, transcriptBefore } = await transcriptFixture();
  const controller = new AbortController();
  contextEngineCompactMock.mockResolvedValueOnce(completed(sessionId));
  maintain.mockImplementationOnce(async ({ runtimeContext }) => {
    const rewrite = expectDefined(runtimeContext?.rewriteTranscriptEntries, "active rewrite");
    const result = await rewrite(request);
    controller.abort(new Error("cancel after maintenance rewrite"));
    return result;
  });

  await expect(compact(compactParams(controller.signal))).resolves.toMatchObject({
    ...success,
    result: { tokensAfter: 40 },
  });

  expect(loadTranscriptEventsSync(target())).not.toEqual(transcriptBefore);
  expect(hookRunner.runAfterCompaction).not.toHaveBeenCalled();
  expect(maybeCompactAgentHarnessSessionMock).not.toHaveBeenCalled();
});

const stopCompactionTurn = () => getSessionControllerOperation(sessionKey)?.abortByUser();
const stopped = { ok: true, compacted: false, reason: "Stopped before compaction finished." };

it("keeps a stock compaction compacted when Stop arrives after its transcript commit", async () => {
  contextEngineCompactMock.mockImplementationOnce(async ({ runtimeContext }) => {
    readCompactionAccountingRecorder(runtimeContext)?.recordCompaction?.({
      tokensBefore: 120,
      tokensAfter: 40,
    });
    return completed(sessionId);
  });
  let stopAccepted: boolean | undefined;
  maintain.mockImplementationOnce(async () => {
    stopAccepted = stopCompactionTurn();
    return unchangedMaintenance();
  });

  const result = await compact(
    { ...backendCompactParams(), trigger: "manual" },
    { preparedSession: { sessionTarget: target(), entry: { ...owner, updatedAt: 1 } } as never },
  );

  expect(maintain).toHaveBeenCalledOnce();
  expect(stopAccepted).toBe(false);
  expect(result).toMatchObject(success);
});

it("reports a manual compaction stopped during preparation as stopped, not an error", async () => {
  let stopAccepted: boolean | undefined;
  const result = await compact(
    { ...backendCompactParams(), trigger: "manual" },
    {
      assertActive: () => {
        stopAccepted ??= stopCompactionTurn();
      },
    },
  );

  expect(stopAccepted).toBe(true);
  expect(result).toEqual(stopped);
  expect(contextEngineCompactMock).not.toHaveBeenCalled();
});

it.each([
  ["manual", true],
  ["overflow", false],
  ["budget", false],
] as const)("maps a Stop inside a %s compaction (stopped: %s)", async (trigger, readsStopped) => {
  contextEngineCompactMock.mockImplementationOnce(async ({ abortSignal }) => {
    expect(stopCompactionTurn()).toBe(true);
    throw abortSignal?.reason;
  });

  const result = await compact({ ...backendCompactParams(), trigger });
  if (readsStopped) {
    expect(result).toEqual(stopped);
  } else {
    expect(result).toMatchObject({ ok: false, compacted: false });
    expect(result.reason).not.toBe(stopped.reason);
  }
});
