import { writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { admitReplyTurn } from "../../../auto-reply/reply/reply-turn-admission.js";
import { setRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { resolveSessionStorePathForScope } from "../../../config/sessions/session-store-path.js";
import { getAgentEventLifecycleGeneration } from "../../../infra/agent-events.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { makeAgentAssistantMessage } from "../../test-helpers/agent-message-fixtures.js";
import * as announceOutput from "../announce/subagent-announce-output.js";
import {
  SUBAGENT_ENDED_REASON_COMPLETE,
  SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
} from "./subagent-lifecycle-events.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { resolveSubagentYieldWaitSource } from "./subagent-registry-read.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import {
  settleRestartInterruptedSubagentRun,
  settleUnreachableYieldedSubagentRun,
} from "./subagent-registry-sweep-settle.js";
import { resetSubagentRegistryForTests } from "./subagent-registry.test-helpers.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

const SUBAGENT_RESTART_INTERRUPTED_ERROR =
  "The Gateway restarted without confirming this subagent's result. Remote work may still be running or may have finished. Check the original worker and its saved work before retrying.";
const PROCESS_STARTED_AT = 1_800_000_000_000;
const NOW = PROCESS_STARTED_AT + 60_000;

it.each([
  [false, false, true],
  [true, false, true],
  [true, true, false],
  [true, true, true],
] as const)(
  "settles restored follow-ups without losing live descendants (restart=%s, descendant=%s, newest-first=%s)",
  (restarted, liveDescendant, newestFirst) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
      const child = {
        childSessionKey: "agent:main:subagent:paused-followup",
        childAgentId: "main",
        childSessionIdentity: { sessionId: "paused-followup", lifecycleRevision: "rev-1" },
      };
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: child.childSessionKey },
        { ...child.childSessionIdentity, updatedAt: NOW },
      );
      const runs = ["waiting", "followup", "latest"].map((runId, index) =>
        restoredRunningRow({ ...child, runId, generation: index + 1 }),
      );
      for (const run of runs) {
        markSubagentRunPausedAfterYield({ entry: run, endedAt: PROCESS_STARTED_AT - 5_000 });
        run.execution.lifecycleGeneration = restarted
          ? "previous-gateway"
          : getAgentEventLifecycleGeneration();
      }
      if (liveDescendant) {
        restoredRunningRow({
          runId: "descendant",
          childSessionKey: "agent:main:subagent:live-descendant",
          childAgentId: "main",
          requesterSessionKey: child.childSessionKey,
          requesterAgentId: "main",
          requesterTurnRunId: "waiting",
          execution: { status: "running", startedAt: PROCESS_STARTED_AT - 4_000 },
          requesterSettleWake: {
            status: "pending",
            attemptCount: 0,
            requesterYieldBatch: true,
            requesterRunId: "waiting",
          },
        });
        expect(resolveSubagentYieldWaitSource(runs[0]!)).toBe("waiting");
        expect(resolveSubagentYieldWaitSource(runs[2]!)).toBeUndefined();
      }
      const complete = vi.fn<Parameters<typeof settleUnreachableYieldedSubagentRun>[0]["complete"]>(
        async (request) => {
          const current = subagentRuns.get(request.runId)!;
          subagentRuns.set(request.runId, {
            ...current,
            pauseReason: undefined,
            execution: { ...current.execution, outcome: request.outcome },
          });
        },
      );
      const detachRequester = vi.fn(async () => {});
      for (const run of newestFirst ? runs.toReversed() : runs) {
        await settleUnreachableYieldedSubagentRun({
          runId: run.runId,
          entry: subagentRuns.get(run.runId)!,
          complete,
          detachRequester,
          processStartedAt: PROCESS_STARTED_AT,
        });
      }
      expect(
        complete.mock.calls.map(([request]) => [
          request.runId,
          request.outcome.status,
          request.sendFarewell,
        ]),
      ).toEqual(
        restarted
          ? [
              ...(!liveDescendant ? [["waiting", "ok", false]] : []),
              ["followup", "ok", false],
              ["latest", "error", true],
            ]
          : [],
      );
      expect(detachRequester).toHaveBeenCalledTimes(restarted ? (liveDescendant ? 1 : 2) : 0);
      if (liveDescendant) {
        expect(subagentRuns.get("waiting")).toMatchObject({
          pauseReason: "sessions_yield",
          expectsCompletionMessage: true,
        });
      }
    }),
);

