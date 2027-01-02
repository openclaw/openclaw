// oxfmt-ignore
import {
  runSubagentStateWorkerOperation,
  useSubagentControlFixture,
} from "../../agents/subagents/registry/subagent-control.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  emptySqliteCounts,
  observeParentSqlite,
} from "../../../test/helpers/sqlite-parent-observer.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createTestCheckpoint } from "../../agents/entered-gate.test-support.js";
import { createRequesterYieldCallback } from "../../agents/openclaw-tools.requester-yield.js";
import { dropCronRight, resumeCronRight } from "../../agents/paused-turn-cron-right.js";
import { withLocalSessionPlacementTurnSettlement } from "../../agents/session-placement-admission.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../../agents/subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../../agents/subagents/registry/subagent-registry-persistence.js";
import { claimSteeredHelper } from "../../agents/subagents/registry/subagent-registry-requester-yield.js";
import { markSubagentRunPausedAfterYield } from "../../agents/subagents/registry/subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { observeRootWork } from "../../agents/subagents/registry/subagent-registry.browser-cleanup.test-support.js";
import { registerSubagentRun } from "../../agents/subagents/registry/subagent-registry.js";
import { writeSubagentSessionEntry } from "../../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import type { SubagentRunRecord } from "../../agents/subagents/registry/subagent-registry.types.js";
import { createSessionsYieldTool } from "../../agents/tools/sessions-yield-tool.js";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntry } from "../../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db-cache.js";
import * as stateWorker from "../../state/openclaw-state-worker-store.js";
import { reactivateCompletedSubagentSession } from "../session-subagent-reactivation.js";
import { withRequesterTestAuthority } from "./sessions-initial-transfer.test-support.js";
import { sessionSharingTestContext } from "./sessions-sharing.test-support.js";

const fixture = useSubagentControlFixture();
afterEach(() => {
  dropCronRight("agent:main:main");
  vi.useRealTimers();
});

function interceptRegistryWrites(afterWrite: () => Promise<void>) {
  return vi
    .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
    .mockImplementation((context, operation, options) =>
      runSubagentStateWorkerOperation(
        context,
        (scope) =>
          operation({
            ...scope,
            execute: async (...args) => {
              const result = await scope.execute(...args);
              if (args[0].type === "subagents.persistChanges") {
                await afterWrite();
              }
              return result;
            },
          }),
        options,
      ),
    );
}

async function createInitialYieldFixture(label: string) {
  const requesterSessionKey = "agent:main:main";
  const requesterTurnRunId = `${label}-parent`;
  const runId = `${label}-child`;
  const childSessionKey = `agent:main:subagent:${runId}`;
  await registerSubagentRun({
    runId,
    childSessionKey,
    childAgentId: "main",
    sessionEntry: { sessionId: `${runId}-session` },
    requesterSessionKey,
    requesterAgentId: "main",
    requesterTurnRunId,
    requesterDisplayKey: requesterSessionKey,
    task: "Finish the initial requester handoff",
    cleanup: "keep",
    expectsCompletionMessage: true,
  });
  const onYield = vi.fn();
  const tool = createSessionsYieldTool({
    sessionId: `${label}-session`,
    claimYield: createRequesterYieldCallback({
      requesterSessionKey,
      requesterAgentId: "main",
      requesterTurnRunId,
    }),
    onYield,
  });
  return {
    requesterSessionKey,
    requesterTurnRunId,
    runId,
    entry: expectDefined(subagentRuns.get(runId), "initial child"),
    onYield,
    tool,
  };
}

