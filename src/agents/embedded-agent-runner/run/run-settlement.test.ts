import { randomUUID } from "node:crypto";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { createTestGatewayScheduler } from "../../../test-utils/gateway-scheduler-clock.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../../test-utils/openclaw-test-state.js";
import { createCommandCompactionAccounting } from "../../command/compaction-accounting.js";
import {
  clearBoundaryMaintenance,
  decideContextPressure,
  declineBoundaryMaintenance,
} from "../../context-pressure.js";
import type {
  CompactionAccountingFact,
  RunEmbeddedAgentParamsWithSessionFile,
} from "./internal-params.js";

async function createSettlementFixture(state: OpenClawTestState) {
  const config = {};
  setRuntimeConfigSnapshot(config);
  const { loadSessionEntry, replaceSessionEntry } =
    await import("../../../config/sessions/session-accessor.js");
  const {
    getAdmittedRunDelegatedAuthority,
    prepareSystemAgentRunAdmission,
    resolveAdmittedRunActiveAssertion,
  } = await import("../../admitted-run-context.js");
  const { onSessionIdentityMutation } =
    await import("../../../sessions/session-lifecycle-events.js");
  const { acceptCompactionSuccessor } = await import("../compaction-successor.js");
  const { createEmbeddedRunProgressController } = await import("./progress-controller.js");
  const { claimAgentSessionWriter } = await import("./session-bootstrap.js");
  const { createEmbeddedRunSessionPromptState } = await import("./session-prompt-state.js");
  const { settleEmbeddedRun } = await import("./run-settlement.js");
  const target = {
    agentId: "main",
    sessionId: randomUUID(),
    sessionKey: `agent:main:${randomUUID()}`,
    storePath: path.join(state.agentDir(), "openclaw-agent.sqlite"),
  };
  await replaceSessionEntry(target, {
    sessionId: target.sessionId,
    lifecycleRevision: randomUUID(),
    updatedAt: 1,
  });
  const runId = randomUUID();
  const admission = prepareSystemAgentRunAdmission(
    config,
    runId,
    target.agentId,
    "settlement-test",
  );
  const controller = new AbortController();
  const unsubscriptions: Array<() => void> = [];
  const close = () => {
    for (const unsubscribe of unsubscriptions) {
      unsubscribe();
    }
    admission.close();
  };
  try {
    const admittedRunContext = await admission.admit("embedded");
    const authority = getAdmittedRunDelegatedAuthority(admittedRunContext);
    const assertAdmittedActive = resolveAdmittedRunActiveAssertion(admittedRunContext);
    if (!authority || !assertAdmittedActive) {
      throw new Error("settlement fixture requires a live admission");
    }
    const facts: Array<CompactionAccountingFact | undefined> = [];
    const runParams: RunEmbeddedAgentParamsWithSessionFile = {
      ...target,
      sessionFile: target.sessionKey,
      sessionTarget: target,
      runId,
      admittedRunContext,
      abortSignal: controller.signal,
      workspaceDir: state.workspaceDir,
      prompt: "continue",
      timeoutMs: 30_000,
      onCompactionAccounting: (fact) => {
        facts.push(fact);
      },
    };
    const writer = await claimAgentSessionWriter(runParams);
    if (!writer) {
      throw new Error("settlement fixture requires a claimed session writer");
    }
    runParams.sessionTarget = { ...target, ...writer };
    const session = await createEmbeddedRunSessionPromptState({
      runParams,
      sessionAgentId: target.agentId,
      resolvedSessionKey: target.sessionKey,
      lifecycleGeneration: authority.lifecycleGeneration,
      onInterrupt: (reason) => controller.abort(reason),
    });
    const input: Parameters<typeof settleEmbeddedRun>[0] = {
      runInput: {
        runParams,
        progressController: createEmbeddedRunProgressController({
          attempt: runParams,
          noteLaneTaskProgress: () => {},
          startedAtMs: Date.now(),
        }),
      },
      runtime: { admittedRunContext, stopRuntimeAuthRefreshTimer: () => {} },
      compaction: {
        state: { autoCompactionCount: 1, currentContextSnapshot: { tokens: 3_000 } },
        session,
        originalTarget: target,
        durable: true,
        authority,
      },
    };
    return {
      input,
      target,
      session,
      facts,
      writer,
      signal: controller.signal,
      close,
      stop: () => {
        admission.close();
        controller.abort(new Error("caller stopped after successor commit"));
      },
      loadEntry: () => loadSessionEntry(target),
      observeIdentity: (observer: () => void) => {
        unsubscriptions.push(
          onSessionIdentityMutation((mutation) => {
            if (mutation.kind === "replace" && mutation.previous.sessionId === target.sessionId) {
              observer();
            }
          }),
        );
      },
      accept: async (sessionId: string) => {
        const entry = loadSessionEntry(target);
        if (!entry) {
          throw new Error("settlement fixture lost its session row");
        }
        const accepted = await acceptCompactionSuccessor({
          currentTarget: { ...target, sessionId: session.sessionId },
          currentSessionFile: session.sessionFile,
          expectedEntry: {
            sessionId: entry.sessionId,
            lifecycleRevision: entry.lifecycleRevision,
            activeWriterRunId: entry.activeWriterRunId,
          },
          assertActive: () => {
            controller.signal.throwIfAborted();
            assertAdmittedActive();
          },
          result: {
            ok: true,
            compacted: true,
            result: {
              summary: "Compacted context",
              tokensBefore: 4_097,
              sessionTarget: { sessionId },
            },
          },
          onCommitted: session.recordCommittedCompactionSuccessor,
        });
        // Unchanged acceptance has no commit callback; the runtime retains its validated row.
        if (!accepted.previousSessionId) {
          session.recordCommittedCompactionSuccessor(accepted);
        }
        return accepted;
      },
      settle: () => settleEmbeddedRun(input),
    };
  } catch (error) {
    close();
    throw error;
  }
}

