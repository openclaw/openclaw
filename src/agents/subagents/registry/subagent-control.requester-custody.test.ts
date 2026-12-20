// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../../config/config.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import {
  captureExecRequestOwners,
  withExecRequestOwners,
  withExecRequestTurn,
} from "../../../infra/exec-request-context.js";
import { beginSessionEffect } from "../../../sessions/session-controller.lifecycle.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import { abortControlledSubagents } from "../cancel-descendants.js";
import { mutateSubagentRunForKill } from "./subagent-control-kill-runtime.js";
import { captureExecRequestSubagentSelection } from "./subagent-control-scope.js";
import { prepareSubagentKillSession } from "./subagent-control-session.js";
import {
  createControlRunFixture,
  controlController,
  expectControlIdle,
} from "./subagent-control.fixtures.test-support.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import * as registryRead from "./subagent-registry-read.js";
import {
  adoptSubagentRunForRequesterTurnInRuns,
  markRequesterTurnYieldedInRuns,
  settleRequesterTurnAfterSessionSpawns,
} from "./subagent-registry-requester-yield.js";
import { createRequesterInitialTransferFixture } from "./subagent-registry-requester-yield.test-support.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import * as subagentRegistry from "./subagent-registry.js";
import { buildRequesterSettleWakeIdentity } from "./subagent-requester-settle-identity.js";

const fixture = useSubagentControlFixture();
const { seed, register, writeSession } = createControlRunFixture(() => fixture.stateDir);

async function returnChild(
  parent: { runId: string; sessionKey: string },
  childRunId: string | string[],
  yielded = false,
) {
  const ids = typeof childRunId === "string" ? [childRunId] : childRunId;
  const entries = ids.map((id) => expectDefined(subagentRuns.get(id), "returning child"));
  const instance = createOperationalRunInstanceRef(parent.runId);
  const receipts = entries.map((entry) => ({
    runId: entry.taskRunId ?? entry.runId,
    childSessionKey: entry.childSessionKey,
    expectsCompletionMessage: true,
  }));
  const run = <T>(work: () => T) => work();
  for (const entry of entries) {
    subagentRuns.bindCompletionAuthority(
      entry,
      {
        operatorAuthority: undefined,
        scopes: [],
        requesterOrigin: undefined,
        signal: new AbortController().signal,
        assertCurrent() {},
        release() {},
        run,
        runWithRequester: run,
      },
      instance,
      { runId: parent.runId },
    );
  }
  mergeAcceptedSessionSpawnsForRun(instance, receipts);
  if (yielded) {
    expect(
      await markRequesterTurnYieldedInRuns({
        requesterSessionKey: parent.sessionKey,
        requesterAgentId: "main",
        requesterTurnRunId: parent.runId,
        preparedAuthority: null,
        runs: subagentRuns,
        transfer: createRequesterInitialTransferFixture(subagentRuns),
      }),
    ).toBe(entries.length);
  }
  expect(
    await settleRequesterTurnAfterSessionSpawns({
      requesterSessionKey: parent.sessionKey,
      requesterAgentId: "main",
      requesterTurnRunId: parent.runId,
      requesterYielded: yielded,
      acceptedSessionSpawns: receipts,
      runs: subagentRuns,
      transfer: createRequesterInitialTransferFixture(subagentRuns),
      schedule() {},
    }),
  ).toBe(true);
  for (const id of ids) {
    expect(subagentRuns.get(id)?.requesterTurnRunId).toBeUndefined();
  }
}

async function adoptChild(
  parent: { sessionKey: string },
  childRunId: string,
  requesterRunId: string,
) {
  const instance = createOperationalRunInstanceRef(requesterRunId);
  const receipt = await adoptSubagentRunForRequesterTurnInRuns({
    expected: expectDefined(subagentRuns.get(childRunId), "adopted child"),
    requesterSessionKey: parent.sessionKey,
    requesterAgentId: "main",
    requesterTurnRunId: requesterRunId,
    requesterRunInstance: instance,
    assertCurrent() {},
    runs: subagentRuns,
  });
  mergeAcceptedSessionSpawnsForRun(instance, [expectDefined(receipt, "adoption receipt")]);
}