it.each(["current", "retired"] as const)(
  "continues a yielded child and wakes its original parent once per result of the same batch (%s parent run)",
  async (parentRun) => {
    vi.useFakeTimers();
    const requesterSessionKey = "agent:main:main";
    const childSessionKey = "agent:main:subagent:paused-child";
    const siblingSessionKey = "agent:main:subagent:completed-sibling";
    const previousRunId = "paused-child-run";
    const nextRunId = "resumed-child-run";
    const siblingRunId = "sibling-run";
    const requesterTurnRunId = "parent-turn";
    const expectCompletedRun = (runId: string, resultText: string) => {
      const entry = expectDefined(subagentRuns.get(runId), `completed run ${runId}`);
      expect(entry).toMatchObject({
        execution: { status: "terminal", outcome: { status: "ok" } },
        cleanupCompletedAt: expect.any(Number),
      });
      expect(loadSubagentRegistryFromSqlite().get(runId)?.completion?.resultText).toBe(resultText);
    };
    const expectWaitingParent = (runId: string) =>
      expect(subagentRuns.get(runId)).toMatchObject({
        requesterTurnRunId,
        requesterTurnYielded: true,
        delivery: { status: "pending" },
      });
    const context = sessionSharingTestContext(vi.fn(), getRuntimeConfig());
    context.resolveGatewayContext = () => context;

    for (const sessionKey of [requesterSessionKey, childSessionKey, siblingSessionKey]) {
      await writeSubagentSessionEntry({
        stateDir: fixture.stateDir,
        agentId: "main",
        sessionKey,
        defaultSessionId: `${sessionKey}-session`,
      });
    }
    const children = [
      { runId: previousRunId, childSessionKey, expectsCompletionMessage: true },
      { runId: siblingRunId, childSessionKey: siblingSessionKey, expectsCompletionMessage: true },
    ];
    for (const child of children) {
      await registerSubagentRun({
        ...child,
        childAgentId: "main",
        sessionEntry: loadSessionEntry({ agentId: "main", sessionKey: child.childSessionKey }),
        requesterSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId,
        requesterDisplayKey: requesterSessionKey,
        task: "Complete the existing child task",
        cleanup: "keep",
        expectsCompletionMessage: true,
        gatewayContextResolver: context.resolveGatewayContext,
      });
    }
    const onYield = vi.fn(() => {
      for (const child of children) {
        expect(subagentRuns.get(child.runId)?.requesterTurnYielded).toBe(true);
      }
    });
    const yieldTool = createSessionsYieldTool({
      sessionId: `${requesterSessionKey}-session`,
      claimYield: createRequesterYieldCallback({
        requesterSessionKey,
        requesterAgentId: "main",
        requesterTurnRunId,
      }),
      onYield,
    });
    const acknowledgedIntent = createTestCheckpoint();
    const releaseIntent = createDeferred();
    let registryWrites = 0;
    let retireParent = () => {};
    const worker = interceptRegistryWrites(async () => {
      if (++registryWrites === 1) {
        if (parentRun === "retired") {
          retireParent();
        }
        acknowledgedIntent.resolve();
        await releaseIntent.promise;
      }
    });
    const hostSql = observeParentSqlite();
    try {
      await withRequesterTestAuthority(requesterTurnRunId, requesterSessionKey, async (retire) => {
        retireParent = retire;
        const yielding = yieldTool.execute("yield-parent", {});
        await acknowledgedIntent.waitBefore(
          yielding,
          "Yield completed before the native acknowledgement handoff",
        );
        expect(onYield).not.toHaveBeenCalled();
        expect(
          children.map((child) => subagentRuns.get(child.runId)?.requesterTurnYielded),
        ).toEqual([undefined, undefined]);
        releaseIntent.resolve();
        await expect(yielding).resolves.toMatchObject({ details: { status: "yielded" } });
        const result = await withLocalSessionPlacementTurnSettlement(
          {
            sessionId: `${requesterSessionKey}-session`,
            sessionKey: requesterSessionKey,
            agentId: "main",
            runId: requesterTurnRunId,
          },
          async () => ({
            acceptedSessionSpawns: children,
            meta: {
              durationMs: 1,
              yielded: true,
              executionTrace: { runner: "cli", attempts: [], fallbackUsed: false },
            },
          }),
          {},
        );
        expect(result.requesterContinuationSettled).toBe(true);
        expect(registryWrites).toBe(1);
      });
    } finally {
      releaseIntent.resolve();
      hostSql.restore();
      worker.mockRestore();
    }
    expect(onYield).toHaveBeenCalledOnce();
    await mutateSubagentRuns([previousRunId], (rows) => {
      const next = structuredClone(expectDefined(rows.get(previousRunId), "paused child"));
      expect(markSubagentRunPausedAfterYield({ entry: next })).toBe(true);
      return { value: undefined, postimages: new Map([[next.runId, next]]) };
    });
    const complete = async (runId: string, sessionKey: string, text: string) => {
      const announceEntered = createDeferred();
      fixture.announce.mockImplementationOnce(async (run) => {
        expect(run).toMatchObject({
          runId,
          requesterSessionKey,
          requesterTurnRunId,
          requesterTurnYielded: true,
          completion: { terminalReply: { disposition: "visible", text } },
        });
        announceEntered.resolve();
      });
      const settleRootWork = observeRootWork();
      emitAgentEvent({
        runId,
        sessionKey,
        stream: "lifecycle",
        data: {
          phase: "end",
          endedAt: Date.now(),
          terminalReply: { disposition: "visible", text },
        },
      });
      await announceEntered.promise;
      await settleRootWork();
      await fixture.settle();
    };
    await complete(siblingRunId, siblingSessionKey, "Sibling result is ready.");
    expectCompletedRun(siblingRunId, "Sibling result is ready.");
    expect(fixture.announce).toHaveBeenCalledTimes(1);
    expect(subagentRuns.get(siblingRunId)?.delivery?.status).toBe("delivered");
    expectWaitingParent(previousRunId);

    const followup = "Read the completed tool outputs and finish the existing task.";
    expect(
      await reactivateCompletedSubagentSession({
        sessionKey: childSessionKey,
        runId: nextRunId,
        task: followup,
        gatewayContextResolver: context.resolveGatewayContext,
        session: {
          cfg: getRuntimeConfig(),
          activeSessionAgentId: "main",
          sessionEntry:
            loadSessionEntry({ agentId: "main", sessionKey: childSessionKey }) ?? undefined,
        },
      }),
    ).toBe(true);
    expect(subagentRuns.has(previousRunId)).toBe(false);
    const resumed = expectDefined(subagentRuns.get(nextRunId), "resumed child");
    expect(resumed).toMatchObject({
      task: followup,
      taskRunId: previousRunId,
      requesterSessionKey,
    });
    expect(resumed.pauseReason).toBeUndefined();
    expectWaitingParent(nextRunId);

    await complete(nextRunId, childSessionKey, "Recovered child consumed its tool results.");
    expectCompletedRun(nextRunId, "Recovered child consumed its tool results.");
    expect(fixture.announce).toHaveBeenCalledTimes(2);
    expect(subagentRuns.get(nextRunId)?.delivery?.status).toBe("delivered");
    expect(hostSql.counts).toEqual(emptySqliteCounts());
  },
);

