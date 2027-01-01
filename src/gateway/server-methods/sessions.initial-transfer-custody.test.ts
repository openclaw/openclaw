// oxfmt-ignore
import {
  useSubagentControlFixture,
} from "../../agents/subagents/registry/subagent-control.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../test/helpers/sqlite-parent-observer.js";
import { createRequesterYieldCallback } from "../../agents/openclaw-tools.requester-yield.js";
import { dropCronRight, resumeCronRight } from "../../agents/paused-turn-cron-right.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import * as registryPersistence from "../../agents/subagents/registry/subagent-registry-persistence.js";
import {
  registerSubagentRun,
  settleRequesterAfterSessionSpawns,
} from "../../agents/subagents/registry/subagent-registry.js";
import { writeSubagentSessionEntry } from "../../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import { resetSubagentRegistryForTests } from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { createSessionsYieldTool } from "../../agents/tools/sessions-yield-tool.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { resolvePhysicalSessionStorePath } from "../../config/sessions/session-store-path.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../../state/openclaw-agent-db-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { withRequesterTestAuthority } from "./sessions-initial-transfer.test-support.js";

const fixture = useSubagentControlFixture();
const requesterSessionKey = "agent:main:main";
afterEach(() => {
  dropCronRight(requesterSessionKey);
  vi.useRealTimers();
});

function keptCronRight(pausedRunId: string) {
  return (
    resumeCronRight({
      runId: "continuation",
      sessionKey: requesterSessionKey,
      agentId: "main",
      resumesRunId: pausedRunId,
      readSession: () => ({
        sessionId: `${requesterSessionKey}-session`,
        updatedAt: 1,
        lifecycleRevision: "original",
      }),
    }) !== undefined
  );
}

function yieldTool(requesterTurnRunId: string) {
  const onYield = vi.fn();
  return {
    onYield,
    tool: createSessionsYieldTool({
      sessionId: `${requesterSessionKey}-session`,
      onYield,
      claimYield: createRequesterYieldCallback({
        requesterSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId,
      }),
    }),
  };
}

function observeCommits(onCommit: (writes: number) => void | Promise<void>) {
  let writes = 0;
  fixture.interceptWorkerCommand((command) => {
    if (command.type === "subagents.persistChanges") {
      return onCommit(++writes);
    }
  }, "after");
  return {
    spy: fixture.worker,
    get writes() {
      return writes;
    },
  };
}

function holdCommit() {
  const entered = createDeferred();
  const release = createDeferred();
  const worker = observeCommits(async (writes) => {
    if (writes === 1) {
      entered.resolve();
      await release.promise;
    }
  });
  return { worker, entered, release };
}

async function waitForHold(pending: Promise<unknown>, held: Promise<unknown>, message: string) {
  await awaitGateBeforeSettlement(held, pending, message);
}

function registerChild(
  runId: string,
  requesterTurnRunId: string,
  sessionEntry: Parameters<typeof registerSubagentRun>[0]["sessionEntry"] = {
    sessionId: `${runId}-session`,
  },
) {
  return registerSubagentRun({
    runId,
    childSessionKey: `agent:main:subagent:${runId}`,
    childAgentId: "main",
    sessionEntry,
    requesterSessionKey,
    requesterAgentId: "main",
    requesterTurnRunId,
    requesterDisplayKey: requesterSessionKey,
    task: "Retain the original session source",
    cleanup: "keep",
    expectsCompletionMessage: true,
  });
}

function writeRequester(sessionKey = requesterSessionKey, lifecycleRevision = "original") {
  return writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey,
    defaultSessionId: `${sessionKey}-session`,
    lifecycleRevision,
  });
}