it.each(["returned", "adopted"] as const)(
  "keeps exact Stop with its %s requester child",
  async (state) => {
    const parent = await seed("custody-parent");
    const child = await seed("custody-child", {
      requesterSessionKey: parent.sessionKey,
      requesterTurnRunId: parent.runId,
      expectsCompletionMessage: true,
    });
    const interrupted = vi.fn(() => {
      admission.release();
      return { runId: child.runId };
    });
    const admission = await beginSessionEffect({
      scope: child.storePath,
      identities: [child.sessionKey, child.sessionId],
      run: {
        runId: child.runId,
        sessionKey: child.sessionKey,
        sessionId: child.sessionId,
        agentId: "main",
      },
      assertAllowed() {},
      onInterrupt: interrupted,
    });
    try {
      if (state === "returned") {
        await returnChild(parent, child.runId);
      }
      const result = await abortControlledSubagents({
        cfg: getRuntimeConfig(),
        sessionKey: parent.sessionKey,
        agentId: "main",
        requesterTurnRunId: parent.runId,
        beforeKill:
          state === "adopted"
            ? async () => {
                await returnChild(parent, child.runId);
                await adoptChild(parent, child.runId, "replacement-parent");
                return true;
              }
            : undefined,
      });
      if (state === "returned") {
        expect(result).toMatchObject({ killed: 1 });
        expect(interrupted).toHaveBeenCalledOnce();
      } else {
        expect(interrupted).not.toHaveBeenCalled();
        expect(subagentRuns.get(child.runId)).toMatchObject({
          requesterTurnRunId: "replacement-parent",
          execution: { status: "running" },
        });
        expect(subagentRuns.get(child.runId)?.killIntent).toBeUndefined();
      }
    } finally {
      admission.release();
    }
    expectControlIdle();
  },
);

it("retains separately captured command ownership after requester adoption", async () => {
  const parent = await seed("command-custody-parent");
  const identity = { runId: parent.runId, sessionKey: parent.sessionKey, agentId: "main" };
  await withExecRequestTurn({ identity }, async () => {
    const child = {
      runId: "command-custody-child",
      sessionKey: "agent:main:subagent:command-custody-child",
    };
    const storePath = await writeSession(child.runId);
    await register(
      child.runId,
      storePath,
      {
        childSessionKey: child.sessionKey,
        requesterSessionKey: parent.sessionKey,
        requesterTurnRunId: parent.runId,
        expectsCompletionMessage: true,
      },
      withExecRequestOwners({}, captureExecRequestOwners(identity)),
    );
    const selection = captureExecRequestSubagentSelection({
      cfg: getRuntimeConfig(),
      controller: {
        ...controlController,
        controllerSessionKey: parent.sessionKey,
        callerSessionKey: parent.sessionKey,
      },
      requesterTurnRunId: parent.runId,
      owners: captureExecRequestOwners(identity) ?? [],
    });
    await returnChild(parent, child.runId);
    await adoptChild(parent, child.runId, "command-replacement-parent");
    expect(
      selection.ownsRoot(expectDefined(subagentRuns.get(child.runId), "command-owned child")),
    ).toBe(true);
  });
  expectControlIdle();
});

it.each(["prepare", "run"] as const)(
  "releases an unaccepted claim superseded during %s without withdrawing work",
  async (phase) => {
    const parent = await seed("superseded-parent");
    const child = await seed("superseded-child", {
      requesterSessionKey: parent.sessionKey,
      requesterTurnRunId: parent.runId,
      expectsCompletionMessage: true,
    });
    await returnChild(parent, child.runId);
    const entry = expectDefined(subagentRuns.get(child.runId), "returned child");
    const session = await prepareSubagentKillSession(
      getRuntimeConfig(),
      child.sessionKey,
      () => {},
      entry.execution.transcriptTarget,
      entry.childAgentId,
      entry.childSessionIdentity,
      entry,
    );
    const withdraw = vi.fn();
    const claim = subagentRegistry.claimSubagentRunKill;
    const claiming = vi
      .spyOn(subagentRegistry, "claimSubagentRunKill")
      .mockImplementationOnce(async (params) => {
        const result = await claim(params);
        if (phase === "prepare") {
          subagentRuns.releaseCompletionAuthority(entry);
        }
        return result;
      });
    let refreshes = 0;
    try {
      const result = await mutateSubagentRunForKill(
        {
          entry,
          session,
          stateContext: captureOpenClawStateWorkerContext(),
          cancellationControl: { assertCurrent() {} },
          isCurrent: (current) => subagentRuns.resolveRequesterRunId(current) === parent.runId,
          withdrawQueuedReservation: withdraw,
          refreshDescendants: async () => {
            if (++refreshes === 2 && phase === "run") {
              subagentRuns.releaseCompletionAuthority(entry);
            }
            return 0;
          },
        },
        () => undefined,
        { accepted: false },
        () => {},
      );
      expect(result).toMatchObject({ killed: false, superseded: true });
      expect(subagentRuns.get(child.runId)?.killIntent).toBeUndefined();
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.killIntent).toBeUndefined();
      expect(withdraw).not.toHaveBeenCalled();
    } finally {
      claiming.mockRestore();
      await session.release();
    }
    expectControlIdle();
  },
);