it.each(["runtime owner", "state source"] as const)(
  "retains the committed outcome after %s replacement",
  async (retirement) => {
    await writeSubagentSessionEntry({
      stateDir: fixture.stateDir,
      agentId: "main",
      sessionKey: "agent:main:main",
      defaultSessionId: "agent:main:main-session",
    });
    const { requesterSessionKey, requesterTurnRunId, runId, entry, onYield, tool } =
      await createInitialYieldFixture("initial-retirement");
    let retireRequester = () => {};
    const acknowledged = createTestCheckpoint();
    const releaseAcknowledgement = createDeferred();
    let committed = false;
    let writes = 0;
    let closing: Promise<void> | undefined;
    const worker = interceptRegistryWrites(async () => {
      writes += 1;
      if (!committed) {
        committed = true;
        if (retirement === "runtime owner") {
          retireRequester();
        } else {
          closing = closeOpenClawStateDatabaseAsync();
        }
        acknowledged.resolve();
        await releaseAcknowledgement.promise;
      }
    });
    const first = withRequesterTestAuthority(
      requesterTurnRunId,
      requesterSessionKey,
      async (retire) => {
        retireRequester = retire;
        return await tool.execute("yield-retired-owner", {});
      },
    ).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    );
    try {
      await acknowledged.waitBefore(
        first,
        "Initial write did not reach its held native acknowledgement",
      );
      releaseAcknowledgement.resolve();
      const outcome = await first;
      expect(outcome).toMatchObject(
        retirement === "runtime owner"
          ? { result: { details: { status: "yielded" } } }
          : { error: { outcome: "committed", publication: "superseded" } },
      );
      expect(committed).toBe(true);
      await closing;
      expect(writes).toBe(1);
      expect(onYield).toHaveBeenCalledTimes(retirement === "runtime owner" ? 1 : 0);
      expect(entry.requesterTurnYielded).toBeUndefined();
      if (retirement === "runtime owner") {
        expect(subagentRuns.get(runId)?.requesterTurnYielded).toBe(true);
        expect(
          resumeCronRight({
            runId: "continuation",
            sessionKey: requesterSessionKey,
            agentId: "main",
            resumesRunId: requesterTurnRunId,
            readSession: () =>
              loadSessionEntry({ agentId: "main", sessionKey: requesterSessionKey }),
          }),
        ).toBeUndefined();
      }
    } finally {
      releaseAcknowledgement.resolve();
      await first;
      await closing;
      worker.mockRestore();
    }
    expect(loadSubagentRegistryFromSqlite().get(runId)?.requesterTurnYielded).toBe(true);
  },
);

