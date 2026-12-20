// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../../config/config.js";
import {
  captureExecRequestOwners,
  withExecRequestOwners,
  withExecRequestTurn,
} from "../../../infra/exec-request-context.js";
import { beginSessionEffect } from "../../../sessions/session-controller.lifecycle.js";
import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import { abortControlledSubagents } from "../cancel-descendants.js";
import { captureExecRequestSubagentSelection } from "./subagent-control-scope.js";
import {
  createControlRunFixture,
  controlController,
  expectControlIdle,
} from "./subagent-control.fixtures.test-support.js";
import { subagentRuns } from "./subagent-registry-memory.js";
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
  childRunId: string,
  yielded = false,
) {
  const entry = expectDefined(subagentRuns.get(childRunId), "returning child");
  const instance = createOperationalRunInstanceRef(parent.runId);
  const receipt = {
    runId: entry.taskRunId ?? entry.runId,
    childSessionKey: entry.childSessionKey,
    expectsCompletionMessage: true,
  };
  const run = <T>(work: () => T) => work();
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
  mergeAcceptedSessionSpawnsForRun(instance, [receipt]);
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
    ).toBe(1);
  }
  expect(
    await settleRequesterTurnAfterSessionSpawns({
      requesterSessionKey: parent.sessionKey,
      requesterAgentId: "main",
      requesterTurnRunId: parent.runId,
      requesterYielded: yielded,
      acceptedSessionSpawns: [receipt],
      runs: subagentRuns,
      transfer: createRequesterInitialTransferFixture(subagentRuns),
      schedule() {},
    }),
  ).toBe(true);
  expect(subagentRuns.get(childRunId)?.requesterTurnRunId).toBeUndefined();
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
    await abortControlledSubagents({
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
