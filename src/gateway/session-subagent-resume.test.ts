// oxfmt-ignore
import { useSubagentControlFixture } from "../agents/subagents/registry/subagent-control.test-support.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import type { AgentWaitResult } from "../agents/run-wait.js";
import { readSubagentRunAnnounceResult } from "../agents/subagents/announce/subagent-announce-output.js";
import { resolveSubagentController } from "../agents/subagents/registry/subagent-control-scope.js";
import { killAllControlledSubagentRuns } from "../agents/subagents/registry/subagent-control.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  restoreSubagentRunsFromDisk,
} from "../agents/subagents/registry/subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "../agents/subagents/registry/subagent-registry-run-pause.js";
import { loadSubagentRegistryFromSqlite } from "../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { registerSubagentRun } from "../agents/subagents/registry/subagent-registry.js";
import { writeSubagentSessionEntry } from "../agents/subagents/registry/subagent-registry.persistence.test-support.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import {
  claimRecoveryAttempt,
  confirmRecoveryAdmission,
  reconcileRecovery,
  recoveryTarget,
} from "../agents/subagents/registry/subagent-run-recovery-control.js";
import { getRuntimeConfig } from "../config/config.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../infra/agent-events.js";
import { publishSystemEventStoreResolver } from "../infra/system-event-ownership.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { settleUnstartedGatewayParentResume } from "./agent-turn/agent-run-subagent.js";
import {
  createContext,
  createOperatorClient,
} from "./server-plugin-in-process-dispatch.test-support.js";
import {
  assertParentSubagentResumeCurrent,
  assertParentSubagentResumeSuccessorCurrent,
  bindParentSubagentResume,
  prepareParentSubagentResume,
  shouldResumeParentSubagent,
} from "./session-subagent-resume.js";
import { projectGatewaySessionRunState } from "./session-utils-display.js";

const fixture = useSubagentControlFixture();
beforeEach(() => {
  fixture.announce.mockResolvedValue(undefined);
  setRuntimeConfigSnapshot({ agents: { defaults: { workspace: fixture.stateDir } } });
});
const parent = "agent:main:main";
const sessionId = "resume-child-session";
const previousRunId = "resume-previous";
const nextRunId = "resume-successor";
const childKey = "agent:main:subagent:resume-child";
const childRow = () => projectGatewaySessionRunState({ key: childKey, now: Date.now() }).fields;
afterEach(() => {
  publishSystemEventStoreResolver(undefined);
  vi.useRealTimers();
});

async function updateRun(runId: string, update: (draft: SubagentRunRecord) => void) {
  await mutateSubagentRuns([runId], (rows) => {
    const draft = structuredClone(rows.get(runId)!);
    update(draft);
    return { value: undefined, postimages: new Map([[runId, draft]]) };
  });
  return subagentRuns.get(runId)!;
}

async function arrangePausedChild(childSessionKey = childKey, lifecycleRevision?: string) {
  const storePath = await writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey: childSessionKey,
    defaultSessionId: sessionId,
    lifecycleRevision,
  });
  await writeSubagentSessionEntry({
    stateDir: fixture.stateDir,
    agentId: "main",
    sessionKey: parent,
    defaultSessionId: "resume-parent-session",
  });
  await registerSubagentRun({
    runId: previousRunId,
    childSessionKey,
    childAgentId: "main",
    sessionEntry: { sessionId, lifecycleRevision },
    requesterSessionKey: parent,
    controllerSessionKey: parent,
    requesterDisplayKey: parent,
    task: "Wait for input",
    cleanup: "keep",
    expectsCompletionMessage: true,
    queued: true,
  });
  const entry = await updateRun(previousRunId, (draft) => {
    expect(markSubagentRunPausedAfterYield({ entry: draft })).toBe(true);
  });
  const caller = { agentId: "main", sessionKey: parent, assertCurrent: vi.fn() };
  const cfg = getRuntimeConfig();
  const resume = bindParentSubagentResume({
    cfg,
    caller,
    childSessionKey,
    childSessionId: sessionId,
    childLifecycleRevision: lifecycleRevision,
  });
  const prepare = (overrides: Partial<Parameters<typeof prepareParentSubagentResume>[0]> = {}) =>
    prepareParentSubagentResume({
      cfg,
      resume,
      sessionKey: childSessionKey,
      getSessionId: () => sessionId,
      runId: nextRunId,
      task: "Continue with the supplied answer",
      assertAdmissionCurrent: vi.fn(() => ({ sessionId, lifecycleRevision, updatedAt: 1 })),
      ...overrides,
    });
  return { cfg, caller, entry, resume, prepare, childSessionKey, storePath };
}