async function withSettlementFixture(
  body: (fixture: Awaited<ReturnType<typeof createSettlementFixture>>) => Promise<void>,
) {
  await withOpenClawTestState({ label: "run-settlement", scenario: "minimal" }, async (state) => {
    const fixture = await createSettlementFixture(state);
    try {
      await body(fixture);
    } finally {
      fixture.close();
    }
  });
}

describe("declined boundary maintenance across fallback candidates", () => {
  const maintenanceAfterSettle = (runId: string) =>
    decideContextPressure({
      estimatedPromptTokens: 50_000,
      windowTokens: 65_536,
      maintenanceDue: true,
      boundarySafe: true,
      runId,
    });

  it.each([
    {
      candidate: "non-final fallback candidate",
      isFinalFallbackAttempt: false,
      expected: undefined,
    },
    {
      candidate: "final fallback candidate",
      isFinalFallbackAttempt: true,
      expected: "maintenance",
    },
    {
      candidate: "run without a fallback chain",
      isFinalFallbackAttempt: undefined,
      expected: "maintenance",
    },
  ] as const)(
    "after a $candidate settles, maintenance is $expected",
    async ({ isFinalFallbackAttempt, expected }) => {
      await withSettlementFixture(async (fixture) => {
        const runId = fixture.input.runInput.runParams.runId;
        onTestFinished(() => clearBoundaryMaintenance(runId));
        fixture.input.runInput.runParams.isFinalFallbackAttempt = isFinalFallbackAttempt;
        // The candidate found nothing to compact and sent its request anyway.
        declineBoundaryMaintenance(runId);
        await fixture.settle();
        // The next candidate of the same logical turn must not compact the turn again.
        expect(maintenanceAfterSettle(runId)).toBe(expected);
      });
    },
  );
});