it("finishes a returned child's registry-only kill and session abort marker", async () => {
  const parent = await seed("registry-parent");
  const child = await seed("registry-child", {
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  await returnChild(parent, child.runId);
  const result = await abortControlledSubagents({
    cfg: getRuntimeConfig(),
    sessionKey: parent.sessionKey,
    agentId: "main",
    requesterTurnRunId: parent.runId,
  });
  expect(result).toMatchObject({ killed: 1, status: "ok" });
  expect(
    loadSessionEntry({ storePath: child.storePath, sessionKey: child.sessionKey })?.abortedLastRun,
  ).toBe(true);
  expectControlIdle();
});

it("keeps an unchanged sibling in a captured generated wake after retirement", async () => {
  const parent = await seed("batch-parent");
  const children = await Promise.all(
    ["a", "b"].map((id) =>
      seed(`batch-${id}`, {
        requesterSessionKey: parent.sessionKey,
        requesterTurnRunId: parent.runId,
        expectsCompletionMessage: true,
      }),
    ),
  );
  await returnChild(
    parent,
    children.map((child) => child.runId),
    true,
  );
  const first = expectDefined(subagentRuns.get(children[0]!.runId), "first child");
  const second = expectDefined(subagentRuns.get(children[1]!.runId), "second child");
  const wake = expectDefined(second.requesterSettleWake, "shared wake");
  const { runId } = buildRequesterSettleWakeIdentity({
    requesterSessionKey: parent.sessionKey,
    requesterAgentId: "main",
    batchRunIds: expectDefined(wake.batchRunIds, "batch"),
    rearmGeneration: wake.rearmGeneration,
    retainedWake: wake,
    hasPrivateCompletion: second.completionTarget === "parent",
  });
  const selection = captureExecRequestSubagentSelection({
    cfg: getRuntimeConfig(),
    controller: {
      ...controlController,
      controllerSessionKey: parent.sessionKey,
      callerSessionKey: parent.sessionKey,
    },
    requesterTurnRunId: runId,
    owners: [],
  });
  expect(selection.runs).toHaveLength(2);
  await subagentRegistry.markSubagentRunTerminated({
    runId: first.runId,
    reason: "killed",
    suppressTaskDelivery: true,
  });
  await subagentRegistry.retireSubagentObligations(
    expectDefined(subagentRuns.get(first.runId), "stopped first child"),
    () => {},
    { requesterNotified: true },
  );
  expect(subagentRuns.get(first.runId)?.requesterSettleWake).toBeUndefined();
  expect(selection.ownsRoot(expectDefined(subagentRuns.get(second.runId), "remaining child"))).toBe(
    true,
  );
  expectControlIdle();
});

it("stops a returned child's captured helpers after stopping the child", async () => {
  const parent = await seed("tree-parent");
  const child = await seed("tree-child", {
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  const helper = await seed("tree-helper", {
    requesterSessionKey: child.sessionKey,
    requesterTurnRunId: child.runId,
    expectsCompletionMessage: true,
  });
  const admissions = [];
  try {
    for (const run of [child, helper]) {
      const admission = await beginSessionEffect({
        scope: run.storePath,
        identities: [run.sessionKey, run.sessionId],
        run: {
          runId: run.runId,
          sessionKey: run.sessionKey,
          sessionId: run.sessionId,
          agentId: "main",
        },
        assertAllowed() {},
        onInterrupt: () => {
          admission.release();
          return { runId: run.runId };
        },
      });
      admissions.push(admission);
    }
    await returnChild(parent, child.runId);
    const result = await abortControlledSubagents({
      cfg: getRuntimeConfig(),
      sessionKey: parent.sessionKey,
      agentId: "main",
      requesterTurnRunId: parent.runId,
    });
    expect(result).toMatchObject({ status: "ok", killed: 2 });
    expect(subagentRuns.get(helper.runId)?.execution.status).toBe("terminal");
  } finally {
    for (const admission of admissions) {
      admission.release();
    }
  }
  expectControlIdle();
});

it("reports the terminal wake it retired after requester custody disappears", async () => {
  const parent = await seed("terminal-parent");
  const child = await seed("terminal-child", {
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  await returnChild(parent, child.runId, true);
  await mutateSubagentRuns([child.runId], (rows) => {
    const entry = expectDefined(rows.get(child.runId), "terminal child");
    return {
      value: undefined,
      postimages: new Map([
        [
          child.runId,
          {
            ...entry,
            execution: {
              ...entry.execution,
              status: "terminal" as const,
              endedAt: Date.now(),
              outcome: { status: "ok" as const },
            },
          },
        ],
      ]),
    };
  });
  const result = await abortControlledSubagents({
    cfg: getRuntimeConfig(),
    sessionKey: parent.sessionKey,
    agentId: "main",
    requesterTurnRunId: parent.runId,
  });
  expect(result).toMatchObject({ status: "ok", continuationRetired: true });
  expect(subagentRuns.get(child.runId)?.requesterSettleWake).toBeUndefined();
  expectControlIdle();
});

it("does not scan requester history for unrelated children without wakes", async () => {
  const parent = await seed("scan-parent");
  for (const id of ["a", "b", "c"]) {
    await seed(`scan-${id}`, {
      requesterSessionKey: parent.sessionKey,
      requesterTurnRunId: `other-${id}`,
    });
  }
  const list = vi.spyOn(registryRead, "listSubagentRunsForRequester");
  try {
    const selection = captureExecRequestSubagentSelection({
      cfg: getRuntimeConfig(),
      controller: {
        ...controlController,
        controllerSessionKey: parent.sessionKey,
        callerSessionKey: parent.sessionKey,
      },
      requesterTurnRunId: parent.runId,
      owners: [],
    });
    expect(selection.runs).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
  expectControlIdle();
});

it("keeps a generated wake selection only until its child is adopted", async () => {
  const parent = await seed("wake-custody-parent");
  const child = await seed("wake-custody-child", {
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  await returnChild(parent, child.runId, true);
  const entry = expectDefined(subagentRuns.get(child.runId), "yielded child");
  const wake = expectDefined(entry.requesterSettleWake, "requester wake");
  const { runId } = buildRequesterSettleWakeIdentity({
    requesterSessionKey: parent.sessionKey,
    requesterAgentId: "main",
    batchRunIds: wake.batchRunIds ?? [child.runId],
    rearmGeneration: wake.rearmGeneration,
    retainedWake: wake,
    hasPrivateCompletion: entry.completionTarget === "parent",
  });
  const selection = captureExecRequestSubagentSelection({
    cfg: getRuntimeConfig(),
    controller: {
      ...controlController,
      controllerSessionKey: parent.sessionKey,
      callerSessionKey: parent.sessionKey,
    },
    requesterTurnRunId: runId,
    owners: [],
  });
  expect(selection.runs.map((row) => row.runId)).toContain(child.runId);
  expect(selection.ownsRoot(entry)).toBe(true);
  await adoptChild(parent, child.runId, "wake-replacement-parent");
  expect(
    selection.ownsRoot(expectDefined(subagentRuns.get(child.runId), "adopted wake child")),
  ).toBe(false);
  expectControlIdle();
});

it("rechecks adoption queued before the kill claim is written", async () => {
  const parent = await seed("claim-custody-parent");
  const child = await seed("claim-custody-child", {
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  const interrupted = vi.fn(() => {
    admission.release();
    return { runId: child.runId };
  });
  const admission = await beginSessionEffect({
    scope: child.storePath,
    identities: [child.sessionKey, child.sessionId],
    run: {
      runId: child.runId,
      sessionKey: child.sessionKey,
      sessionId: child.sessionId,
      agentId: "main",
    },
    assertAllowed() {},
    onInterrupt: interrupted,
  });
  const claim = subagentRegistry.claimSubagentRunKill;
  const claiming = vi
    .spyOn(subagentRegistry, "claimSubagentRunKill")
    .mockImplementationOnce(async (params) => {
      const adoption = adoptChild(parent, child.runId, "claim-replacement-parent");
      const pendingClaim = claim(params);
      const [accepted, claimed] = await Promise.allSettled([adoption, pendingClaim]);
      if (accepted.status === "rejected") {
        throw accepted.reason;
      }
      if (claimed.status === "rejected") {
        throw claimed.reason;
      }
      return claimed.value;
    });
  try {
    const result = await abortControlledSubagents({
      cfg: getRuntimeConfig(),
      sessionKey: parent.sessionKey,
      agentId: "main",
      requesterTurnRunId: parent.runId,
      beforeKill: async () => {
        await returnChild(parent, child.runId);
        return true;
      },
    });
    expect(claiming).toHaveBeenCalledOnce();
    expect(result?.status).not.toBe("error");
    expect(interrupted).not.toHaveBeenCalled();
    const current = expectDefined(subagentRuns.get(child.runId), "current requester child");
    expect(current.requesterTurnRunId).toBe("claim-replacement-parent");
    expect(current.execution.status).toBe("running");
    expect(current.killIntent).toBeUndefined();
    expect(loadSubagentRegistryFromSqlite().get(child.runId)).toEqual(current);
  } finally {
    claiming.mockRestore();
    admission.release();
  }
  expectControlIdle();
});