it.each([childKey])(
  "preserves the task and its paused parent turn for %s",
  async (childSessionKey) => {
    const state = await arrangePausedChild(childSessionKey, "original-incarnation");
    state.entry = await updateRun(previousRunId, (draft) => {
      draft.requesterTurnRunId = "parent-turn";
      draft.requesterTurnYielded = true;
    });
    const adopt = await state.prepare();
    await expect(adopt()).resolves.toMatchObject({ taskRunId: previousRunId });
    const next = subagentRuns.get(nextRunId)!;
    expect(next).toMatchObject({
      taskRunId: previousRunId,
      requesterSessionKey: parent,
      controllerSessionKey: parent,
      task: "Continue with the supplied answer",
    });
    expect(next.generation).toBeGreaterThan(state.entry.generation!);
    expect(next.pauseReason).toBeUndefined();
    expect(next).toMatchObject({ requesterTurnRunId: "parent-turn", requesterTurnYielded: true });
    expect(subagentRuns.has(previousRunId)).toBe(false);
    const stored = loadSubagentRegistryFromSqlite();
    expect(stored.get(nextRunId)).toMatchObject({
      taskRunId: previousRunId,
      requesterSessionKey: parent,
      task: next.task,
    });
    expect(stored.has(previousRunId)).toBe(false);
    await expect(adopt()).rejects.toThrow(/paused/);
  },
);

it.each([
  { original: "original-incarnation", current: "successor-incarnation" },
  { original: "original-incarnation", current: undefined },
])(
  "refuses a same-sessionId resume with changed lifecycle $original -> $current",
  async ({ original, current }) => {
    const state = await arrangePausedChild(undefined, original);
    expect(() =>
      bindParentSubagentResume({
        ...state,
        childSessionId: sessionId,
        childLifecycleRevision: current,
      }),
    ).toThrow(/incarnation/);
    const adopt = await state.prepare({
      assertAdmissionCurrent: () => ({ sessionId, lifecycleRevision: current, updatedAt: 1 }),
    });
    await expect(adopt()).rejects.toThrow(/changed/);
    expect(subagentRuns.has(nextRunId)).toBe(false);
    expect(subagentRuns.get(previousRunId)).toBe(state.entry);
    expect(loadSubagentRegistryFromSqlite().get(previousRunId)).toEqual(state.entry);
  },
);

it.each(["identity", "revision"] as const)(
  "resumes and delivers a restored legacy task without its original %s",
  async (missing) => {
    const state = await arrangePausedChild(undefined, "original-incarnation");
    await updateRun(previousRunId, (draft) => {
      if (missing === "identity") {
        delete draft.childSessionIdentity;
      } else {
        delete draft.childSessionIdentity!.lifecycleRevision;
      }
    });
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    await fixture.settle();
    const originalIdentity = subagentRuns.get(previousRunId)?.childSessionIdentity;
    const resume = bindParentSubagentResume({
      ...state,
      childSessionId: sessionId,
      childLifecycleRevision: "original-incarnation",
    });
    const announce = fixture.announce;
    const adopt = await state.prepare({ resume });
    const client = createOperatorClient({
      profileName: "paused-task-resumer",
      scopes: ["operator.admin"],
    });
    const context = createContext([], () => state.cfg);
    await expect(
      withPluginRuntimeGatewayRequestScope(
        { client, context, isWebchatConnect: () => false },
        adopt,
      ),
    ).resolves.toMatchObject({ taskRunId: previousRunId });
    expect(subagentRuns.get(nextRunId)).toMatchObject({
      taskRunId: previousRunId,
      requesterSessionKey: parent,
      execution: { suppressSessionEffects: true },
    });
    expect(subagentRuns.get(nextRunId)?.childSessionIdentity).toEqual(originalIdentity);
    const text = `${"Completed legacy task detail. ".repeat(200)}The legacy task is complete.`;
    const { terminalReply } = prepareAgentRunTerminalReply({ rawText: text });
    await appendTranscriptMessage(
      { agentId: "main", sessionKey: state.childSessionKey, sessionId, storePath: state.storePath },
      {
        message: {
          role: "assistant",
          content: text,
          stopReason: "stop",
          __openclaw: { runId: nextRunId },
        },
      },
    );
    emitAgentEvent({
      runId: nextRunId,
      stream: "lifecycle",
      data: {
        phase: "end",
        endedAt: Date.now(),
        terminalReply,
      },
    });
    await fixture.settle();
    expect(subagentRuns.get(nextRunId)?.execution).toMatchObject({
      status: "terminal",
      outcome: { status: "ok" },
    });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: nextRunId,
        requesterSessionKey: parent,
        completion: expect.objectContaining({ terminalReply }),
      }),
      undefined,
    );
    const completed = subagentRuns.get(nextRunId)!;
    const prepared = await readSubagentRunAnnounceResult(completed);
    expect(prepared.text).toBe(text);
    expect(prepared.isCurrent()).toBe(true);
    expect(subagentRuns.get(nextRunId)?.cleanupCompletedAt).toBeDefined();
    expect(fixture.cleanup).not.toHaveBeenCalled();
  },
);

