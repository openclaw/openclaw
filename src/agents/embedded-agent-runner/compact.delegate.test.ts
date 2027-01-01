import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type * as ConfigRuntime from "../../config/runtime-snapshot.js";
import type { ContextEngine } from "../../context-engine/types.js";
import { createEnteredGate } from "../entered-gate.test-support.js";
import { testModel } from "../sessions/agent-session-loop-correctness.test-support.js";
import { createDelegateCompactionFixture } from "./compact.delegate.test-support.js";
import {
  applyExtraParamsToAgentMock,
  hookRunner,
  limitHistoryTurnsMock,
  loadCompactHooksHarness,
  resetCompactHooksHarnessMocks,
  resolveContextEngineMock,
  resolveModelMock,
  triggerInternalHookMock,
} from "./compact.hooks.harness.js";
import { registerNativeCompactionPolicyTests } from "./compact.native-policy.test-support.js";
import type * as CompactionHooks from "./compaction-hooks.js";
import type { PreparedCompactionSession } from "./run/compaction-accounting-bridge.js";

let delegate: typeof import("../../context-engine/delegate.js").delegateCompactionToRuntime;
let compactQueued: Awaited<
  ReturnType<typeof loadCompactHooksHarness>
>["compactEmbeddedAgentSession"];
let sessions: typeof import("../sessions/index.js");
let accessor: typeof import("../../config/sessions/session-accessor.js");
let databases: typeof import("../../state/openclaw-agent-db.js");
let streamResolution: typeof import("./stream-resolution.js");
let accounting: typeof import("./run/compaction-accounting-bridge.js");
let compactionHooks: typeof CompactionHooks;
let configRuntime: typeof ConfigRuntime;
let requestBudgets: typeof import("../sessions/compaction/request-budget.js");
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await databases.closeOpenClawAgentDatabasesAsync();
    databases.closeOpenClawAgentDatabasesForTest();
    configRuntime.clearRuntimeConfigSnapshot();
    cleanup();
  }),
);
let workspaceDir: string;
const model = {
  ...testModel,
  id: "compaction-fixture",
  provider: "openai",
  baseUrl: "https://api.openai.com/v1",
  contextWindow: 128_000,
  maxTokens: 1_024,
};

beforeAll(async () => {
  ({ compactEmbeddedAgentSession: compactQueued } = await loadCompactHooksHarness({
    durableSession: true,
  }));
  [
    { delegateCompactionToRuntime: delegate },
    sessions,
    accessor,
    databases,
    streamResolution,
    accounting,
    compactionHooks,
    configRuntime,
    requestBudgets,
  ] = await Promise.all([
    import("../../context-engine/delegate.js"),
    import("../sessions/index.js"),
    import("../../config/sessions/session-accessor.js"),
    import("../../state/openclaw-agent-db.js"),
    import("./stream-resolution.js"),
    import("./run/compaction-accounting-bridge.js"),
    import("./compaction-hooks.js"),
    import("../../config/runtime-snapshot.js"),
    import("../sessions/compaction/request-budget.js"),
  ]);
});

beforeEach(async () => {
  workspaceDir = tempDirs.make("openclaw-compaction-delegate-");
  resetCompactHooksHarnessMocks(workspaceDir);
  const actualScope =
    await vi.importActual<typeof import("../agent-scope.js")>("../agent-scope.js");
  const scope = await import("../agent-scope.js");
  vi.mocked(scope.listAgentEntries).mockImplementation(actualScope.listAgentEntries);
  vi.mocked(scope.listAgentEntriesWithSource).mockImplementation(
    actualScope.listAgentEntriesWithSource,
  );
  vi.mocked(scope.resolveSessionAgentId).mockImplementation(actualScope.resolveSessionAgentId);
  vi.mocked(scope.resolveSessionAgentIds).mockImplementation(actualScope.resolveSessionAgentIds);
  limitHistoryTurnsMock.mockImplementation((messages) => messages);
  hookRunner.hasHooks.mockImplementation(
    (name) => name === "before_compaction" || name === "after_compaction",
  );
});

function createFixture(options: Parameters<typeof createDelegateCompactionFixture>[1] = {}) {
  return createDelegateCompactionFixture(
    {
      workspaceDir,
      sessions,
      accessor,
      model,
      resolveModelMock,
      streamResolution,
      applyExtraParamsToAgentMock,
      configRuntime,
      accounting,
    },
    options,
  );
}