function restoredRunningRow(overrides: Partial<SubagentRunRecord> = {}) {
  const entry = createSubagentRunRecord({
    runId: "restart-interrupted-run",
    requesterOrigin: { channel: "telegram", to: "chat:requester", accountId: "primary" },
    createdAt: PROCESS_STARTED_AT - 10 * 60_000,
    startedAt: PROCESS_STARTED_AT - 10 * 60_000,
    expectsCompletionMessage: true,
    ...overrides,
  });
  subagentRuns.set(entry.runId, entry);
  return entry;
}

function settle(entry: SubagentRunRecord) {
  const complete = vi.fn<Parameters<typeof settleRestartInterruptedSubagentRun>[0]["complete"]>(
    async () => {},
  );
  return {
    complete,
    settled: settleRestartInterruptedSubagentRun({
      runId: entry.runId,
      entry,
      complete,
      processStartedAt: PROCESS_STARTED_AT,
    }),
  };
}

beforeEach(async () => {
  await resetSubagentRegistryForTests({ persist: false });
});

afterEach(async () => {
  await resetSubagentRegistryForTests({ persist: false });
  vi.restoreAllMocks();
});

it("wakes the requester with an interruption when the child has no saved final answer", () =>
  withOpenClawTestState({ label: "child-restart-no-final" }, async () => {
    setRuntimeConfigSnapshot({});
    using warning = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
    const entry = restoredRunningRow();

    const { complete, settled } = settle(entry);

    expect(await settled).toBe(true);
    expect(warning).toHaveBeenCalledWith("Settling subagent interrupted by Gateway restart", {
      runId: entry.runId,
      requesterSessionKey: entry.requesterSessionKey,
      createdAt: entry.createdAt,
    });
    expect(complete).toHaveBeenCalledWith(
      {
        runId: entry.runId,
        expectedEntry: entry,
        recoveryCurrent: undefined,
        endedAt: undefined,
        restartResult: "unconfirmed",
        outcome: { status: "error", error: SUBAGENT_RESTART_INTERRUPTED_ERROR },
        terminalReply: { disposition: "empty" },
        reason: SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
        sendFarewell: true,
        accountId: "primary",
        triggerCleanup: true,
      },
      "sweeper-restart-interrupted",
    );
  }));

it("settles with one interruption after a second unreadable transcript read", () =>
  withOpenClawTestState({ label: "child-restart-unreadable" }, async (state) => {
    const storePath = state.statePath("broken-child.sqlite");
    await writeFile(storePath, "not a SQLite database");
    const entry = restoredRunningRow({
      execution: {
        status: "running",
        transcriptTarget: { agentId: "main", sessionId: "lost-child", storePath },
      },
    });
    using read = vi.spyOn(announceOutput, "readSubagentRunFinalAnswerEvidence");
    const { complete, settled } = settle(entry);
    expect(await settled).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    await expect(read.mock.results[1]?.value).rejects.toThrow(/file is not a database/i);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]?.[0]).toMatchObject({
      runId: entry.runId,
      restartResult: "unconfirmed",
      reason: SUBAGENT_ENDED_REASON_GATEWAY_RESTART,
      outcome: { status: "error", error: SUBAGENT_RESTART_INTERRUPTED_ERROR },
      terminalReply: { disposition: "empty" },
    });
  }));