it("rejects adoption when task-owned completion is disabled after binding", async () => {
  const state = await arrangePausedChild();
  const adopt = await state.prepare();
  state.entry = await updateRun(previousRunId, (draft) => {
    draft.expectsCompletionMessage = false;
  });
  await expect(adopt()).rejects.toThrow("Task resume requires a child with task-owned completion.");
  expect(subagentRuns.has(nextRunId)).toBe(false);
  expect(subagentRuns.get(previousRunId)).toBe(state.entry);
});

it.each(["selection", "admission"] as const)(
  "rejects a copied-store parent with matching session identities during %s",
  async (stage) => {
    const state = await arrangePausedChild();
    const originalStorePath = state.entry.controllerStorePath!;
    publishSystemEventStoreResolver(() => originalStorePath);
    expect(shouldResumeParentSubagent(state)).toBe(true);
    const adopt = await state.prepare();
    publishSystemEventStoreResolver(() => `${originalStorePath}.replacement`);
    if (stage === "selection") {
      expect(shouldResumeParentSubagent(state)).toBe(false);
      expect(() => bindParentSubagentResume({ ...state, childSessionId: sessionId })).toThrow(
        /controlled/,
      );
    } else {
      await expect(adopt()).rejects.toThrow(/controlled/);
    }
    expect(childRow().subagentRunState).toBe("paused");
  },
);

it.each(["resume", "cancel"] as const)(
  "preserves %s for retained release-era tasks without store provenance",
  async (action) => {
    const lifecycleRevision = "original-incarnation";
    const state = await arrangePausedChild(undefined, lifecycleRevision);
    const storePath = state.entry.controllerStorePath!;
    await updateRun(previousRunId, (draft) => {
      delete draft.controllerStorePath;
      delete draft.requesterStorePath;
    });
    await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    state.entry = subagentRuns.get(previousRunId)!;
    publishSystemEventStoreResolver(() => storePath);
    await fixture.settle();
    expect(shouldResumeParentSubagent(state)).toBe(false);
    expect(childRow()).toMatchObject({ status: "done", subagentRunState: "paused" });
    if (action === "resume") {
      const resume = bindParentSubagentResume({
        ...state,
        childSessionId: sessionId,
        childLifecycleRevision: lifecycleRevision,
      });
      const adopt = await state.prepare({ resume });
      await expect(adopt()).resolves.toMatchObject({ taskRunId: previousRunId });
      expect(subagentRuns.get(nextRunId)?.taskRunId).toBe(previousRunId);
      expect(childRow().subagentRunState).not.toBe("paused");
    } else {
      const result = await killAllControlledSubagentRuns({
        cfg: state.cfg,
        controller: resolveSubagentController({
          cfg: state.cfg,
          agentId: state.caller.agentId,
          agentSessionKey: state.caller.sessionKey,
        }),
        runs: [subagentRuns.get(previousRunId)!],
        suppressTaskDelivery: true,
      });
      expect(result).toMatchObject({ killed: 1 });
      expect(childRow()).toMatchObject({ status: "killed", subagentRunState: "historical" });
    }
  },
);