it("retains an unknown initial intent until canonical worker restore reconciles the row", async () => {
  const { requesterTurnRunId, runId, entry, onYield, tool } =
    await createInitialYieldFixture("unknown-initial");
  const nativePersistence = await vi.importActual<
    typeof import("../../agents/subagents/registry/subagent-registry-persistence.js")
  >("../../agents/subagents/registry/subagent-registry-persistence.js");
  let writes = 0;
  const worker = vi
    .spyOn(stateWorker, "runOpenClawStateWorkerOperation")
    .mockImplementationOnce(async () => {
      writes += 1;
      throw new SqliteWorkerError("Initial write outcome unavailable", "outcome-unknown");
    });
  try {
    await expect(tool.execute("yield-unknown", {})).rejects.toMatchObject({ outcome: "unknown" });
    expect(onYield).not.toHaveBeenCalled();
    expect(entry.requesterTurnYielded).toBeUndefined();
    await expect(mutateSubagentRuns([runId], () => ({ value: undefined }))).rejects.toMatchObject({
      outcome: "unknown",
    });
    expect(writes).toBe(1);
  } finally {
    worker.mockRestore();
    await closeOpenClawStateDatabaseAsync();
  }
  const restoredSql = observeParentSqlite();
  try {
    await nativePersistence.restoreSubagentRunsFromDisk({ runs: subagentRuns });
  } finally {
    restoredSql.restore();
  }
  expect(restoredSql.counts).toEqual(emptySqliteCounts());
  expect(subagentRuns.get(runId)).not.toBe(entry);
  expect(subagentRuns.get(runId)).toMatchObject({ requesterTurnRunId });
  expect(subagentRuns.get(runId)?.requesterTurnYielded).toBeUndefined();
  expect(onYield).not.toHaveBeenCalled();
});

const steeredSessionKey = "agent:main:main";
const signedIn = (profileId: string) => ({
  operatorAuthority: createTestOperatorAuthority({ profileId, scopes: ["operator.write"] }),
});
const sender = (senderId: string) => ({
  requesterOrigin: {
    sessionKey: steeredSessionKey,
    messageProvider: "discord",
    accountId: "default",
    senderId,
  },
});
const annaSignedIn: Pick<SubagentRunRecord, "requesterOperatorSource" | "requesterSourcePolicy"> = {
  requesterOperatorSource: {
    kind: "channel",
    snapshot: {
      profileId: "anna",
      scopes: ["operator.write"],
      reference: { version: 1, id: "3b241101-e2bb-4255-8caf-4136c566a962" },
    },
  },
  requesterSourcePolicy: { sender: {} },
};
const annaUnsigned = {
  requesterSourcePolicy: {
    sender: { messageProvider: "discord", accountId: "default", senderId: "1" },
  },
};

it.each([
  ["the same signed-in person", annaSignedIn, signedIn("anna"), true],
  ["another signed-in person", annaSignedIn, signedIn("bob"), false],
  ["a person without a sign-in", annaSignedIn, sender("2"), false],
  ["the same sender", annaUnsigned, sender("1"), true],
  ["another sender", annaUnsigned, sender("2"), false],
  ["a signed-in person after a sender", annaUnsigned, signedIn("bob"), false],
] as const)(
  "%s who steers a running helper waits for its result only with their own access",
  async (_name, started, caller, waits) => {
    const child = createSubagentRunRecord({
      runId: "steered-child",
      requesterSessionKey: steeredSessionKey,
      requesterAgentId: "main",
      requesterTurnRunId: "annas-turn",
      requesterTurnYielded: true,
      expectsCompletionMessage: true,
      ...started,
    });
    await mutateSubagentRuns([child.runId], () => ({
      value: undefined,
      postimages: new Map([[child.runId, child]]),
    }));

    const receipt = await claimSteeredHelper({
      expected: subagentRuns.get(child.runId)!,
      requesterSessionKey: steeredSessionKey,
      requesterAgentId: "main",
      requesterTurnRunId: "later-turn",
      caller,
    } as Parameters<typeof claimSteeredHelper>[0]);

    expect(receipt?.expectsCompletionMessage).toBe(waits);
    for (const row of [
      subagentRuns.get(child.runId),
      loadSubagentRegistryFromSqlite().get(child.runId),
    ]) {
      expect(row?.requesterTurnRunId).toBe(waits ? "later-turn" : "annas-turn");
      expect(row?.requesterTurnYielded).toBe(waits ? undefined : true);
    }
  },
);