it("leaves the child owed while its accepted restart turn takes over", () =>
  withOpenClawTestState({ label: "child-restart-accepted" }, async () => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:dashboard:recovering-child",
      sessionId: "child-session",
    };
    const entry = restoredRunningRow({
      childAgentId: scope.agentId,
      childSessionKey: scope.sessionKey,
      childSessionIdentity: { sessionId: scope.sessionId },
    });
    const storePath = resolveSessionStorePathForScope(scope);
    await upsertSessionEntryCore(
      { ...scope, storePath },
      { sessionId: scope.sessionId, updatedAt: NOW },
    );
    const admission = await admitReplyTurn({
      ...scope,
      storePath,
      kind: "visible",
      resetTriggered: false,
    });
    if (admission.status !== "owned") {
      throw new Error(`Restart turn was not admitted: ${admission.status}`);
    }
    try {
      const { complete, settled } = settle(entry);
      expect(await settled).toBe(false);
      expect(complete).not.toHaveBeenCalled();
    } finally {
      admission.operation.complete();
      await admission.operation.ownerSettlement;
    }
    const { complete, settled } = settle(entry);
    expect(await settled).toBe(true);
    expect(complete).toHaveBeenCalledOnce();
  }));

it("leaves the saved answer owed when the read admission closes", async () => {
  using read = vi.spyOn(announceOutput, "readSubagentRunFinalAnswerEvidence").mockRejectedValueOnce(
    Object.assign(new Error("read admission retired"), {
      code: "STATE_DATABASE_READ_ADMISSION_INVALIDATED",
    }),
  );
  const { complete, settled } = settle(restoredRunningRow());
  expect(await settled).toBe(false);
  expect(read).toHaveBeenCalledTimes(1);
  expect(complete).not.toHaveBeenCalled();
});

it("recovers only the stopped run's saved answer, even after a later turn", () =>
  withOpenClawTestState({ label: "child-restart-saved-final" }, async (state) => {
    const scope = {
      agentId: "main",
      sessionId: "reused-child",
      sessionKey: "agent:main:subagent:child",
      storePath: state.statePath("transcript.sqlite"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: NOW });
    const manager = await SessionManager.openAsync(scope);
    const finalAt = PROCESS_STARTED_AT - 1;
    for (const [runId, text, stopReason, runTerminal] of [
      ["interrupted", "partial answer", "aborted", true],
      ["checkpoint", "Stopped: one repair remains.", "stop", undefined],
      ["completed", "saved child answer", "stop", true],
      ["later", "another run's answer", "stop", true],
    ] as const) {
      const message = {
        ...makeAgentAssistantMessage({
          content: [{ type: "text", text }],
          stopReason,
          timestamp: finalAt,
        }),
        __openclaw: { runId, runTerminal },
      };
      await manager.appendMessageAsync(message);
    }
    for (const [runId, collect] of [
      ["completed", false],
      ["completed", true],
      ["interrupted", false],
      ["checkpoint", false],
    ] as const) {
      const entry = restoredRunningRow({
        runId,
        collect,
        expectsCompletionMessage: !collect,
        execution: { status: "running", transcriptTarget: scope },
      });
      const { complete, settled } = settle(entry);
      expect(await settled).toBe(true);
      expect(complete.mock.calls[0]?.[0]).toMatchObject(
        runId === "completed"
          ? {
              endedAt: finalAt,
              restartResult: "confirmed",
              reason: SUBAGENT_ENDED_REASON_COMPLETE,
              outcome: { status: "ok" },
              terminalReply: { disposition: "visible", text: "saved child answer" },
            }
          : {
              outcome: { status: "error", error: SUBAGENT_RESTART_INTERRUPTED_ERROR },
              terminalReply: { disposition: "empty" },
            },
      );
    }
  }));

