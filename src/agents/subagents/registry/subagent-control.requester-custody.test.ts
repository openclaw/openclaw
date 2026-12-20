// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it, vi } from "vitest";
import { enqueueFollowupRun } from "../../../auto-reply/reply/queue.js";
import {
  createDrainRecorder,
  createQueueTestRun,
  drainRecordedQueue,
} from "../../../auto-reply/reply/queue.test-helpers.js";
import { clearSessionQueues } from "../../../auto-reply/reply/queue/cleanup.js";
import { getExistingFollowupQueue } from "../../../auto-reply/reply/queue/state.js";
import { getRuntimeConfig } from "../../../config/config.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import {
  captureExecRequestOwners,
  withExecRequestOwners,
  withExecRequestTurn,
} from "../../../infra/exec-request-context.js";
import {
  beginSessionEffect,
  captureSessionTarget,
} from "../../../sessions/session-controller.lifecycle.js";
import { retireSessionControllerInput } from "../../../sessions/session-controller.mailbox.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { mergeAcceptedSessionSpawnsForRun } from "../../accepted-session-spawn.js";
import { createOperationalRunInstanceRef } from "../../operational-run-instance.js";
import { reserveSubagentCompletionControllerSource } from "../announce/subagent-announce-controller-source.js";
import { abortControlledSubagents } from "../cancel-descendants.js";
import { mutateSubagentRunForKill } from "./subagent-control-kill-runtime.js";
import { captureExecRequestSubagentSelection } from "./subagent-control-scope.js";
import { prepareSubagentKillSession } from "./subagent-control-session.js";
import {
  createControlRunFixture,
  controlController,
  expectControlIdle,
} from "./subagent-control.fixtures.test-support.js";
import { killAllControlledSubagentRuns } from "./subagent-control.js";
import { hasSubagentControllerInput } from "./subagent-controller-inputs.js";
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