describe("direct compactor through the context-engine delegate", () => {
  registerNativeCompactionPolicyTests({
    createFixture: () => createFixture(),
    runtime: () => ({ sessions, accessor, workspaceDir, accounting, delegate, requestBudgets }),
  });

  it.each([undefined, 32_000])("bounds native seed and keeps the user (cap %s)", async (cap) => {
    const { bindBoundedSeed } = await import("../harness/host-seed.js");
    const { createUserTurnTranscriptRecorder } =
      await import("../../sessions/user-turn-transcript.js");
    const { target, stream } = await createFixture({ liveOutputChars: cap ? 60_000 : 12_000 });
    const recorder = createUserTurnTranscriptRecorder({
      message: { role: "user", content: "Continue.", timestamp: 2, idempotencyKey: "seed:pending" },
      target: { ...target, sessionEntry: accessor.loadSessionEntry(target), cwd: workspaceDir },
    });
    await recorder.persistApproved();
    const host = bindBoundedSeed(
      {
        sessionTarget: target,
        workspaceDir,
        provider: model.provider,
        modelId: model.id,
        contextTokenBudget: cap,
        userTurnTranscriptRecorder: recorder,
        config: {
          agents: {
            defaults: {
              compaction: {
                maxActiveTranscriptBytes: "2mb",
                keepRecentTokens: 1,
                postIndexSync: "off",
              },
            },
          },
        },
      },
      () => {},
      async (run) => run(),
    );
    const seed = await host?.prepareBoundedSeed?.({ tokenBudget: 2_002, assertCurrent: () => {} });
    if (cap === undefined) {
      expect(JSON.stringify(stream.mock.calls[0]?.[1].messages)).toContain(
        "Review the deployment checklist.",
      );
    } else {
      const { createFreshLlmBoundaryTokenEstimator } =
        await import("../sessions/context-token-pressure.js");
      expect(stream).toHaveBeenCalled();
      for (const [, context, options] of stream.mock.calls) {
        const estimate = createFreshLlmBoundaryTokenEstimator({
          systemPrompt: context.systemPrompt,
          tools: context.tools,
        });
        expect(
          estimate({ messages: context.messages, prompt: "" }) +
            (options?.maxTokens ?? model.maxTokens),
        ).toBeLessThanOrEqual(cap);
      }
    }
    expect(Buffer.byteLength(JSON.stringify(seed))).toBeLessThanOrEqual(2_002 * 4);
    expect(seed).toContainEqual(expect.objectContaining({ role: "compactionSummary" }));
    const restored = await sessions.SessionManager.openAsync(target, workspaceDir);
    expect(restored.getBranch()).toContainEqual(
      expect.objectContaining({
        id: recorder.getAdmissionReceipt()?.entryId,
        message: expect.objectContaining({ role: "user", content: "Continue." }),
      }),
    );
  });

  it.each([false, true])(
    "runs one queued delegated lifecycle (ownsCompaction=%s)",
    async (ownsCompaction) => {
      const fixture = await createFixture();
      const backend = vi.fn<ContextEngine["compact"]>(delegate);
      const info = {
        id: "fixture",
        name: "Compaction fixture",
        ownsCompaction,
      } satisfies ContextEngine["info"];
      resolveContextEngineMock.mockResolvedValueOnce({ info, compact: backend });
      const effects = vi.spyOn(compactionHooks, "runPostCompactionSideEffects");
      try {
        const result = await compactQueued(fixture.queuedParams);
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, compacted: true });
        expect(backend).toHaveBeenCalledOnce();
        expect.soft(hookRunner.runBeforeCompaction).toHaveBeenCalledOnce();
        expect.soft(hookRunner.runAfterCompaction).toHaveBeenCalledOnce();
        expect.soft(effects).toHaveBeenCalledOnce();
        expect(triggerInternalHookMock.mock.calls.map(([event]) => event)).toEqual([
          expect.objectContaining({ action: "compact:before" }),
          expect.objectContaining({ action: "compact:after" }),
        ]);
        const manager = sessions.SessionManager.open(fixture.target);
        expect(manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
        for (const entry of fixture.originalEntries) {
          expect(manager.getEntries()).toContainEqual(entry);
        }
        expect(sessions.SessionManager.open(fixture.decoy).buildSessionContext().messages).toEqual([
          { role: "user", content: "Unrelated store history", timestamp: 1 },
        ]);
      } finally {
        effects.mockRestore();
      }
    },
  );

  it.each(["abort", "owner-replaced"] as const)(
    "discards a hydrated compaction transcript after %s before publication",
    async (transition) => {
      const fixture = await createFixture();
      const { historyLane } =
        await import("../../config/sessions/session-transcript-worker-resources.js");
      const { withSessionTranscriptWriteAssertion } =
        await import("../../config/sessions/transcript-write-context.js");
      const hydrationGate = createEnteredGate();
      const controller = new AbortController();
      let current = true;
      const reason = new Error("compaction preparation no longer current");
      const run = historyLane.pool.run.bind(historyLane.pool);
      const read = vi.spyOn(historyLane.pool, "run").mockImplementation((input, options) => {
        let hydration = false;
        return run(async () => {
          const request = typeof input === "function" ? await input() : input;
          hydration = request.kind === "transcript-hydration";
          return request;
        }, options).then(async (snapshot) => {
          if (hydration) {
            read.mockRestore();
            await hydrationGate.wait();
          }
          return snapshot;
        });
      });
      const pending = withSessionTranscriptWriteAssertion(
        fixture.target,
        () => {
          if (!current) {
            throw reason;
          }
        },
        () =>
          delegate({
            ...fixture.delegateParams,
            abortSignal: controller.signal,
          }),
      );
      try {
        await awaitGateBeforeSettlement(
          hydrationGate.entered,
          pending,
          "Compaction completed before the native hydration reply",
        );
        if (transition === "abort") {
          controller.abort(reason);
        } else {
          current = false;
        }
        hydrationGate.release();
        expect(await pending).toMatchObject({ ok: false, compacted: false });
        expect(fixture.stream).not.toHaveBeenCalled();
        expect(hookRunner.runBeforeCompaction).not.toHaveBeenCalled();
        expect(hookRunner.runAfterCompaction).not.toHaveBeenCalled();
        expect(fixture.recordCompaction).not.toHaveBeenCalled();
        await databases.closeOpenClawAgentDatabasesAsync();
        databases.closeOpenClawAgentDatabasesForTest();
        expect(sessions.SessionManager.open(fixture.target).getEntries()).toEqual(
          fixture.originalEntries,
        );
      } finally {
        hydrationGate.release();
        read.mockRestore();
        await pending.catch(() => undefined);
      }
    },
  );

  it.each(["manual", "budget"] as const)(
    "compacts complete current context through %s without sending archived history",
    async (trigger) => {
      const marker = "Earlier work: the first rollout plan was approved and shipped.";
      const previousSummary = `${marker} ${"Detail. ".repeat(400)}`;
      const fixture = await createFixture({
        archivedTurns: 40,
        previousSummary,
        liveOutputChars: 20_000,
      });
      await accessor.upsertSessionEntryCore(fixture.target, { contextTokens: 32_000 });
      resolveContextEngineMock.mockResolvedValueOnce({
        info: { ownsCompaction: false },
        compact: vi.fn<ContextEngine["compact"]>(delegate),
      });
      let preparedSession: PreparedCompactionSession | undefined;
      if (trigger === "manual") {
        const { prepareGatewaySessionCompaction } =
          await import("../../gateway/server-methods/sessions-compaction-runner.js");
        const entry = accessor.loadSessionEntry(fixture.target);
        if (!entry) {
          throw new Error("expected the compaction fixture session");
        }
        const prepared = await prepareGatewaySessionCompaction({
          agentId: fixture.target.agentId,
          cfg: fixture.runtimeContext.config,
          entry,
          sessionId: fixture.target.sessionId,
          sessionKey: fixture.target.sessionKey,
          sessionStoreKey: fixture.target.sessionKey,
          storePath: fixture.target.storePath,
        });
        preparedSession = prepared.preparedSession;
        expect(preparedSession?.sessionTarget).toEqual(fixture.target);
        expect(preparedSession).not.toHaveProperty("sessionManager");
      }
      const result = await compactQueued(
        { ...fixture.queuedParams, trigger, contextTokenBudget: 32_000 },
        preparedSession ? { preparedSession } : undefined,
      );
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, compacted: true });
      const requests = fixture.stream.mock.calls.map((call) => JSON.stringify(call[1]));
      expect(requests.some((request) => request.includes(marker))).toBe(true);
      expect(requests.join("\n")).not.toContain("Archived request");
      const manager = sessions.SessionManager.open(fixture.target);
      expect(manager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(2);
      for (const entry of fixture.originalEntries) {
        expect(manager.getEntries()).toContainEqual(entry);
      }
    },
  );

  it("rejects contradictory physical identity without touching either durable transcript", async () => {
    const fixture = await createFixture();
    await expect(
      delegate({
        sessionId: "contradictory-session",
        sessionKey: fixture.target.sessionKey,
        sessionTarget: fixture.target,
        runtimeContext: fixture.runtimeContext,
      }),
    ).rejects.toThrow("conflicts with the caller session identity");
    expect(fixture.stream).not.toHaveBeenCalled();
    expect(resolveModelMock).not.toHaveBeenCalled();
    expect(hookRunner.runBeforeCompaction).not.toHaveBeenCalled();
    await databases.closeOpenClawAgentDatabasesAsync();
    databases.closeOpenClawAgentDatabasesForTest();
    expect(sessions.SessionManager.open(fixture.target).getEntries()).toEqual(
      fixture.originalEntries,
    );
    expect(sessions.SessionManager.open(fixture.decoy).buildSessionContext().messages).toEqual([
      { role: "user", content: "Unrelated store history", timestamp: 1 },
    ]);
  });
});