it.each(["cancel", "complete", "replace", "session", "revision", "caller", "admission"] as const)(
  "rejects a %s race after preparing admission without creating a successor",
  async (race) => {
    const state = await arrangePausedChild();
    let lifecycleRevision: string | undefined;
    const assertAdmissionCurrent = vi.fn(() => ({ sessionId, lifecycleRevision, updatedAt: 1 }));
    let currentSessionId = sessionId;
    const adopt = await state.prepare({
      getSessionId: () => currentSessionId,
      assertAdmissionCurrent,
    });
    if (race === "cancel" || race === "complete" || race === "replace") {
      state.entry = await updateRun(previousRunId, (draft) => {
        if (race === "cancel") {
          draft.killIntent = { requestedAt: Date.now(), reason: "killed" };
        } else if (race === "complete") {
          draft.pauseReason = undefined;
        } else {
          draft.generation = (draft.generation ?? 0) + 1;
        }
      });
    }
    if (race === "session") {
      currentSessionId = "replaced-session";
    }
    if (race === "revision") {
      lifecycleRevision = "successor-incarnation";
    }
    if (race === "caller") {
      state.caller.assertCurrent.mockImplementation(() => {
        throw new Error("caller retired");
      });
    }
    if (race === "admission") {
      assertAdmissionCurrent.mockImplementation(() => {
        throw new Error("admission retired");
      });
    }
    await expect(adopt()).rejects.toThrow();
    expect(subagentRuns.has(nextRunId)).toBe(false);
    expect(subagentRuns.get(previousRunId)).toBe(state.entry);
  },
);

it("checks transcript incarnation even if the target key and task still match", async () => {
  const state = await arrangePausedChild();
  state.entry = await updateRun(previousRunId, (draft) => {
    draft.execution.transcriptTarget = { sessionId: "previous-incarnation" };
  });
  expect(() =>
    assertParentSubagentResumeCurrent({
      cfg: state.cfg,
      resume: state.resume,
      sessionKey: state.childSessionKey,
      sessionId,
    }),
  ).toThrow(/changed/);
});

it("delivers a result once after the former synchronous wait window, through the task owner", async () => {
  const state = await arrangePausedChild();
  const completion = createDeferred<AgentWaitResult>();
  const announce = fixture.announce;
  fixture.gateway.mockReturnValue(completion.promise);
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"] });
  const adopt = await state.prepare();
  await adopt();
  vi.setSystemTime(now + 60_000);
  expect(announce).not.toHaveBeenCalled();
  const text = `${"Completed resumed task detail. ".repeat(200)}The resumed task is complete.`;
  const { terminalReply } = prepareAgentRunTerminalReply({ rawText: text });
  await appendTranscriptMessage(
    { agentId: "main", sessionKey: state.childSessionKey, sessionId, storePath: state.storePath },
    {
      message: {
        role: "assistant",
        content: text,
        stopReason: "stop",
        __openclaw: { runId: nextRunId },
      },
    },
  );
  completion.resolve({
    status: "ok",
    startedAt: now,
    endedAt: Date.now(),
    terminalReply,
  });
  await fixture.settle();
  expect(announce).toHaveBeenCalledTimes(1);
  expect(announce).toHaveBeenCalledWith(
    expect.objectContaining({
      runId: nextRunId,
      requesterSessionKey: parent,
      completion: expect.objectContaining({ terminalReply }),
    }),
    undefined,
  );
  const prepared = await readSubagentRunAnnounceResult(subagentRuns.get(nextRunId)!);
  expect(prepared.text).toBe(text);
  expect(prepared.isCurrent()).toBe(true);
  emitAgentEvent({
    runId: previousRunId,
    stream: "lifecycle",
    data: { phase: "end", endedAt: Date.now(), yielded: true },
  });
  await fixture.settle();
  expect(subagentRuns.get(nextRunId)?.cleanupCompletedAt).toBeDefined();
  expect(subagentRuns.get(nextRunId)?.pauseReason).toBeUndefined();
  expect(announce).toHaveBeenCalledTimes(1);
});

it("does not grant control to a separate completion recipient", async () => {
  const state = await arrangePausedChild();
  state.entry = await updateRun(previousRunId, (draft) => {
    draft.controllerSessionKey = "agent:main:dashboard:actual-controller";
    draft.controllerStorePath = "controller-store";
    draft.requesterStorePath = "completion-store";
  });
  publishSystemEventStoreResolver((key) =>
    key === state.entry.controllerSessionKey ? "controller-store" : "completion-store",
  );
  expect(() =>
    bindParentSubagentResume({
      cfg: state.cfg,
      caller: state.caller,
      childSessionKey: state.childSessionKey,
      childSessionId: sessionId,
    }),
  ).toThrow(/controlled/);
  const controller = { ...state.caller, sessionKey: "agent:main:dashboard:actual-controller" };
  expect(
    bindParentSubagentResume({
      cfg: state.cfg,
      caller: controller,
      childSessionKey: state.childSessionKey,
      childSessionId: sessionId,
    }).taskRunId,
  ).toBe(previousRunId);
});