async function seedRequesterChild(prefix: string) {
  const parent = await seed(`${prefix}-parent`);
  const child = await seed(`${prefix}-child`, {
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  return { parent, child };
}

function stopRequester(
  parent: { runId: string; sessionKey: string },
  options: Pick<Parameters<typeof abortControlledSubagents>[0], "beforeKill"> = {},
) {
  return abortControlledSubagents({
    cfg: getRuntimeConfig(),
    sessionKey: parent.sessionKey,
    agentId: "main",
    requesterTurnRunId: parent.runId,
    ...options,
  });
}

function captureRequesterSelection(
  parent: { runId: string; sessionKey: string },
  runId = parent.runId,
  owners: Parameters<typeof captureExecRequestSubagentSelection>[0]["owners"] = [],
) {
  return captureExecRequestSubagentSelection({
    cfg: getRuntimeConfig(),
    controller: {
      ...controlController,
      controllerSessionKey: parent.sessionKey,
      callerSessionKey: parent.sessionKey,
    },
    requesterTurnRunId: runId,
    owners,
  });
}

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

it.each(["returned", "adopted", "queued follow-up", "queued during Stop"] as const)(
  "keeps exact Stop with its %s requester child",
  async (state) => {
    const { parent, child } = await seedRequesterChild("custody");
    const queued = state.startsWith("queued");
    const target = captureSessionTarget({
      storeScope: child.storePath,
      sessionKey: child.sessionKey,
      agentId: "main",
      incarnation: child.sessionId,
    });
    let followup: ReturnType<typeof createQueueTestRun> | undefined;
    const addFollowup = async () => {
      await register("queued-follow-up", child.storePath, {
        childSessionKey: child.sessionKey,
        requesterSessionKey: parent.sessionKey,
        requesterTurnRunId: "another-requester",
        queued: true,
      });
      followup = createQueueTestRun(
        { prompt: "Queued child follow-up" },
        {
          agentId: "main",
          sessionKey: child.sessionKey,
          sessionId: child.sessionId,
          config: getRuntimeConfig(),
        },
      );
      enqueueFollowupRun(
        child.sessionKey,
        followup,
        { mode: "followup", debounceMs: 0 },
        "none",
        undefined,
        false,
      );
      expect(getExistingFollowupQueue(child.sessionKey, target)?.items).toContain(followup);
    };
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
      if (state !== "adopted") {
        await returnChild(parent, child.runId);
      }
      if (state === "queued follow-up") {
        await addFollowup();
      }
      const result = await stopRequester(parent, {
        beforeKill:
          state === "adopted"
            ? async () => {
                await returnChild(parent, child.runId);
                await adoptChild(parent, child.runId, "replacement-parent");
                return true;
              }
            : state === "queued during Stop"
              ? async () => {
                  await addFollowup();
                  return true;
                }
              : undefined,
      });
      if (state !== "adopted") {
        expect(result).toMatchObject({ killed: 1 });
        expect(interrupted).toHaveBeenCalledOnce();
        if (queued) {
          expect(subagentRuns.get("queued-follow-up")).toMatchObject({
            execution: { status: "queued" },
          });
          expect(subagentRuns.get("queued-follow-up")?.killIntent).toBeUndefined();
          expect(getExistingFollowupQueue(child.sessionKey, target)?.items).toContain(followup);
          const input = expectDefined(followup?.controllerInput, "queued follow-up input");
          const recorder = createDrainRecorder();
          await drainRecordedQueue(child.sessionKey, recorder.runFollowup, recorder.done);
          await input.settlement.promise;
          expect(recorder.calls.map((run) => run.prompt)).toEqual(["Queued child follow-up"]);
        }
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
      clearSessionQueues([child.sessionKey, child.sessionId], "reset", target);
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
    const selection = captureRequesterSelection(
      parent,
      parent.runId,
      captureExecRequestOwners(identity) ?? [],
    );
    await returnChild(parent, child.runId);
    await adoptChild(parent, child.runId, "command-replacement-parent");
    expect(
      selection.ownsRoot(expectDefined(subagentRuns.get(child.runId), "command-owned child")),
    ).toBe(true);
  });
  expectControlIdle();
});

it.each(["prepare", "run", "write"] as const)(
  "releases an unaccepted claim superseded during %s without withdrawing work",
  async (phase) => {
    const { parent, child } = await seedRequesterChild("superseded");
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
    const pending =
      phase === "write"
        ? expectDefined(
            await reserveSubagentCompletionControllerSource(entry),
            "pending completion",
          )
        : undefined;
    if (pending) {
      expect(hasSubagentControllerInput(entry)).toBe(true);
    }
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
          session: {
            ...session,
            withPublication<T>(run: () => Promise<T>) {
              if (phase === "write") {
                subagentRuns.releaseCompletionAuthority(entry);
              }
              return session.withPublication(run);
            },
          },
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
      expect(subagentRuns.get(child.runId)?.killIntent).toBeUndefined();
      expect(result).toMatchObject({ killed: false, superseded: true });
      expect(loadSubagentRegistryFromSqlite().get(child.runId)?.killIntent).toBeUndefined();
      expect(withdraw).not.toHaveBeenCalled();
      expect(pending?.abortSignal.aborted ?? false).toBe(false);
    } finally {
      claiming.mockRestore();
      if (pending) {
        retireSessionControllerInput(pending);
        await pending.settlement.promise;
      }
      await session.release();
    }
    expectControlIdle();
  },
);