it.each([
  [
    "a current-lifecycle row with an earlier wall-clock timestamp",
    (entry: SubagentRunRecord) => {
      entry.execution.lifecycleGeneration = getAgentEventLifecycleGeneration();
    },
  ],
  [
    "a row awaiting fresh completion admission",
    (entry: SubagentRunRecord) => subagentRuns.retireCompletionAuthority(entry),
  ],
  [
    "a row this process created",
    (entry: SubagentRunRecord) => {
      entry.createdAt = PROCESS_STARTED_AT + 1;
    },
  ],
  [
    "an ended row",
    (entry: SubagentRunRecord) => {
      entry.execution = {
        status: "terminal",
        startedAt: entry.execution.startedAt,
        endedAt: NOW - 1,
        outcome: { status: "ok" },
      };
    },
  ],
  [
    "a yielded row",
    (entry: SubagentRunRecord) => {
      markSubagentRunPausedAfterYield({ entry });
      subagentRuns.retireCompletionAuthority(entry);
    },
  ],
] as const)("leaves %s to its existing owner", async (_name, prepare) => {
  using warning = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
  const entry = restoredRunningRow();
  prepare(entry);

  const { complete, settled } = settle(entry);

  expect(await settled).toBe(false);
  expect(complete).not.toHaveBeenCalled();
  expect(warning).not.toHaveBeenCalled();
});

it.each(["deleted", "archived"])(
  "keeps the question in the failure when its parent chat was %s",
  (gone) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
      vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
      const question = "Which branch should I merge into?";
      const requesterSessionKey = `agent:main:dashboard:${gone}-parent`;
      if (gone === "archived") {
        replaceSessionEntrySync(
          { agentId: "main", sessionKey: requesterSessionKey },
          { sessionId: "archived-parent", updatedAt: NOW, archivedAt: NOW },
        );
      }
      const entry = restoredRunningRow({
        requesterSessionKey,
        requesterAgentId: "main",
        waitForMessage: true,
        requesterSettleWake: {
          status: "pending",
          attemptCount: 0,
          pauseNotice: { acknowledgment: question },
        },
      });
      markSubagentRunPausedAfterYield({ entry, endedAt: NOW });
      const complete = vi.fn<Parameters<typeof settleUnreachableYieldedSubagentRun>[0]["complete"]>(
        async () => {},
      );
      expect(
        await settleUnreachableYieldedSubagentRun({
          runId: entry.runId,
          entry,
          complete,
          detachRequester: vi.fn(async () => {}),
          processStartedAt: PROCESS_STARTED_AT,
        }),
      ).toBe(true);
      expect(complete.mock.calls[0]?.[0]).toMatchObject({
        outcome: { status: "error", error: expect.stringMatching(/requester/i) },
        completionSnapshot: { resultText: question },
      });
    }),
);