it("retires queued resume execution when the successor is cancelled", async () => {
  const state = await arrangePausedChild();
  const adopt = await state.prepare();
  const adopted = await adopt();
  const assertCurrent = () =>
    assertParentSubagentResumeSuccessorCurrent(state.resume, nextRunId, adopted);
  expect(assertCurrent).not.toThrow();
  await updateRun(nextRunId, (draft) => {
    draft.killIntent = { requestedAt: Date.now(), reason: "killed" };
  });
  expect(assertCurrent).toThrow(/no longer owns/);
});

it.each(["panel", "parent", "unconfirmed", "rejected"])(
  "reconciles the original operation after a second pause and %s continuation",
  async (kind) => {
    const revision = "original-incarnation";
    const state = await arrangePausedChild(childKey, revision);
    const pause = async (id: string) =>
      updateRun(id, (entry) => {
        markSubagentRunPausedAfterYield({ entry });
        entry.waitForMessage = true;
        entry.recovery = "checkpoint";
      });
    const recover = async (source: SubagentRunRecord, id: string, action: "resume" | "retry") => {
      const target = recoveryTarget(source)!;
      const resume = bindParentSubagentResume({
        ...state,
        childSessionId: sessionId,
        childLifecycleRevision: revision,
      });
      const claim = await claimRecoveryAttempt(source, action, id, () => {});
      const { attempt } = claim;
      if (kind === "rejected" && action === "resume") {
        await claim.reject("preparation-exhausted");
        return;
      }
      const adopt = await state.prepare({
        runId: id,
        resume: {
          ...resume,
          recovery: {
            model: "example/model",
            attempt,
            assertCurrent: claim.assertCurrent,
            onAdopted: vi.fn(),
            onAdmissionRejected: vi.fn(),
            onPreparationExhausted: vi.fn(),
          },
        },
      });
      const adopted = await adopt();
      await expect(claim.reject("refused")).rejects.toThrow(/no longer owns/);
      expect(reconcileRecovery(adopted, target, action).status).toBe("unconfirmed");
      if (kind !== "unconfirmed") {
        await expect(
          confirmRecoveryAdmission(adopted, attempt, {
            status: "accepted",
            runId: id,
            taskRunId: target.taskRunId,
          }),
        ).resolves.toBe(true);
      }
    };
    const first = await pause(previousRunId);
    const target = recoveryTarget(first)!;
    await recover(first, nextRunId, "resume");
    const finalRunId = "continued-again";
    const next = kind === "rejected" ? subagentRuns.get(previousRunId)! : await pause(nextRunId);
    const second = recoveryTarget(next)!;
    if (kind === "parent" || kind === "unconfirmed") {
      const resume = bindParentSubagentResume({
        ...state,
        childSessionId: sessionId,
        childLifecycleRevision: revision,
      });
      const adopt = await state.prepare({ resume, runId: finalRunId });
      await adopt();
    } else {
      await recover(next, finalRunId, kind === "rejected" ? "retry" : "resume");
    }
    for (let pass = 0; pass < 3; pass++) {
      if (pass) {
        subagentRuns.delete(finalRunId);
        await restoreSubagentRunsFromDisk({ runs: subagentRuns });
      }
      const latest = subagentRuns.get(finalRunId)!;
      expect(latest.taskRunId).toBe(target.taskRunId);
      expect(reconcileRecovery(latest, target, "resume").status).toBe(
        kind === "unconfirmed" ? "unconfirmed" : kind === "rejected" ? "rejected" : "accepted",
      );
      for (const mismatch of [
        { runId: "other" },
        { taskRunId: "another-task" },
        { generation: target.generation + 1 },
        { createdAt: target.createdAt + 1 },
      ]) {
        expect(reconcileRecovery(latest, { ...target, ...mismatch }, "resume").status).toBe(
          "unconfirmed",
        );
      }
      expect(reconcileRecovery(latest, target, "takeover").status).toBe("unconfirmed");
      if (kind === "panel" || kind === "rejected") {
        expect(
          reconcileRecovery(latest, second, kind === "rejected" ? "retry" : "resume").status,
        ).toBe("accepted");
      }
    }
  },
);