it("finishes a returned child's registry-only kill and session abort marker", async () => {
  const { parent, child } = await seedRequesterChild("registry");
  await returnChild(parent, child.runId);
  const result = await stopRequester(parent);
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
  const selection = captureRequesterSelection(parent, runId);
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

it.each([
  "captured",
  "late",
  "foreign late",
  "anonymous late",
  "anonymous exact late",
  "anonymous newer parent",
  "adopted helper",
  "retired",
  "replacement",
] as const)("keeps a returned child's helper cancellation bounded after %s", async (mode) => {
  const { parent, child } = await seedRequesterChild("tree");
  const late = mode.endsWith("late");
  const anonymous = mode.startsWith("anonymous");
  type Run = typeof child;
  const admissions: Awaited<ReturnType<typeof beginSessionEffect>>[] = [];
  const retirements: Promise<unknown>[] = [];
  const interrupted = new Map<string, ReturnType<typeof vi.fn>>();
  const start = async (run: Run) => {
    const interrupt = vi.fn(() => {
      if (mode === "retired" && run.runId === child.runId) {
        const retirement = mutateSubagentRuns([run.runId], () => ({
          value: undefined,
          postimages: new Map([[run.runId, null]]),
        }));
        retirements.push(retirement);
        void retirement.finally(() => admission.release()).catch(() => {});
      } else {
        admission.release();
      }
      return { runId: run.runId };
    });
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
      onInterrupt: interrupt,
    });
    admissions.push(admission);
    interrupted.set(run.runId, interrupt);
  };
  const addHelper = async () => {
    const helper = await seed("tree-helper", {
      requesterSessionKey: child.sessionKey,
      requesterTurnRunId: anonymous
        ? undefined
        : mode === "foreign late"
          ? "another-helper-requester"
          : child.runId,
      expectsCompletionMessage: true,
    });
    await start(helper);
    return helper;
  };
  const terminate = subagentRegistry.markSubagentRunTerminated;
  const claiming = subagentRegistry.claimSubagentRunKill;
  let helper: Run | undefined;
  let leaf: Run | undefined;
  const termination = vi
    .spyOn(subagentRegistry, "markSubagentRunTerminated")
    .mockImplementation(async (params) => {
      if (late && params.runId === child.runId && !helper) {
        helper = await addHelper();
      }
      return terminate(params);
    });
  const claim = vi
    .spyOn(subagentRegistry, "claimSubagentRunKill")
    .mockImplementation(async (params) => {
      if (mode === "adopted helper" && params.runId === helper?.runId) {
        await adoptChild(child, helper.runId, "replacement-helper-requester");
      }
      if (mode === "replacement" && params.runId === leaf?.runId) {
        await register("replacement-root", child.storePath, {
          childSessionKey: child.sessionKey,
          requesterSessionKey: parent.sessionKey,
          requesterTurnRunId: "replacement-requester",
          expectsCompletionMessage: true,
        });
      }
      return claiming(params);
    });
  try {
    await start(child);
    if (mode === "anonymous newer parent") {
      await register("newer-parent", child.storePath, {
        childSessionKey: child.sessionKey,
        requesterSessionKey: parent.sessionKey,
        requesterTurnRunId: "another-parent-requester",
      });
    }
    if (!late) {
      helper = await addHelper();
    }
    if (mode === "adopted helper") {
      await returnChild(child, helper!.runId);
    }
    if (mode === "replacement") {
      leaf = await seed("tree-leaf", {
        requesterSessionKey: helper!.sessionKey,
        requesterTurnRunId: helper!.runId,
        expectsCompletionMessage: true,
      });
      await start(leaf);
    }
    await returnChild(parent, child.runId);
    const result =
      mode === "anonymous late"
        ? await abortControlledSubagents({
            cfg: getRuntimeConfig(),
            sessionKey: parent.sessionKey,
            agentId: "main",
          })
        : await stopRequester(parent);
    const spared =
      mode === "adopted helper" || mode === "foreign late" || mode === "anonymous newer parent";
    expect(result?.killed).toBe(spared ? 1 : 2);
    if (spared) {
      expect(interrupted.get(helper!.runId)).not.toHaveBeenCalled();
      expect(subagentRuns.get(helper!.runId)?.killIntent).toBeUndefined();
    } else if (mode === "replacement") {
      expect(interrupted.get(leaf!.runId)).not.toHaveBeenCalled();
      expect(subagentRuns.get(leaf!.runId)?.killIntent).toBeUndefined();
    } else {
      expect(subagentRuns.get(helper!.runId)?.execution.status).toBe("terminal");
    }
  } finally {
    termination.mockRestore();
    claim.mockRestore();
    for (const admission of admissions) {
      admission.release();
    }
    await Promise.all(retirements);
  }
  expectControlIdle();
});