async function createYieldedChild() {
  const requesterTurnRunId = "staged-cohort-parent";
  const runId = "staged-cohort-child";
  const childSessionKey = "agent:main:subagent:staged-cohort-child";
  const children = [{ runId, childSessionKey, expectsCompletionMessage: true }];
  for (const sessionKey of [
    requesterSessionKey,
    ...children.map((child) => child.childSessionKey),
  ]) {
    await writeRequester(sessionKey, "initial-transfer");
  }
  for (const child of children) {
    await registerChild(
      child.runId,
      requesterTurnRunId,
      loadSessionEntry({ agentId: "main", sessionKey: child.childSessionKey }),
    );
  }
  const nativePersistence = await vi.importActual<typeof registryPersistence>(
    "../../agents/subagents/registry/subagent-registry-persistence.js",
  );
  const { onYield, tool } = yieldTool(requesterTurnRunId);
  await expect(tool.execute("yield-cohort", {})).resolves.toMatchObject({
    details: { status: "yielded" },
  });
  return {
    entry: expectDefined(subagentRuns.get(runId), "original cohort child"),
    nativePersistence,
    onYield,
    settle: (requesterYielded = false) =>
      settleRequesterAfterSessionSpawns({
        requesterSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId,
        requesterYielded,
        acceptedSessionSpawns: children,
      }),
  };
}

it.each(["unchanged", "empty"] as const)(
  "retains the original session source through cold registry restore (%s)",
  async (mode) => {
    const requesterTurnRunId = "cold-initial-parent";
    const runId = "cold-initial-child";
    const storePath = await writeRequester();
    const physicalPath = resolvePhysicalSessionStorePath({
      storePath,
      sessionKey: requesterSessionKey,
      agentId: "main",
    });
    await closeOpenClawAgentDatabaseByPathAsync(physicalPath, "main");
    if (mode !== "empty") {
      await registerChild(runId, requesterTurnRunId);
    }
    await resetSubagentRegistryForTests({ persist: false });
    await closeOpenClawStateDatabaseAsync();
    const restoreEntered = createDeferred();
    const releaseRestore = createDeferred();
    const restore = registryPersistence.restoreSubagentRunsFromDisk;
    const restoreSpy = vi
      .spyOn(registryPersistence, "restoreSubagentRunsFromDisk")
      .mockImplementation(async (...args) => {
        const result = await restore(...args);
        restoreEntered.resolve();
        await releaseRestore.promise;
        return result;
      });
    const { onYield, tool } = yieldTool(requesterTurnRunId);
    const hostSql = observeParentSqlite();
    try {
      await withRequesterTestAuthority(requesterTurnRunId, requesterSessionKey, async () => {
        const yielding = tool.execute("yield-cold-source", {}).then(
          (result) => ({ result }),
          (error: unknown) => ({ error }),
        );
        try {
          await waitForHold(
            yielding,
            restoreEntered.promise,
            "Yield bypassed the held canonical restore",
          );
          releaseRestore.resolve();
          const outcome = await yielding;
          if (mode === "empty") {
            expect(outcome).toMatchObject({ result: { details: { status: "nothing_pending" } } });
            expect(onYield).not.toHaveBeenCalled();
          } else {
            expect(outcome).toMatchObject({ result: { details: { status: "yielded" } } });
            expect(onYield).toHaveBeenCalledOnce();
            expect(
              expectDefined(subagentRuns.get(runId), "restored original child")
                .requesterTurnYielded,
            ).toBe(true);
          }
          expect(keptCronRight(requesterTurnRunId)).toBe(mode !== "empty");
        } finally {
          releaseRestore.resolve();
          await yielding;
        }
      });
    } finally {
      hostSql.restore();
      restoreSpy.mockRestore();
    }
    expect(hostSql.counts).toEqual(emptySqliteCounts());
  },
);

it.each(["source retirement", "transport failure after commit"] as const)(
  "never repeats the acknowledged cohort commit after its %s result",
  async (outcome) => {
    vi.useFakeTimers();
    const { entry, settle, nativePersistence } = await createYieldedChild();
    let closing: Promise<void> | undefined;
    const worker = observeCommits((writes) => {
      if (writes !== 1) {
        return;
      }
      if (outcome === "transport failure after commit") {
        throw new SqliteWorkerError("cohort release acknowledgement lost", "outcome-unknown");
      }
      closing = closeOpenClawStateDatabaseAsync();
    });
    try {
      if (outcome === "source retirement") {
        await expect(settle()).rejects.toMatchObject({
          outcome: "committed",
          publication: "superseded",
        });
        expect(subagentRuns.get(entry.runId)?.requesterTurnRunId).toBe("staged-cohort-parent");
      } else {
        await expect(settle()).resolves.toBe(true);
        expect(subagentRuns.get(entry.runId)?.requesterTurnRunId).toBeUndefined();
      }
      expect(worker.writes).toBe(1);
      expect(fixture.announce).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(worker.writes).toBe(1);
      expect(fixture.announce).not.toHaveBeenCalled();
      await closing;
      await closeOpenClawStateDatabaseAsync();
      await nativePersistence.restoreSubagentRunsFromDisk({ runs: subagentRuns });
      const restored = expectDefined(subagentRuns.get(entry.runId), "released durable cohort");
      expect(restored).not.toBe(entry);
      expect(restored.requesterTurnRunId).toBeUndefined();
      expect(restored.requesterTurnYielded).toBeUndefined();
      expect(worker.writes).toBe(1);
    } finally {
      await closing;
      worker.spy.mockRestore();
    }
  },
);

