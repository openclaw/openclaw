// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import {
  captureExecRequestOwners,
  createExecRequestOwner,
  withExecRequestOwners,
  withExecRequestTurn,
} from "../../../infra/exec-request-context.js";
import { enqueueSystemEventEntry, peekSystemEventEntries } from "../../../infra/system-events.js";
import { getProcessSupervisor } from "../../../process/supervisor/index.js";
import { beginSessionEffect } from "../../../sessions/session-controller.lifecycle.js";
import { isPidDefinitelyDead } from "../../../shared/pid-alive.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { captureExecRequestCancellation } from "../../bash-process-control.js";
import * as commandControl from "../../bash-process-control.js";
import * as processIds from "../../bash-process-id.js";
import {
  addSession,
  settleExecSessionFinalization,
  deleteSession,
  getFinishedSession,
  getSession,
  waitForExecSession,
  type ProcessSession,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { createLazyExecTool } from "../../lazy-exec-tool.js";
import { isAgentRunDirectAbortReason } from "../../run-termination.js";
import {
  createSubagentRunRecord,
  type SubagentRunRecordOverrides,
} from "../../subagent-test-fixtures.test-helpers.js";
import { killSessionSubagentRuns } from "./subagent-control-kill.js";
import * as killSession from "./subagent-control-session.js";
import { createControlRunFixture } from "./subagent-control.fixtures.test-support.js";
import { killAllControlledSubagentRuns, killSubagentRunAdmin } from "./subagent-control.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { loadSubagentRegistryFromSqlite } from "./subagent-registry-state.fixture.test-support.js";
import { startQueuedSubagentRun } from "./subagent-registry.js";
import { resolveSubagentSessionStatus } from "./subagent-session-metrics.js";

const fixture = useSubagentControlFixture();
const runs = createControlRunFixture(() => fixture.stateDir);

beforeEach(async () => {
  await captureRuntimeConfigAsyncReader()();
});

function withCommands<T>(
  commands: ProcessSession[],
  identity: { runId: string; sessionKey: string; sessionId: string; agentId: string },
  body: (start: (background?: boolean, callId?: string) => Promise<ProcessSession>) => Promise<T>,
  abortSignal?: AbortSignal,
) {
  return withEnvAsync({ OPENCLAW_EXEC_SHELL_SNAPSHOT: "0" }, () =>
    withExecRequestTurn({ identity, abortSignal }, async () => {
      const exec = createLazyExecTool({
        ...identity,
        config: getRuntimeConfig(),
        cwd: fixture.stateDir,
        scopeKey: identity.sessionKey,
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
        preparedStoreEnvironment: {},
      });
      return body(async (background = false, callId = "child-command") => {
        const result = await exec.execute(
          callId,
          {
            command: `node -e "require('fs').watch('.', () => {})"`,
            ...(background ? { background: true } : { yieldMs: 10 }),
            timeoutSeconds: 60,
          },
          abortSignal,
        );
        const details = asOptionalRecord(result.details);
        expect(details?.status).toBe("running");
        if (typeof details?.sessionId !== "string") {
          throw new Error("Expected a running command's process handle");
        }
        const command = expectDefined(getSession(details.sessionId), "child command");
        commands.push(command);
        return command;
      });
    }),
  );
}

function controllerFor(controllerSessionKey: string) {
  return {
    controllerSessionKey,
    controllerAgentId: "main",
    callerSessionKey: controllerSessionKey,
    callerIsSubagent: false,
    controlScope: "children" as const,
  };
}

async function writeCommandSession(sessionKey: string, sessionId: string) {
  return runs.writeSession(sessionId, `${sessionId}-revision`, {
    sessionKey,
    defaultSessionId: sessionId,
  });
}

async function drainCommands(commands: ProcessSession[]) {
  for (const command of commands) {
    getProcessSupervisor().cancel(command.id, "manual-cancel");
  }
  await Promise.all(commands.map(waitForExecSession));
}

const parentKey = "agent:main:main";
const identity = (runId: string, sessionKey: string, sessionId: string) => ({
  runId,
  sessionKey,
  sessionId,
  agentId: "main",
});

it("matches live cancellation across inherited turns and queued-only custody", async () => {
  const origin = identity("origin", parentKey, "parent-session");
  const child = identity("alias", "agent:main:subagent:alias", "child-session");
  const alias = { ...origin, runId: child.runId };
  const verify = (active: boolean, queued: boolean) => {
    const hasOwner = commandControl.captureExecRequestPresence();
    const targets = [
      origin,
      alias,
      child,
      { ...alias, sessionId: "rotated" },
      { ...child, agentId: "other" },
    ];
    expect(targets.map(hasOwner)).toEqual([queued, queued, active, false, false]);
    expect(targets.map(hasOwner)).toEqual(
      targets.map((target) => captureExecRequestCancellation(target).owners.length > 0),
    );
  };
  const owner = createExecRequestOwner(origin);
  try {
    await withExecRequestTurn({ identity: origin, owners: [owner] }, async () => {
      const owners = expectDefined(captureExecRequestOwners(origin), "origin custody");
      await withExecRequestTurn({ identity: child, owners }, async () => {
        verify(true, true);
        expect(
          enqueueSystemEventEntry(
            "pending result",
            withExecRequestOwners({ sessionKey: parentKey }, owners),
          ),
        ).not.toBeNull();
      });
    });
    verify(false, true);
    expect(captureExecRequestCancellation(alias).cancel()).toBe(true);
    expect(peekSystemEventEntries(parentKey)).toEqual([]);
    verify(false, false);
  } finally {
    owner.controller.abort();
    peekSystemEventEntries(parentKey);
  }
});

it.each(["event", "detached", "adopted", "cancelled adoption", "service wake"])(
  "preserves command ownership for %s after the turn exits",
  async (source) => {
    const target = identity("detached-origin", "agent:main:subagent:detached", "original");
    const owner = await withExecRequestTurn({ identity: target }, async () =>
      expectDefined(captureExecRequestOwners(target)?.[0], "detached exec owner"),
    );
    const service = source === "service wake";
    const command = withExecRequestOwners(
      createProcessSessionFixture({ id: "detached-child" }),
      service ? undefined : [owner],
    );
    if (service) {
      command.independentService = true;
      command.wakeOwners = [owner];
    }
    const adopted = source === "adopted" || source === "cancelled adoption";
    const stop = vi.fn(async () => ({ status: "stopped" as const }));
    if (source === "event") {
      expect(
        enqueueSystemEventEntry(
          "detached result",
          withExecRequestOwners({ sessionKey: parentKey }, [owner]),
        ),
      ).not.toBeNull();
    } else {
      if (adopted) {
        command.adopted = { stop };
        command.requestCancelled = source === "cancelled adoption";
      }
      addSession(command);
    }
    try {
      const has = commandControl.captureExecRequestPresence();
      const plan = captureExecRequestCancellation(target);
      const eligible = source !== "adopted";
      expect.soft(has(target)).toBe(eligible);
      expect.soft(plan.owners).toEqual(eligible ? [owner] : []);
      expect.soft(plan.requestRunIds).toEqual(eligible ? [target.runId] : []);
      expect(has({ ...target, sessionId: "replacement" })).toBe(false);
      expect.soft(plan.cancel()).toBe(eligible);
      expect.soft(owner.signal.aborted).toBe(eligible);
      if (service) {
        await plan.settle();
        expect(command.wakeOwners).toBeUndefined();
        expect(command.resumesYieldedRun).toBe(false);
        expectServiceSurvives(command);
        expect(commandControl.captureExecRequestPresence()(target)).toBe(false);
      }
      if (adopted) {
        await plan.settle();
        expect.soft(stop).toHaveBeenCalledTimes(eligible ? 1 : 0);
      }
      if (source === "event") {
        expect(peekSystemEventEntries(parentKey)).toEqual([]);
      }
    } finally {
      owner.controller.abort();
      if (source !== "event") {
        settleExecSessionFinalization(command);
        deleteSession(command.id);
      } else {
        peekSystemEventEntries(parentKey);
      }
    }
  },
);

it("stops a completed child's queued command after the turn exits", async () => {
  const target = identity("queued-owner", "agent:main:subagent:queued-owner", "queued-session");
  await writeCommandSession(target.sessionKey, target.sessionId);
  const run = createSubagentRunRecord({
    runId: target.runId,
    childSessionKey: target.sessionKey,
    childAgentId: target.agentId,
    childSessionIdentity: {
      sessionId: target.sessionId,
      lifecycleRevision: target.sessionId + "-revision",
    },
    requesterSessionKey: parentKey,
    controllerSessionKey: parentKey,
    requesterAgentId: "main",
    endedAt: Date.now(),
    outcome: { status: "ok" },
    expectsCompletionMessage: false,
  });
  await mutateSubagentRuns([run.runId], () => ({
    value: undefined,
    postimages: new Map([[run.runId, run]]),
  }));
  const owner = await withExecRequestTurn({ identity: target }, async () =>
    expectDefined(captureExecRequestOwners(target)?.[0], "queue custody"),
  );
  try {
    expect(
      enqueueSystemEventEntry(
        "late result",
        withExecRequestOwners({ sessionKey: parentKey }, [owner]),
      ),
    ).not.toBeNull();
    const stopped = await killAllControlledSubagentRuns({
      cfg: getRuntimeConfig(),
      controller: controllerFor(parentKey),
      runs: [subagentRuns.get(run.runId)!],
      deferInertRoots: true,
      suppressTaskDelivery: true,
    });
    expect(stopped).toMatchObject({ status: "ok", killed: 0, execAborted: true });
    expect(owner.signal.aborted).toBe(true);
    expect(peekSystemEventEntries(parentKey)).toEqual([]);
  } finally {
    owner.controller.abort();
    peekSystemEventEntries(parentKey);
  }
});

function interceptPreparation(
  prepareRead: (original: () => Promise<void> | undefined) => Promise<void> | undefined,
) {
  const prepare = killSession.prepareSubagentKillSession;
  vi.spyOn(killSession, "prepareSubagentKillSession").mockImplementation(async (...args) => {
    const session = await prepare(...args);
    return { ...session, prepareRead: () => prepareRead(session.prepareRead) };
  });
}
function expectEvicted(command: ProcessSession) {
  expect(getSession(command.id)).not.toBe(command);
  expect(getFinishedSession(command.id)).not.toBe(command);
}
function expectServiceSurvives(command: ProcessSession) {
  expect(command.exited).toBe(false);
  expect(command.cancellationRequested).not.toBe(true);
}
function expectRetained(entry: ReturnType<typeof createSubagentRunRecord>, stopped: boolean) {
  const expected = stopped
    ? {
        ...entry,
        cleanupHandled: true,
        cleanupCompletedAt: expect.any(Number),
        execution: entry.childSessionIdentity?.lifecycleRevision
          ? entry.execution
          : { ...entry.execution, suppressSessionEffects: true },
      }
    : entry;
  expect(subagentRuns.get(entry.runId)).toEqual(expected);
  expect(loadSubagentRegistryFromSqlite().get(entry.runId)).toEqual(expected);
}

function expectError(result: unknown, message: string) {
  expect(result).toMatchObject({ error: expect.stringContaining(message) });
}

it.each([
  "legacy-owned",
  "other-controller",
  "new-generation",
  "admin-root",
  "lifecycle",
  "nested",
  "preaccept-revoked",
  "postaccept-revoked",
  "alternate-freshness-failed",
  "alternate-superseded",
] as const)(
  "parent Stop drains completed-child commands only for its %s selection",
  async (selection) => {
    const requesterSessionKey = parentKey;
    const childSessionKey = "agent:main:subagent:completed-command";
    const sessionId = "completed-command-session";
    await writeCommandSession(childSessionKey, sessionId);
    const commands: ProcessSession[] = [];
    let authorized = true;
    let captured = false;
    let injected = false;
    const alternate = selection.startsWith("alternate-");
    const shouldCancel = ![
      "other-controller",
      "new-generation",
      "admin-root",
      "preaccept-revoked",
    ].includes(selection);
    const supervisor = getProcessSupervisor();
    const spawn = supervisor.spawn.bind(supervisor);
    const spawnFault = vi.spyOn(supervisor, "spawn").mockImplementation(async (input) => {
      const managed = await spawn(input);
      if (!alternate && selection !== "postaccept-revoked") {
        return managed;
      }
      return {
        ...managed,
        waitForExtinction: async () => {
          const outcome = await managed.waitForExtinction?.();
          if (selection === "postaccept-revoked") {
            authorized = false;
            return outcome;
          }
          return {
            status: "uncertain",
            reason: "job-observation-failed",
            cause: new Error("Synthetic completed command cleanup uncertainty"),
          } as const;
        },
      };
    });
    const startCommands = (
      runId: string,
      includeService: boolean,
      target = { sessionKey: childSessionKey, sessionId },
    ) =>
      withCommands(commands, { runId, ...target, agentId: "main" }, async (start) => {
        const ordinary = await start();
        return includeService ? [ordinary, await start(true)] : [ordinary];
      });
    const createdAt = Date.now();
    const completed = (
      runId: string,
      generation: number,
      overrides: Partial<SubagentRunRecordOverrides> = {},
    ) =>
      createSubagentRunRecord({
        runId,
        generation,
        childSessionKey,
        childAgentId: "main",
        childSessionIdentity: { sessionId, lifecycleRevision: `${sessionId}-revision` },
        requesterSessionKey,
        controllerSessionKey: requesterSessionKey,
        requesterAgentId: "main",
        createdAt: createdAt + generation,
        endedAt: createdAt + generation + 1,
        outcome: { status: "ok" },
        expectsCompletionMessage: false,
        ...overrides,
      });
    const original = completed("completed-command-run", 1);
    if (selection === "legacy-owned") {
      delete original.childSessionIdentity!.lifecycleRevision;
    }
    const publish = async (entry: typeof original) =>
      mutateSubagentRuns([entry.runId], () => ({
        value: undefined,
        postimages: new Map([[entry.runId, entry]]),
      }));
    try {
      const [ordinary, service] = await startCommands(original.runId, true);
      const ordinaryCommand = expectDefined(ordinary, "ordinary child command");
      const independentService = expectDefined(service, "independent child service");
      await publish(original);
      const receipt = structuredClone(
        expectDefined(subagentRuns.get(original.runId), "completed child"),
      );
      let nestedCommand: ProcessSession | undefined;
      let nestedReceipt: typeof original | undefined;
      if (selection === "nested") {
        const nestedKey = "agent:main:subagent:nested-completed-command";
        const nestedId = "nested-completed-command-session";
        await writeCommandSession(nestedKey, nestedId);
        const nested = completed("nested-completed-command", 1, {
          childSessionKey: nestedKey,
          childSessionIdentity: {
            sessionId: nestedId,
            lifecycleRevision: `${nestedId}-revision`,
          },
          requesterSessionKey: childSessionKey,
          controllerSessionKey: childSessionKey,
        });
        await publish(nested);
        nestedReceipt = structuredClone(
          expectDefined(subagentRuns.get(nested.runId), "nested child"),
        );
        nestedCommand = (
          await startCommands(nested.runId, false, { sessionKey: nestedKey, sessionId: nestedId })
        )[0];
      }
      const controllerKey =
        selection === "other-controller" ? "agent:main:other" : requesterSessionKey;
      const successor = completed("replacement-command-run", 2);
      let successorCommand: ProcessSession | undefined;
      let execAborted = false;
      const capture = commandControl.captureExecRequestCancellation;
      vi.spyOn(commandControl, "captureExecRequestCancellation").mockImplementation((...args) => {
        const plan = capture(...args);
        if (args[0].runId === original.runId) {
          captured = true;
        }
        return plan;
      });
      interceptPreparation((prepareRead) => {
        if (captured && !injected && (alternate || selection === "preaccept-revoked")) {
          injected = true;
          if (selection === "preaccept-revoked") {
            authorized = false;
            throw new Error("Synthetic preaccept authority revoked");
          }
          capture(identity(original.runId, childSessionKey, sessionId)).cancel();
          return (async () => {
            await waitForExecSession(ordinaryCommand);
            deleteSession(ordinaryCommand.id);
            if (selection === "alternate-superseded") {
              await publish(successor);
              vi.spyOn(processIds, "createProcessSessionId").mockReturnValueOnce(
                ordinaryCommand.id,
              );
              successorCommand = (await startCommands(successor.runId, false))[0];
              expect(successorCommand?.id).toBe(ordinaryCommand.id);
              return;
            }
            throw new Error("Synthetic freshness read failed after accepted cancellation");
          })();
        }
        return prepareRead();
      });
      if (selection === "lifecycle") {
        const result = await killSessionSubagentRuns({
          cfg: getRuntimeConfig(),
          sessionKey: requesterSessionKey,
          agentId: "main",
        });
        expect(result).toMatchObject({ status: "ok", killed: 0, execAborted: true });
        execAborted = result.execAborted === true;
      } else if (selection === "admin-root") {
        const result = await killSubagentRunAdmin({
          cfg: getRuntimeConfig(),
          sessionKey: childSessionKey,
          agentId: "main",
        });
        expect(result).toMatchObject({ found: true, killed: false });
      } else {
        const result = await killAllControlledSubagentRuns({
          cfg: getRuntimeConfig(),
          controller: controllerFor(controllerKey),
          runs: [original],
          suppressTaskDelivery: true,
          assertCurrent: () => {
            if (!authorized) {
              throw new Error("Synthetic caller authority revoked");
            }
          },
          beforeKill: async () => {
            if (selection === "new-generation") {
              await publish(successor);
              successorCommand = (await startCommands(successor.runId, false))[0];
            }
            return true;
          },
        });
        expect(result).toMatchObject({
          status: alternate || selection === "preaccept-revoked" ? "error" : "ok",
          killed: 0,
          labels: [],
        });
        if (alternate) {
          expect(injected).toBe(true);
          expectEvicted(ordinaryCommand);
          expectError(result, "command cleanup could not be confirmed");
          if (selection === "alternate-freshness-failed") {
            expectError(result, "Synthetic freshness read failed");
          }
        }
        execAborted = result.execAborted === true;
      }
      expect(execAborted).toBe(shouldCancel);
      expect(ordinaryCommand.exited).toBe(shouldCancel);
      if (shouldCancel) {
        expect(ordinaryCommand.exitReason).toBe("manual-cancel");
        expect(ordinaryCommand.finalizationFailed === true).toBe(alternate);
      }
      await fixture.settle();
      expectServiceSurvives(independentService);
      if (nestedReceipt) {
        expect(expectDefined(nestedCommand, "nested command")).toMatchObject({
          exited: true,
          exitReason: "manual-cancel",
        });
        expectRetained(nestedReceipt, true);
      }
      expectRetained(receipt, shouldCancel && !alternate);
      if (selection === "new-generation" || selection === "alternate-superseded") {
        const replacement = expectDefined(successorCommand, "replacement command");
        expect(getSession(replacement.id)).toBe(replacement);
        expectServiceSurvives(replacement);
        expect(subagentRuns.get(successor.runId)).toEqual(successor);
      }
    } finally {
      spawnFault.mockRestore();
      await drainCommands(commands);
      for (const command of commands) {
        deleteSession(command.id);
      }
    }
  },
);

it.each(["confirmed", "uncertain", "late-revoked-evicted", "late-owner-evicted"] as const)(
  "parent cancellation reports %s command cleanup; the ended task then stops its service",
  async (cleanup) => {
    const requesterSessionKey = parentKey;
    const childSessionKey = "agent:main:subagent:active-command";
    const sessionId = "active-command-session";
    const runId = "active-command-run";
    const storePath = await writeCommandSession(childSessionKey, sessionId);
    await runs.register(runId, storePath, {
      childSessionKey,
      collect: true,
      queued: true,
    });
    expect(await startQueuedSubagentRun(runId)).toBe(true);
    const controller = new AbortController();
    let callerAuthorized = true;
    const ready = createDeferred();
    const interrupted = createDeferred();
    const admission = await beginSessionEffect({
      scope: storePath,
      identities: [childSessionKey, sessionId],
      run: identity(runId, childSessionKey, sessionId),
      assertAllowed: () => {},
      onInterrupt: (reason) => {
        controller.abort(reason);
        interrupted.resolve();
        if (cleanup === "late-revoked-evicted") {
          callerAuthorized = false;
        }
        return { runId };
      },
    });
    const commands: ProcessSession[] = [];
    const late = cleanup === "late-revoked-evicted";
    const lateOwner = cleanup === "late-owner-evicted";
    const order: string[] = [];
    const requested = createDeferred();
    const registered = createDeferred();
    let captured = false;
    let lateStarted = false;
    const supervisor = getProcessSupervisor();
    const spawn = supervisor.spawn.bind(supervisor);
    let faultInjected = false;
    let rootExitObserved = false;
    const spawnFault = vi.spyOn(supervisor, "spawn").mockImplementation(async (input) => {
      const managed = await spawn(input);
      if (
        cleanup === "confirmed" ||
        input.scopeKey !== childSessionKey ||
        faultInjected ||
        (late && !lateStarted)
      ) {
        return managed;
      }
      faultInjected = true;
      return {
        ...managed,
        waitForExtinction: async () => {
          await managed.wait();
          await managed.waitForExtinction?.();
          rootExitObserved = isPidDefinitelyDead(
            expectDefined(managed.pid, "ordinary command pid"),
          );
          if (cleanup === "uncertain") {
            return {
              status: "uncertain",
              reason: "job-observation-failed",
              cause: new Error("Synthetic cleanup certification failure"),
            } as const;
          }
          order.push("cleanup-failed");
          throw new Error("Synthetic command finalization failure");
        },
      };
    });
    let childSettled = false;
    let recordEvicted = false;
    const execution = admission
      .run(async () => {
        if (lateOwner) {
          ready.resolve();
          await requested.promise;
        }
        return withCommands(
          commands,
          identity(runId, childSessionKey, sessionId),
          async (start) => {
            if (lateOwner) {
              order.push("owner-created");
            }
            for (const background of [false, true]) {
              await start(background, background ? "independent-service" : "ordinary-command");
            }
            if (lateOwner) {
              lateStarted = true;
              order.push("registered");
              registered.resolve();
            }
            ready.resolve();
            if (late) {
              await requested.promise;
              lateStarted = true;
              await start(false, "late-ordinary-command");
              order.push("registered");
              registered.resolve();
            }
            await interrupted.promise;
          },
          controller.signal,
        );
      })
      .finally(() => {
        const ordinary = commands[late ? 2 : 0];
        if ((late || lateOwner) && ordinary?.exited) {
          deleteSession(ordinary.id);
          recordEvicted = true;
          order.push("evicted");
        }
        childSettled = true;
        admission.release();
      });
    void execution.catch((error: unknown) => {
      ready.reject(error);
      registered.reject(error);
    });
    void registered.promise.catch(() => {});
    let stopping: ReturnType<typeof killAllControlledSubagentRuns> | undefined;
    try {
      await ready.promise;
      if (late || lateOwner) {
        const capture = commandControl.captureExecRequestCancellation;
        vi.spyOn(commandControl, "captureExecRequestCancellation").mockImplementation((...args) => {
          const plan = capture(...args);
          if (args[0].runId === runId && !captured) {
            captured = true;
            if (lateOwner) {
              expect(plan.owners).toHaveLength(0);
            }
            order.push("captured");
          }
          return plan;
        });
        interceptPreparation((prepareRead) => {
          if (captured && !lateStarted) {
            requested.resolve();
            return registered.promise;
          }
          return prepareRead();
        });
        controller.signal.addEventListener("abort", () => order.push("cancel-accepted"), {
          once: true,
        });
      }
      const observation =
        cleanup === "uncertain"
          ? captureExecRequestCancellation(identity(runId, childSessionKey, sessionId))
          : undefined;
      stopping = killAllControlledSubagentRuns({
        cfg: getRuntimeConfig(),
        controller: controllerFor(requesterSessionKey),
        runs: [expectDefined(subagentRuns.get(runId), "running child")],
        assertCurrent: () => {
          if (!callerAuthorized) {
            throw new Error("Synthetic caller revoked after native cancellation acceptance");
          }
        },
        suppressTaskDelivery: true,
      });
      const result = await stopping;
      order.push("stop-settled");
      if (late || lateOwner) {
        expect(order).toEqual([
          "captured",
          ...(lateOwner ? ["owner-created"] : []),
          "registered",
          "cancel-accepted",
          "cleanup-failed",
          "evicted",
          "stop-settled",
        ]);
      }
      expect(faultInjected).toBe(cleanup !== "confirmed");
      if (faultInjected) {
        expect(rootExitObserved).toBe(true);
      }
      expect(result).toMatchObject({
        status: cleanup === "confirmed" ? "ok" : "error",
        killed: 1,
        ...(cleanup !== "confirmed"
          ? { error: expect.stringContaining("command cleanup could not be confirmed") }
          : {}),
      });
      if (cleanup === "late-revoked-evicted") {
        expect(result.status === "error" ? result.error : "").not.toContain(
          "Synthetic caller revoked after native cancellation acceptance",
        );
      }
      if (observation) {
        await expect(observation.settle()).rejects.toThrow(
          "command cleanup could not be confirmed",
        );
      }
      expect(isAgentRunDirectAbortReason(controller.signal.reason)).toBe(true);
      expect(childSettled).toBe(true);
      await execution;
      const ordinary = expectDefined(commands[late ? 2 : 0], "ordinary child command");
      const service = expectDefined(commands[1], "independent child service");
      expect(ordinary).toMatchObject({ exited: true, exitReason: "manual-cancel" });
      expect(ordinary.finalizationFailed === true).toBe(cleanup !== "confirmed");
      if (cleanup === "uncertain") {
        expect(ordinary.cleanupUncertain).toBe(true);
      }
      if (late || lateOwner) {
        expect(recordEvicted).toBe(true);
        expectEvicted(ordinary);
      }
      expect(resolveSubagentSessionStatus(subagentRuns.get(runId))).toBe("killed");
      await waitForExecSession(service);
      expect(service).toMatchObject({ exited: true, exitReason: "manual-cancel" });
    } finally {
      spawnFault.mockRestore();
      controller.abort();
      requested.resolve();
      interrupted.resolve();
      await drainCommands(commands);
      await execution.catch(() => {});
      admission.release();
      await stopping?.catch(() => {});
      for (const command of commands) {
        deleteSession(command.id);
      }
    }
  },
);