it("detaches a visible child's requester after a legitimate parent handoff", async () => {
  const parent = await seed("visible-parent");
  const child = await seed("visible-child", {
    childSessionKey: "agent:main:dashboard:visible-child",
    requesterSessionKey: parent.sessionKey,
    requesterTurnRunId: parent.runId,
    expectsCompletionMessage: true,
  });
  const selection = captureRequesterSelection(parent);
  const result = await killAllControlledSubagentRuns({
    cfg: getRuntimeConfig(),
    controller: controlController,
    runs: selection.runs,
    requestSelection: selection,
    suppressTaskDelivery: true,
    beforeKill: async () => {
      await returnChild(parent, child.runId, true);
      return true;
    },
  });
  expect(result).toMatchObject({ killed: 0, continuationRetired: true });
  expect(subagentRuns.get(child.runId)).toMatchObject({
    execution: { status: "running" },
    expectsCompletionMessage: false,
  });
  expect(subagentRuns.get(child.runId)?.requesterSettleWake).toBeUndefined();
  expectControlIdle();
});

it("reports the terminal wake it retired after requester custody disappears", async () => {
  const { parent, child } = await seedRequesterChild("terminal");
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
  const result = await stopRequester(parent);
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
    const selection = captureRequesterSelection(parent);
    expect(selection.runs).toEqual([]);
    expect(list).not.toHaveBeenCalled();
  } finally {
    list.mockRestore();
  }
  expectControlIdle();
});

it.each(["yielded", "pause", "bound pause"] as const)(
  "tracks requester ownership for %s wakes",
  async (mode) => {
    const { parent, child } = await seedRequesterChild("wake-custody");
    await returnChild(parent, child.runId, true);
    if (mode !== "yielded") {
      await mutateSubagentRuns([child.runId], (rows) => {
        const current = expectDefined(rows.get(child.runId), "paused child");
        return {
          value: undefined,
          postimages: new Map([
            [
              child.runId,
              {
                ...current,
                requesterTurnRunId:
                  mode === "bound pause" ? parent.runId : current.requesterTurnRunId,
                pauseReason: "sessions_yield",
                execution: {
                  ...current.execution,
                  status: "terminal" as const,
                  endedAt: Date.now(),
                  outcome: { status: "ok" as const },
                },
                requesterSettleWake: {
                  ...expectDefined(current.requesterSettleWake, "pause wake"),
                  pauseNotice: { acknowledgment: "Paused" },
                },
              },
            ],
          ]),
        };
      });
    }
    const entry = expectDefined(subagentRuns.get(child.runId), "yielded child");
    const wake = expectDefined(entry.requesterSettleWake, "requester wake");
    const { runId } = buildRequesterSettleWakeIdentity({
      requesterSessionKey: parent.sessionKey,
      requesterAgentId: "main",
      batchRunIds: wake.batchRunIds ?? [child.runId],
      rearmGeneration: wake.rearmGeneration,
      retainedWake: wake,
      pause: mode !== "yielded",
      hasPrivateCompletion: entry.completionTarget === "parent",
    });
    const selection = captureRequesterSelection(parent, runId);
    expect(selection.runs.map((row) => row.runId)).toContain(child.runId);
    expect(selection.ownsRoot(entry)).toBe(true);
    if (mode !== "bound pause") {
      await adoptChild(parent, child.runId, "wake-replacement-parent");
      expect(
        selection.ownsRoot(expectDefined(subagentRuns.get(child.runId), "adopted wake child")),
      ).toBe(false);
    }
    expectControlIdle();
  },
);

it("rechecks adoption queued before the kill claim is written", async () => {
  const { parent, child } = await seedRequesterChild("claim-custody");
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
    const result = await stopRequester(parent, {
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