it("waits for fresh requester custody and restart-resume markers before settling a restored yielded child", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    using warning = vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
    const entry = restoredRunningRow({
      runId: "yielded-restored-child",
      childSessionKey: "agent:main:subagent:yielded-restored",
      childAgentId: "main",
      childSessionIdentity: { sessionId: "yielded-session", lifecycleRevision: "rev-1" },
    });
    markSubagentRunPausedAfterYield({ entry, endedAt: PROCESS_STARTED_AT - 5_000 });
    entry.execution.lifecycleGeneration = "previous-gateway";
    subagentRuns.set(entry.runId, entry);
    const complete = vi.fn<Parameters<typeof settleUnreachableYieldedSubagentRun>[0]["complete"]>(
      async () => {},
    );

    subagentRuns.retireCompletionAuthority(entry);
    expect(
      await settleUnreachableYieldedSubagentRun({
        runId: entry.runId,
        entry,
        complete,
        detachRequester: vi.fn(async () => {}),
        processStartedAt: PROCESS_STARTED_AT,
      }),
    ).toBe(false);
    expect(complete).not.toHaveBeenCalled();

    subagentRuns.delete(entry.runId);
    subagentRuns.set(entry.runId, { ...entry });
    const restored = subagentRuns.get(entry.runId)!;
    expect(subagentRuns.isCompletionAuthorityRetired(restored)).toBe(false);
    const childScope = { agentId: "main", sessionKey: restored.childSessionKey };
    replaceSessionEntrySync(childScope, {
      sessionId: "yielded-session",
      lifecycleRevision: "rev-1",
      updatedAt: NOW,
    });
    replaceSessionEntrySync(childScope, {
      sessionId: "yielded-session",
      lifecycleRevision: "rev-1",
      updatedAt: NOW,
      resumeAfterRestart: {
        sourceRunId: restored.runId,
        operatorSource: {
          kind: "channel-owner",
          sender: { channelId: "telegram", accountId: "default", senderId: "111" },
        },
      },
    });
    expect(
      await settleUnreachableYieldedSubagentRun({
        runId: restored.runId,
        entry: restored,
        complete,
        detachRequester: vi.fn(async () => {}),
        processStartedAt: PROCESS_STARTED_AT,
      }),
    ).toBe(false);
    expect(complete).not.toHaveBeenCalled();

    replaceSessionEntrySync(childScope, {
      sessionId: "yielded-session",
      lifecycleRevision: "rev-1",
      updatedAt: NOW,
      resumeAfterRestart: undefined,
    });
    expect(
      await settleUnreachableYieldedSubagentRun({
        runId: restored.runId,
        entry: restored,
        complete,
        detachRequester: vi.fn(async () => {}),
        processStartedAt: PROCESS_STARTED_AT,
      }),
    ).toBe(true);
    expect(warning).toHaveBeenCalledWith("Settling unreachable yielded subagent", {
      runId: restored.runId,
      requesterSessionKey: restored.requesterSessionKey,
      reason: "Descendant completion can no longer continue this yielded requester.",
      yieldedAt: restored.execution.endedAt,
    });
    expect(complete).toHaveBeenCalledOnce();
  }));

it.each([
  ["ok", "error"],
  ["error", "ok"],
] as const)(
  "closes a restored wait quietly after the follow-up that resumed it (%s), not a later one (%s)",
  (resumed, later) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
      vi.spyOn(subagentRegistryLog, "warn").mockImplementation(() => {});
      const child = {
        childSessionKey: "agent:main:subagent:restored-wait",
        childAgentId: "main",
        childSessionIdentity: { sessionId: "restored-wait", lifecycleRevision: "rev-1" },
      };
      replaceSessionEntrySync(
        { agentId: "main", sessionKey: child.childSessionKey },
        { ...child.childSessionIdentity, updatedAt: NOW },
      );
      const entry = restoredRunningRow({ ...child, runId: "waiting", generation: 1 });
      markSubagentRunPausedAfterYield({ entry, endedAt: PROCESS_STARTED_AT - 5_000 });
      const outcomes = {
        ok: { status: "ok" },
        error: { status: "error", error: "Request refused" },
      } as const;
      for (const [generation, runId, taskRunId, outcome] of [
        [2, "resumed", "followup", resumed],
        [3, "later", "later", later],
      ] as const) {
        restoredRunningRow({
          ...child,
          runId,
          taskRunId,
          generation,
          cleanupCompletedAt: PROCESS_STARTED_AT - 1_000,
          execution: {
            status: "terminal",
            startedAt: PROCESS_STARTED_AT - 4_000,
            endedAt: PROCESS_STARTED_AT - 2_000,
            outcome: outcomes[outcome],
          },
          delivery: { status: "delivered" },
        });
      }
      const complete = vi.fn<Parameters<typeof settleUnreachableYieldedSubagentRun>[0]["complete"]>(
        async () => {},
      );
      const detachRequester = vi.fn(async () => {});
      expect(
        await settleUnreachableYieldedSubagentRun({
          runId: entry.runId,
          entry,
          complete,
          detachRequester,
          processStartedAt: PROCESS_STARTED_AT,
        }),
      ).toBe(true);
      expect(detachRequester).toHaveBeenCalledOnce();
      expect(complete.mock.calls[0]?.[0]).toMatchObject({
        outcome: { status: "ok" },
        sendFarewell: false,
      });
    }),
);