describe("MCP run lifetime", () => {
  it("retires a run-owned transient successor without a durable commit", async () => {
    await withSettlementFixture(async (fixture) => {
      const { getOrCreateSessionMcpRuntime, getSessionMcpRuntimeTestManager, unopenedMcpConfig } =
        await import("../../agent-bundle-mcp-manager.test-support.js");
      const { setSessionMcpRuntimeScheduler } =
        await import("../../agent-bundle-mcp-manager-api.js");
      const scheduler = createTestGatewayScheduler();
      onTestFinished(() => scheduler.stop());
      await setSessionMcpRuntimeScheduler(scheduler);
      const manager = getSessionMcpRuntimeTestManager();
      const sessionId = randomUUID();
      fixture.input.runInput.runParams.cleanupBundleMcpOnRunEnd = true;
      fixture.input.compaction.durable = false;
      fixture.session.capturePreparedCompactionTarget({
        sessionId,
        sessionFile: fixture.target.sessionKey,
        sessionTarget: { ...fixture.target, sessionId },
      });
      try {
        await getOrCreateSessionMcpRuntime({
          sessionId,
          sessionKey: fixture.target.sessionKey,
          workspaceDir: fixture.input.runInput.runParams.workspaceDir,
          cfg: unopenedMcpConfig,
          manifestRegistry: { plugins: [] },
        });
        await fixture.settle();
        expect(manager.peekSession({ sessionId })).toBeUndefined();
      } finally {
        await manager.disposeAll();
      }
    });
  });

  it.each([false, true])("retires only run-owned IDs when cleanup is %s", async (cleanup) => {
    await withSettlementFixture(async (fixture) => {
      const { getOrCreateSessionMcpRuntime, getSessionMcpRuntimeTestManager, unopenedMcpConfig } =
        await import("../../agent-bundle-mcp-manager.test-support.js");
      const { setSessionMcpRuntimeScheduler } =
        await import("../../agent-bundle-mcp-manager-api.js");
      const scheduler = createTestGatewayScheduler();
      onTestFinished(() => scheduler.stop());
      await setSessionMcpRuntimeScheduler(scheduler);
      const manager = getSessionMcpRuntimeTestManager();
      fixture.input.runInput.runParams.cleanupBundleMcpOnRunEnd = cleanup;
      const create = (sessionId: string) =>
        getOrCreateSessionMcpRuntime({
          sessionId,
          sessionKey: fixture.target.sessionKey,
          workspaceDir: fixture.input.runInput.runParams.workspaceDir,
          cfg: unopenedMcpConfig,
          manifestRegistry: { plugins: [] },
        });
      try {
        const original = await create(fixture.target.sessionId);
        const successorId = randomUUID();
        await fixture.accept(successorId);
        const successor = await create(successorId);
        const rebound = await create(randomUUID());
        await fixture.settle();
        expect(manager.peekSession({ sessionId: original.sessionId })).toBeUndefined();
        expect(manager.peekSession({ sessionId: successor.sessionId })).toBe(
          cleanup ? undefined : successor,
        );
        expect(manager.peekSession({ sessionKey: fixture.target.sessionKey })).toBe(rebound);
      } finally {
        await manager.disposeAll();
      }
    });
  });
});