it("keeps an interrupted claim unconfirmed across restore and refuses stale settlement", async () => {
  const { entry } = await arrangePausedChild(childKey, "original-incarnation");
  const source = await updateRun(entry.runId, (run) => {
    run.waitForMessage = true;
    run.recovery = "checkpoint";
  });
  const target = recoveryTarget(source)!;
  const claim = await claimRecoveryAttempt(source, "resume", nextRunId, () => {});
  subagentRuns.delete(source.runId);
  await restoreSubagentRunsFromDisk({ runs: subagentRuns });
  await expect(claim.reject("refused")).rejects.toThrow(/no longer owns/);
  const restored = loadSubagentRegistryFromSqlite().get(source.runId)!;
  expect(restored.recoveryAttempt).toEqual(claim.attempt);
  expect(reconcileRecovery(restored, target, "resume").status).toBe("unconfirmed");
});

it("does not confirm a recovery that was adopted but rejected before admission", async () => {
  const state = await arrangePausedChild(childKey, "original-incarnation");
  const target = recoveryTarget(state.entry)!;
  const attempt = {
    runId: target.runId,
    generation: target.generation,
    createdAt: target.createdAt,
    successorRunId: nextRunId,
    action: "resume" as const,
  };
  await updateRun(previousRunId, (draft) => {
    draft.recoveryAttempt = attempt;
    draft.recovery = "resuming";
  });
  const adopt = await state.prepare({
    resume: {
      ...state.resume,
      recovery: {
        model: "example/model",
        attempt,
        assertCurrent: vi.fn(),
        onAdopted: vi.fn(),
        onAdmissionRejected: vi.fn(),
        onPreparationExhausted: vi.fn(),
      },
    },
  });
  const adopted = await adopt();
  expect(reconcileRecovery(adopted, target, "resume").status).toBe("unconfirmed");
  await settleUnstartedGatewayParentResume(adopted);
  const rejected = loadSubagentRegistryFromSqlite().get(nextRunId)!;
  expect(reconcileRecovery(rejected, target, "resume").status).toBe("rejected");
  expect(reconcileRecovery(rejected, target, "takeover").status).toBe("unconfirmed");
  await expect(
    confirmRecoveryAdmission(adopted, attempt, {
      status: "accepted",
      runId: nextRunId,
      taskRunId: target.taskRunId,
    }),
  ).resolves.toBe(false);
  expect(loadSubagentRegistryFromSqlite().get(nextRunId)?.recoveryAttempt?.admission).toBe(
    "rejected",
  );
});

it("settles only the unstarted adoption when another task is queued for the child", async () => {
  const state = await arrangePausedChild();
  const adopt = await state.prepare();
  await adopt();
  const adopted = subagentRuns.get(nextRunId)!;
  const sibling = "queued-parent-report";
  await registerSubagentRun({
    runId: sibling,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: { sessionId },
    requesterSessionKey: parent,
    requesterDisplayKey: parent,
    requesterTurnRunId: "different-parent-turn",
    completionTarget: "parent",
    completionRequesterSessionId: "resume-parent-session",
    task: "Report to the parent",
    cleanup: "keep",
    expectsCompletionMessage: true,
    queued: true,
  });
  await settleUnstartedGatewayParentResume(adopted);
  const durable = loadSubagentRegistryFromSqlite();
  expect(durable.get(nextRunId)?.execution.status).toBe("terminal");
  expect(durable.get(sibling)?.execution.status).toBe("queued");
});

it.each(["next resume", "restored incarnation"] as const)(
  "fences stale execution and cleanup after a %s takes ownership",
  async (replacement) => {
    const state = await arrangePausedChild();
    const adopt = await state.prepare();
    await adopt();
    const adopted = subagentRuns.get(nextRunId)!;
    let currentRunId = nextRunId;
    if (replacement === "next resume") {
      await updateRun(nextRunId, (draft) => {
        expect(markSubagentRunPausedAfterYield({ entry: draft })).toBe(true);
      });
      const resume = bindParentSubagentResume({ ...state, childSessionId: sessionId });
      currentRunId = "next-resumed-execution";
      const readopt = await state.prepare({ resume, runId: currentRunId });
      await readopt();
    } else {
      subagentRuns.delete(nextRunId);
      await restoreSubagentRunsFromDisk({ runs: subagentRuns });
    }
    expect(() =>
      assertParentSubagentResumeSuccessorCurrent(state.resume, nextRunId, adopted),
    ).toThrow(/no longer owns/);
    await settleUnstartedGatewayParentResume(adopted);
    expect(loadSubagentRegistryFromSqlite().get(currentRunId)).toMatchObject({
      taskRunId: previousRunId,
      execution: { status: "running" },
    });
  },
);