it("does not acknowledge the opposite settlement while a cohort write is pending", async () => {
  const { entry, settle } = await createYieldedChild();
  const { worker, entered: acknowledged, release: releaseAcknowledgement } = holdCommit();
  const first = settle();
  void first.catch(() => {});
  let opposite: Promise<boolean> | undefined;
  try {
    await waitForHold(first, acknowledged.promise, "Cohort skipped its held acknowledgement");
    opposite = settle(true);
    void opposite.catch(() => {});
    await vi.dynamicImportSettled();
    releaseAcknowledgement.resolve();
    await expect(first).resolves.toBe(true);
    await expect(opposite).rejects.toThrow("Another requester transfer is already pending");
    expect(worker.writes).toBe(1);
    const { loadSubagentRegistryFromSqlite } = await vi.importActual<
      typeof import("../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js")
    >("../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js");
    const stored = expectDefined(
      loadSubagentRegistryFromSqlite().get(entry.runId),
      "settled child",
    );
    expect(stored.requesterTurnRunId).toBeUndefined();
    expect(stored.requesterTurnYielded).toBeUndefined();
    expect(fixture.announce).not.toHaveBeenCalled();
  } finally {
    releaseAcknowledgement.resolve();
    await Promise.allSettled([first, ...(opposite ? [opposite] : [])]);
    worker.spy.mockRestore();
  }
});

it("releases cohort custody after a failed transfer so its caller can retry", async () => {
  const { entry, settle } = await createYieldedChild();
  const worker = vi
    .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
    .mockRejectedValueOnce(new Error("requester transfer worker unavailable"));
  try {
    await expect(settle()).rejects.toThrow("requester transfer worker unavailable");
    expect(subagentRuns.get(entry.runId)?.requesterTurnRunId).toBe("staged-cohort-parent");
  } finally {
    worker.mockRestore();
  }
  await expect(settle()).resolves.toBe(true);
  expect(subagentRuns.get(entry.runId)?.requesterTurnRunId).toBeUndefined();
});

it("rejects an overlapping claim without releasing the first authority preparation", async () => {
  const requesterTurnRunId = "joined-authority-parent";
  await writeRequester();
  await registerChild("joined-authority-child", requesterTurnRunId);
  const { worker, entered: acknowledged, release: releaseAcknowledgement } = holdCommit();
  try {
    await withRequesterTestAuthority(requesterTurnRunId, requesterSessionKey, async () => {
      const { onYield, tool } = yieldTool(requesterTurnRunId);
      const first = tool.execute("first-authority-yield", {});
      void first.catch(() => {});
      try {
        await waitForHold(
          first,
          acknowledged.promise,
          "Initial intent skipped its held acknowledgement",
        );
        await expect(tool.execute("joined-authority-yield", {})).rejects.toThrow(
          "Another requester transfer is already pending",
        );
        expect(onYield).not.toHaveBeenCalled();
        releaseAcknowledgement.resolve();
        await expect(first).resolves.toMatchObject({ details: { status: "yielded" } });
        expect(worker.writes).toBe(1);
        expect(onYield).toHaveBeenCalledOnce();
        expect(keptCronRight(requesterTurnRunId)).toBe(true);
      } finally {
        releaseAcknowledgement.resolve();
        await Promise.allSettled([first]);
      }
    });
  } finally {
    worker.spy.mockRestore();
  }
});