describe("settleEmbeddedRun compaction identity", () => {
  it.each(["identity publication", "runtime cleanup"] as const)(
    "publishes the actual committed rotation before cleanup when %s aborts the caller",
    async (abortAt) => {
      await withSettlementFixture(async (fixture) => {
        if (abortAt === "identity publication") {
          fixture.observeIdentity(fixture.stop);
        }
        const accepted = await fixture.accept(randomUUID());
        if (!accepted.admissionTransition) {
          throw new Error("missing committed transition");
        }
        const cleanupFacts: Array<CompactionAccountingFact | undefined> = [];
        fixture.input.runtime.stopRuntimeAuthRefreshTimer = () => {
          cleanupFacts.push(fixture.facts[0]);
          if (abortAt === "runtime cleanup") {
            fixture.stop();
          }
        };
        fixture.input.ownedContextEngineLease = {
          dispose: async () => {
            cleanupFacts.push(fixture.facts[0]);
          },
        };
        await fixture.settle();
        const expected: CompactionAccountingFact = {
          kind: "durable",
          count: 1,
          currentContextSnapshot: { tokens: 3_000 },
          previousSessionId: fixture.target.sessionId,
          hostCompactionCommitted: true,
          admissionTransitions: [accepted.admissionTransition],
          target: {
            ...fixture.target,
            sessionId: accepted.entry.sessionId,
            lifecycleRevision: accepted.entry.lifecycleRevision,
            activeWriterRunId: accepted.entry.activeWriterRunId,
          },
        };
        expect(fixture.facts).toEqual([expected]);
        expect(cleanupFacts).toEqual([expected, expected]);
        expect(fixture.signal.aborted).toBe(true);
        expect(fixture.loadEntry()).toEqual(accepted.entry);
      });
    },
  );

  it("carries every committed transition through settlement and a later zero-count candidate", async () => {
    await withSettlementFixture(async (fixture) => {
      const first = await fixture.accept(randomUUID());
      const second = await fixture.accept(randomUUID());
      fixture.input.compaction.state.autoCompactionCount = 2;
      await fixture.settle();
      const fact = fixture.facts[0];
      if (fact?.kind !== "durable") {
        throw new Error("missing durable host fact");
      }
      expect(fact.admissionTransitions).toEqual([
        first.admissionTransition,
        second.admissionTransition,
      ]);
      expect(fact.target.sessionId).toBe(second.entry.sessionId);
      const accounting = createCommandCompactionAccounting({
        persistCounts: false,
        onDurableFact: () => {},
        refreshSessionEntry: () => {},
      });
      const candidate = accounting.beginCandidate();
      candidate.observe(fact);
      await candidate.finish(fixture.loadEntry());
      const following = accounting.beginCandidate();
      following.observe({ kind: "durable", count: 0, target: fact.target });
      await following.finish(fixture.loadEntry());
      expect(accounting.fact?.admissionTransitions).toEqual([
        first.admissionTransition,
        second.admissionTransition,
      ]);
      expect(accounting.fact?.count).toBe(2);
    });
  });

  it("carries original writer custody without inventing a rotation or context observation", async () => {
    await withSettlementFixture(async (fixture) => {
      fixture.input.compaction.state = {
        autoCompactionCount: 0,
        currentContextSnapshot: undefined,
      };
      await fixture.settle();
      expect(fixture.facts).toEqual([
        {
          kind: "durable",
          count: 0,
          currentContextSnapshot: undefined,
          target: {
            ...fixture.target,
            lifecycleRevision: fixture.writer.expectedLifecycleRevision,
            activeWriterRunId: fixture.writer.expectedWriterRunId,
          },
        },
      ]);
    });
  });

  it("keeps a presentation-only successor separate from a committed rotation", async () => {
    await withSettlementFixture(async (fixture) => {
      const sessionId = randomUUID();
      fixture.input.compaction.durable = false;
      fixture.session.capturePreparedCompactionTarget({
        sessionId,
        sessionFile: fixture.target.sessionKey,
        sessionTarget: { ...fixture.target, sessionId },
      });
      await fixture.settle();
      expect(fixture.facts).toEqual([
        { kind: "presentation-only", count: 1, currentContextSnapshot: { tokens: 3_000 } },
      ]);
      expect(fixture.loadEntry()?.sessionId).toBe(fixture.target.sessionId);
    });
  });

  it("does not mark same-session compaction as a rotation", async () => {
    await withSettlementFixture(async (fixture) => {
      const before = fixture.loadEntry();
      const accepted = await fixture.accept(fixture.target.sessionId);
      expect(accepted.previousSessionId).toBeUndefined();
      await fixture.settle();
      expect(fixture.facts).toEqual([
        {
          kind: "durable",
          count: 1,
          currentContextSnapshot: { tokens: 3_000 },
          hostCompactionCommitted: true,
          target: {
            ...fixture.target,
            lifecycleRevision: fixture.writer.expectedLifecycleRevision,
            activeWriterRunId: fixture.writer.expectedWriterRunId,
          },
        },
      ]);
      expect(fixture.loadEntry()).toEqual(before);
    });
  });
});

describe.each(["settlement", "command"] as const)("%s transcript-byte latch", (consumer) => {
  it.each([
    {
      title: "clears the latch once a committed host compaction is persisted",
      committed: true,
      latchedAfterSettle: false,
    },
    {
      title: "keeps the latch for native-only accounting without a host commit",
      committed: false,
      latchedAfterSettle: true,
    },
  ] as const)("$title", async ({ committed, latchedAfterSettle }) => {
    await withSettlementFixture(async (fixture) => {
      const { replaceSessionEntry } = await import("../../../config/sessions/session-accessor.js");
      const entry = fixture.loadEntry();
      if (!entry) {
        throw new Error("settlement fixture lost its session row");
      }
      await replaceSessionEntry(fixture.target, {
        ...entry,
        transcriptByteCompactionLatch: {
          activeBytes: 60_000,
          sessionId: fixture.target.sessionId,
          maxBytes: 50_000,
        },
      });
      const candidate = createCommandCompactionAccounting({
        persistCounts: true,
        onDurableFact: () => {},
        refreshSessionEntry: () => {},
      }).beginCandidate();
      fixture.input.runInput.runParams.onCompactionAccounting =
        consumer === "command" ? candidate.observe : undefined;
      if (committed) {
        await fixture.accept(fixture.target.sessionId);
      }
      await fixture.settle();
      if (consumer === "command") {
        await candidate.finish(fixture.loadEntry());
      }
      const latch = fixture.loadEntry()?.transcriptByteCompactionLatch;
      if (latchedAfterSettle) {
        expect(latch).toEqual({
          activeBytes: 60_000,
          sessionId: fixture.target.sessionId,
          maxBytes: 50_000,
        });
      } else {
        expect(latch).toBeUndefined();
      }
    });
  });
});
