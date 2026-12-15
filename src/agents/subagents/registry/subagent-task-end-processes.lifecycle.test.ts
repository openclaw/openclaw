// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../../test/helpers/promise.js";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import { createChatAbortContext } from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { sessionMutationHandlers } from "../../../gateway/server-methods/sessions-mutations.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { getActiveGatewayRootWorkHolders } from "../../../process/gateway-work-admission.js";
import { recordOperationBackendRunId } from "../../../sessions/session-controller.state.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { isPidAlive } from "../../../shared/pid-alive.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agent-run-terminal-outcome.js";
import {
  addSession,
  getSession,
  listRunningSessions,
  markBackgrounded,
  markExited,
} from "../../bash-process-registry.js";
import { createProcessSessionFixture } from "../../bash-process-registry.test-helpers.js";
import { createExecTool } from "../../bash-tools.exec-run.js";
import { finishSessionsSendReply } from "../../tools/sessions-send-reply-flow.js";
import { killAllControlledSubagentRuns } from "./subagent-control-kill.js";
import {
  describeReadyEndedSubagentCommands,
  pendingDescendantReview,
} from "./subagent-registry-execution-cleanup.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { registerSubagentRun } from "./subagent-registry.js";
import { writeChildSession } from "./subagent-registry.persistence.test-support.js";
import { seedSubagentRunForReadTest } from "./subagent-registry.test-helpers.js";
import { admitRequesterTurnForTest } from "./subagent-requester-turn-liveness.test-support.js";

const fixture = useSubagentControlFixture();
beforeEach(async () => captureRuntimeConfigAsyncReader()());
const parentKey = "agent:main:main";
const sleeper = `${JSON.stringify(process.execPath)} -e 'setTimeout(() => {}, 60000)'`;

async function resetParent() {
  const respond = vi.fn();
  await sessionMutationHandlers["sessions.reset"]!({
    params: { key: parentKey },
    context: createChatAbortContext({
      getRuntimeConfig,
      getSessionEventSubscriberConnIds: () => new Set(),
    }) as never,
    respond,
    client: { connect: { scopes: ["operator.admin"] } } as never,
    req: { type: "req", id: "reset", method: "sessions.reset" },
    isWebchatConnect: () => false,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }), undefined);
}

const yieldRun = (runId: string) =>
  mutateSubagentRuns([runId], (rows) => {
    const entry = structuredClone(rows.get(runId)!);
    expect(markSubagentRunPausedAfterYield({ entry })).toBe(true);
    return { value: undefined, postimages: new Map([[runId, entry]]) };
  });

function lifecycle(runId: string, childKey: string, data: Record<string, unknown>) {
  emitAgentEvent({ runId, sessionKey: childKey, sessionId: runId, stream: "lifecycle", data });
}

function failure(data: Record<string, unknown>) {
  return (runId: string, childKey: string) => {
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: () => void,
      ms?: number,
      ...rest: unknown[]
    ) =>
      realSetTimeout(
        callback,
        ms === AGENT_RUN_TERMINAL_RETRY_GRACE_MS ? 0 : ms,
        ...rest,
      )) as unknown as typeof setTimeout);
    lifecycle(runId, childKey, data);
  };
}

async function startChildProcesses(childKey: string, runId?: string): Promise<number[]> {
  const pidOf = (text: string | undefined) => Number(/PID=(\d+)/.exec(text ?? "")?.[1]);
  return withEnvAsync(
    {
      OPENCLAW_SERVICE_MARKER: "task-end-test",
      OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
      SHELL: "/bin/sh",
    },
    async () => {
      const exec = createExecTool({
        host: "gateway",
        mode: "full",
        ask: "off",
        allowBackground: true,
        notifyOnExit: false,
        scopeKey: childKey,
        runId,
        sessionKey: runId ? childKey : undefined,
        sessionId: runId ? subagentRuns.get(runId)?.childSessionIdentity?.sessionId : undefined,
        cwd: mkdtempSync(path.join(os.tmpdir(), "task-end-exec-")),
      });
      const ids: string[] = [];
      const command = `${runId ? `echo TASK=${runId}; ` : ""}echo PID=$$; exec ${sleeper}`;
      for (const args of [
        { command, background: true },
        { command, yieldMs: 200 },
      ]) {
        ids.push(((await exec.execute("start", args)).details as { sessionId: string }).sessionId);
      }
      await vi.waitFor(() =>
        expect(ids.map((id) => pidOf(getSession(id)?.aggregated))).not.toContain(Number.NaN),
      );
      const left = await exec.execute("left", {
        command: `${sleeper} >/dev/null 2>&1 & echo PID=$!`,
      });
      return [
        ...ids.map((id) => pidOf(getSession(id)?.aggregated)),
        pidOf((left.details as { aggregated: string }).aggregated),
      ];
    },
  );
}

const liveInScope = (childKey: string) =>
  listRunningSessions().filter((session) => session.scopeKey === childKey);

type EndCause = {
  cause: string;
  keeps?: boolean;
  spawnMode?: "session";
  sessionKind?: "dashboard";
  end: (runId: string, childKey: string) => unknown;
};

it.each<EndCause>([
  {
    cause: "complete",
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
  },
  { cause: "error", end: failure({ phase: "error", error: "400 scripted model failure" }) },
  { cause: "timeout", end: failure({ phase: "end", stopReason: "timeout" }) },
  {
    cause: "killed",
    end: () =>
      killAllControlledSubagentRuns({
        cfg: getRuntimeConfig(),
        controller: {
          controllerSessionKey: parentKey,
          controllerAgentId: "main",
          callerSessionKey: parentKey,
          callerIsSubagent: false,
          controlScope: "children",
        },
        runs: [...subagentRuns.values()],
      }),
  },
  {
    cause: "parent reset of a yielded child",
    end: async (runId: string) => {
      await yieldRun(runId);
      await resetParent();
    },
  },
  {
    cause: "yielded (keeps)",
    keeps: true,
    end: yieldRun,
  },
  {
    cause: "visible session (keeps)",
    keeps: true,
    spawnMode: "session",
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
  },
  {
    cause: "visible run (keeps)",
    keeps: true,
    sessionKind: "dashboard",
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
  },
])(
  "subagent task end: $cause",
  async ({ cause, end, keeps, spawnMode, sessionKind = "subagent" }) => {
    if (process.platform === "win32") {
      return;
    }
    const runId = cause.replace(/\W+/g, "-");
    const childKey = `agent:main:${sessionKind}:${runId}`;
    const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
    await writeChildSession(fixture.stateDir, childKey, runId);
    await registerSubagentRun({
      runId,
      childSessionKey: childKey,
      childAgentId: "main",
      sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: cause,
      cleanup: "keep",
      expectsCompletionMessage: false,
      ...(spawnMode ? { spawnMode } : {}),
    });
    const pids = await startChildProcesses(childKey);
    try {
      expect(pids.every(isPidAlive)).toBe(true);
      await end(runId, childKey);
      await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
        timeout: 30_000,
      });
      await fixture.settle();
      if (keeps) {
        expect(pids.filter(isPidAlive)).toEqual(pids);
        expect(liveInScope(childKey)).toHaveLength(3);
      } else {
        expect(pids.filter(isPidAlive)).toEqual([]);
        expect(liveInScope(childKey)).toEqual([]);
      }
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "stops only commands confirmed to belong to the finished hidden follow-up",
  async () => {
    const childSessionKey = "agent:main:subagent:kept";
    const storePath = await writeChildSession(
      fixture.stateDir,
      childSessionKey,
      "kept",
      "revision",
    );
    const { operation } = await admitRequesterTurnForTest(parentKey, storePath);
    onTestFinished(async () => {
      operation.complete();
      await operation.ownerSettlement;
    });
    const requesterTurnRunId = "parent-turn";
    recordOperationBackendRunId(operation, requesterTurnRunId);
    const register = (runId: string) =>
      registerSubagentRun({
        runId,
        childSessionKey,
        childAgentId: "main",
        sessionEntry: loadSessionEntry({ storePath, sessionKey: childSessionKey }),
        requesterSessionKey: parentKey,
        requesterAgentId: "main",
        requesterDisplayKey: parentKey,
        task: runId,
        cleanup: "keep",
        spawnMode: "session",
        requesterTurnRunId,
        completionTarget: "parent",
        expectsCompletionMessage: true,
      });
    await register("followup");
    const bindings = await import("../../../infra/outbound/session-binding-service.js");
    using _ = vi
      .spyOn(bindings, "listSessionBindingsBySessionAsync")
      .mockRejectedValueOnce(new Error("Binding lookup unavailable"));
    const owned = await startChildProcesses(childSessionKey, "followup");
    const other: number[] = [];
    try {
      await register("other");
      other.push(...(await startChildProcesses(childSessionKey, "other")));
      lifecycle("followup", childSessionKey, { phase: "end" });
      await vi.waitFor(() => expect(owned.filter(isPidAlive)).toEqual(owned.slice(0, 1)), {
        timeout: 30_000,
      });
      await fixture.settle();
      expect(other.filter(isPidAlive)).toEqual(other);
      const followup = subagentRuns.get("followup");
      expect(followup?.completion?.required).toBe(true);
      const warning = describeReadyEndedSubagentCommands(followup);
      expect(warning).toContain("Command status:");
      expect(warning).toContain("TASK=followup");
      expect(warning).not.toContain("TASK=other");
    } finally {
      for (const pid of [...owned, ...other]) {
        if (isPidAlive(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    }
  },
  60_000,
);

it
  .skipIf(process.platform === "win32")
  .each([
    "unbound",
    "active",
    "unavailable",
    "launch-unbound",
    "launch-active",
    "launch-unavailable",
    "publication-unbound",
    "publication-no-command",
  ] as const)(
  "returns an inline command notice before the follow-up binding settles (%s)",
  async (binding) => {
    const lateLaunch = binding.startsWith("launch-");
    const publicationPending = binding.startsWith("publication-");
    const noCommand = binding === "publication-no-command";
    const silent = binding.endsWith("active");
    const runId = "inline-followup-" + binding;
    const childSessionKey = "agent:main:subagent:inline-notice-" + binding;
    const storePath = await writeChildSession(fixture.stateDir, childSessionKey, runId, "revision");
    const { operation } = await admitRequesterTurnForTest(parentKey, storePath);
    const requesterTurnRunId = "inline-parent";
    recordOperationBackendRunId(operation, requesterTurnRunId);
    onTestFinished(async () => {
      operation.complete();
      await operation.ownerSettlement;
    });
    const sessionEntry = loadSessionEntry({ storePath, sessionKey: childSessionKey })!;
    await registerSubagentRun({
      runId,
      childSessionKey,
      childAgentId: "main",
      sessionEntry,
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      requesterTurnRunId,
      task: "Report the unfinished command",
      cleanup: "keep",
      spawnMode: "session",
      completionTarget: "parent",
      expectsCompletionMessage: true,
    });
    if (noCommand) {
      const descendant = {
        childSessionKey: "agent:main:subagent:reused-descendant",
        requesterSessionKey: childSessionKey,
        requesterTurnRunId: runId,
        endedAt: Date.now(),
        outcome: { status: "ok" as const },
      };
      seedSubagentRunForReadTest({ ...descendant, runId: "older", generation: 1 });
      seedSubagentRunForReadTest({
        ...descendant,
        runId: "latest",
        generation: 2,
        delivery: { status: "delivered" },
      });
    }
    const initiallyLinkedPids = noCommand
      ? []
      : lateLaunch
        ? undefined
        : await startChildProcesses(childSessionKey, runId);
    const terminalWait = createDeferredCore();
    const lookupStarted = createDeferredCore();
    let launched = false;
    const bindingStarted = createDeferredCore();
    const bindings = await import("../../../infra/outbound/session-binding-service.js");
    const completionBinding =
      createDeferredCore<Awaited<ReturnType<typeof bindings.listSessionBindingsBySessionAsync>>>();
    const listBindings = bindings.listSessionBindingsBySessionAsync;
    using lookup = vi
      .spyOn(bindings, "listSessionBindingsBySessionAsync")
      .mockImplementation((key) => {
        if (key !== childSessionKey) {
          return listBindings(key);
        }
        if (lateLaunch && !launched) {
          lookupStarted.resolve();
          return completionBinding.promise;
        }
        bindingStarted.resolve();
        return lateLaunch ? Promise.resolve([]) : completionBinding.promise;
      });
    const launchStartedAt = Date.now();
    const pids = initiallyLinkedPids ?? (await startChildProcesses(childSessionKey, runId));
    launched = true;
    if (lateLaunch) {
      await lookupStarted.promise;
      expect(Date.now() - launchStartedAt).toBeGreaterThanOrEqual(500);
    }
    const answer = "The background command has started.";
    const terminalReply = silent
      ? { disposition: "silent" as const }
      : { disposition: "visible" as const, text: answer };
    const startedAt = Date.now();
    const budget = publicationPending ? 1_000 : 10_000;
    const inline = finishSessionsSendReply({
      start: { ok: true, runId, targetDisposition: "queued" },
      registryCompletion: true,
      requesterTurnRunId,
      replyContext: {
        callGateway: async <T>(request: { method: string }) => {
          expect(request.method).toBe("agent.wait");
          terminalWait.resolve();
          return { status: "ok", terminalReply } as T;
        },
        requesterSessionKey: parentKey,
        targetSessionKey: childSessionKey,
        targetAgentId: "main",
        displayKey: childSessionKey,
        replyTimeoutMs: budget,
      },
      targetSession: {
        agentId: "main",
        canonicalKey: childSessionKey,
        storeKeys: [childSessionKey],
        storePath,
        store: { [childSessionKey]: sessionEntry },
      },
      cfg: getRuntimeConfig(),
      requesterAgentId: "main",
      promptedAt: startedAt,
      timeoutSeconds: budget / 1_000,
      deadlineAtMs: startedAt + budget,
      targetIsSubagent: true,
      isIsolatedCronRequester: false,
    });
    try {
      await awaitGateBeforeSettlement(
        terminalWait.promise,
        inline,
        "Reply did not wait for task end",
      );
      if (publicationPending) {
        if (noCommand) {
          expect(liveInScope(childSessionKey)).toHaveLength(0);
        }
        const { details } = await inline;
        expect(details).toMatchObject({ status: "ok", reply: answer });
        const notice = JSON.stringify(details);
        if (noCommand) {
          expect(notice).not.toContain("Commands left behind");
        } else {
          expect(notice).toContain("Commands left behind");
          expect(notice).toContain("still running");
        }
        expect(subagentRuns.get(runId)?.completion?.required).toBe(false);
        lifecycle(runId, childSessionKey, { phase: "end", terminalReply });
        completionBinding.resolve([]);
        await fixture.settle();
        if (!noCommand) {
          await vi.waitFor(() => expect(pids.slice(0, 2).some(isPidAlive)).toBe(false));
        }
        expect(subagentRuns.get(runId)?.completion?.required).toBe(false);
        return;
      }
      lifecycle(runId, childSessionKey, { phase: "end", terminalReply });
      await awaitGateBeforeSettlement(
        bindingStarted.promise,
        inline,
        "Cleanup lookup did not start",
      );
      const { details } = await inline;
      expect(details).toMatchObject(
        silent ? { status: "no_reply" } : { status: "ok", reply: answer },
      );
      expect(subagentRuns.get(runId)?.completion?.required).toBe(false);
      const tracked = liveInScope(childSessionKey).filter((process) =>
        lateLaunch
          ? process.startedByRunId === runId && !process.adopted
          : process.startedByTaskRunId === runId,
      );
      expect(tracked).not.toHaveLength(0);
      if (lateLaunch) {
        expect(tracked.every((process) => process.pendingSubagentTask !== undefined)).toBe(true);
        expect(tracked.every((process) => process.startedByTaskRunId === undefined)).toBe(true);
      }
      expect(tracked.every((process) => !process.cancellationRequested)).toBe(true);
      expect(pids.every(isPidAlive)).toBe(true);
      const notice = JSON.stringify(details);
      expect.soft(notice).toContain("Commands left behind");
      expect.soft(notice).toContain("still running");
      expect.soft(notice).not.toContain(", stopping)");
      expect.soft(notice).not.toContain(", stopped)");
      if (binding === "unbound") {
        expect(getActiveGatewayRootWorkHolders()).not.toContainEqual(
          expect.stringContaining("subagents:task-end-processes"),
        );
      }
      if (binding.endsWith("unavailable")) {
        completionBinding.reject(new Error("Binding lookup unavailable"));
      } else {
        completionBinding.resolve(
          binding.endsWith("active")
            ? [
                {
                  bindingId: "persistent-thread",
                  targetSessionKey: childSessionKey,
                  targetKind: "subagent",
                  conversation: {
                    channel: "discord",
                    accountId: "default",
                    conversationId: "thread",
                  },
                  boundAt: Date.now(),
                  status: "active",
                },
              ]
            : [],
        );
      }
      await fixture.settle();
      if (binding === "unavailable") {
        lookup.mockResolvedValue([]);
        await mutateSubagentRuns([runId], (rows) => ({
          value: undefined,
          postimages: new Map([
            [runId, { ...structuredClone(rows.get(runId)!), label: "renamed" }],
          ]),
        }));
        await fixture.settle();
      }
      if (!binding.endsWith("unbound")) {
        expect(pids.every(isPidAlive)).toBe(true);
        if (binding === "active") {
          expect(describeReadyEndedSubagentCommands(subagentRuns.get(runId))).toBeUndefined();
        }
      } else {
        await vi.waitFor(
          () => {
            expect(tracked.every((process) => process.exited)).toBe(true);
            expect(pids.slice(0, 2).some(isPidAlive)).toBe(false);
          },
          { timeout: 10_000 },
        );
      }
      expect(subagentRuns.get(runId)?.completion?.required).toBe(false);
    } finally {
      completionBinding.resolve([]);
      await inline.catch(() => undefined);
      for (const pid of pids) {
        if (isPidAlive(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    }
  },
  45_000,
);

it.each(["original-run", "intermediate-run", "continued-run"])(
  "reports only matching legacy commands from %s",
  (launch) => {
    const childSessionKey = "agent:main:subagent:legacy-continuation";
    const endedAt = Date.now();
    for (const [id, commandRun, startedAt] of [
      ["old-command", launch, endedAt - 1_000],
      ["other-command", "other-run", endedAt - 1_000],
      ["newer-command", launch, endedAt + 1],
    ] as const) {
      const command = createProcessSessionFixture({ id, command: id, startedAt });
      command.sessionKey = childSessionKey;
      command.scopeKey = childSessionKey;
      command.startedByRunId = commandRun;
      if (launch !== "continued-run" && id === "other-command") {
        command.startedByTaskRunId = "other-task";
      }
      addSession(command);
      markBackgrounded(command);
    }
    seedSubagentRunForReadTest({
      runId: "continued-run",
      taskRunId: launch === "continued-run" ? undefined : "original-run",
      childSessionKey,
      childAgentId: "main",
      spawnMode: "run",
      endedAt,
      outcome: { status: "ok" },
    });
    const report = describeReadyEndedSubagentCommands(subagentRuns.get("continued-run"));
    expect(report).toContain("old-command");
    expect(report).not.toContain("other-command");
    expect(report).not.toContain("newer-command");
    if (launch === "intermediate-run") {
      seedSubagentRunForReadTest({
        runId: "other-run",
        childSessionKey,
        childAgentId: "main",
        spawnMode: "session",
      });
      expect(describeReadyEndedSubagentCommands(subagentRuns.get("continued-run"))).toBeUndefined();
    }
  },
);

it("reports a normally exited review command as a result, not a stopped command", () => {
  using _ = vi.spyOn(Date, "now").mockReturnValue(60_000);
  const runId = "review-report";
  const childSessionKey = "agent:main:subagent:review-report";
  const endedAt = 10_000;
  for (const [id, startedAt, cancelled] of [
    ["review-command", endedAt + 1_000, false],
    ["read-review-command", endedAt + 1_000, false],
    ["same-millisecond", endedAt, false],
    ["cancelled-review-command", endedAt + 1_000, true],
    ["early-command", 0, true],
  ] as const) {
    const command = createProcessSessionFixture({ id, command: id, startedAt });
    command.sessionKey = childSessionKey;
    command.startedByTaskRunId = runId;
    command.cancellationRequested = cancelled;
    addSession(command);
    markBackgrounded(command);
    markExited(
      command,
      0,
      null,
      cancelled ? "killed" : "completed",
      cancelled ? "manual-cancel" : "exit",
    );
    command.terminalPollObserved = id === "read-review-command";
  }
  seedSubagentRunForReadTest({
    runId,
    childSessionKey,
    childAgentId: "main",
    spawnMode: "run",
    endedAt,
    outcome: { status: "ok" },
    delivery: { status: "pending" },
  });
  const report = describeReadyEndedSubagentCommands(subagentRuns.get(runId));
  const [stopped, results] = report?.split("Commands that exited") ?? [];
  expect(report).not.toContain("Commands left running:");
  expect(stopped).toContain("Command status:");
  expect(stopped?.endsWith("\n\n")).toBe(true);
  expect(report).not.toContain("exited before the task ended");
  expect(report).not.toContain("read-review-command");
  expect(stopped).toContain("same-millisecond (ran 50s, exited, code 0)");
  expect(stopped).toContain("early-command (ran 1m, stopped)");
  expect(stopped).toMatch(/cancelled-review-command \(ran [1-9][^,]*, stopped\)/);
  expect(results).toMatch(/^- review-command /m);
});

it.each([false, true])("retains review through a settled child (reused chat: %s)", (reused) => {
  const root = "agent:main:subagent:review-root";
  const child = "agent:main:subagent:review-child";
  const leaf = "agent:main:subagent:review-leaf";
  const endedAt = Date.now();
  seedSubagentRunForReadTest({
    runId: "review-root",
    childSessionKey: root,
    endedAt,
    outcome: { status: "ok" },
  });
  seedSubagentRunForReadTest({
    runId: "review-child",
    childSessionKey: child,
    requesterSessionKey: root,
    requesterTurnRunId: "review-root",
    endedAt,
    outcome: { status: "ok" },
    delivery: { status: "delivered" },
  });
  const grandchild = {
    runId: "review-leaf",
    childSessionKey: leaf,
    requesterSessionKey: child,
    requesterTurnRunId: "review-child",
  };
  seedSubagentRunForReadTest(grandchild);
  if (reused) {
    seedSubagentRunForReadTest({
      runId: "unrelated-followup",
      childSessionKey: child,
      requesterSessionKey: "agent:main:other-requester",
      requesterTurnRunId: "other-requester-turn",
      createdAt: endedAt + 1,
    });
  }
  expect(pendingDescendantReview(subagentRuns.get("review-root")!)).toBe(true);
  seedSubagentRunForReadTest({
    ...grandchild,
    endedAt,
    outcome: { status: "ok" },
    delivery: { status: "delivered" },
  });
  expect(pendingDescendantReview(subagentRuns.get("review-root")!)).toBe(false);
});

it("a later publication of an ended child's row leaves a replacement session's processes", async () => {
  if (process.platform === "win32") {
    return;
  }
  const runId = "replaced-child";
  const childKey = `agent:main:subagent:${runId}`;
  const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
  await writeChildSession(fixture.stateDir, childKey, runId);
  await registerSubagentRun({
    runId,
    childSessionKey: childKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ storePath, sessionKey: childKey }),
    requesterSessionKey: parentKey,
    requesterAgentId: "main",
    requesterDisplayKey: parentKey,
    task: "replaced",
    cleanup: "keep",
    expectsCompletionMessage: false,
  });
  lifecycle(runId, childKey, { phase: "end" });
  await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
    timeout: 30_000,
  });
  await fixture.settle();
  const pids = await startChildProcesses(childKey);
  try {
    await mutateSubagentRuns([runId], (rows) => ({
      value: undefined,
      postimages: new Map([[runId, { ...structuredClone(rows.get(runId)!), label: "renamed" }]]),
    }));
    await fixture.settle();
    expect(pids.filter(isPidAlive)).toEqual(pids);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);

it.skipIf(process.platform === "win32")(
  "retains unread result and stops adopted child when launch settles after task expiry",
  async () => {
    const { getFinishedSession, waitForExecSession } =
      await import("../../bash-process-registry.js");
    const runId = "short-root-late-binding";
    const key = "agent:main:subagent:short-root-late-binding";
    const storePath = await writeChildSession(fixture.stateDir, key, runId, "short-root-lifecycle");
    const { operation } = await admitRequesterTurnForTest(parentKey, storePath);
    recordOperationBackendRunId(operation, "short-root-parent");
    onTestFinished(async () => {
      operation.complete();
      await operation.ownerSettlement;
    });
    const sessionEntry = loadSessionEntry({ storePath, sessionKey: key });
    expect(sessionEntry).toBeDefined();
    await registerSubagentRun({
      runId,
      childSessionKey: key,
      childAgentId: "main",
      sessionEntry,
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: "Short command with a released child",
      cleanup: "keep",
      spawnMode: "session",
      requesterTurnRunId: "short-root-parent",
      completionTarget: "parent",
      expectsCompletionMessage: true,
    });
    const input = createDeferredCore<[]>();
    const lookup = createDeferredCore();
    let passedLaunch = false;
    let pid: number | undefined;
    const service = await import("../../../infra/outbound/session-binding-service.js");
    const list = service.listSessionBindingsBySessionAsync;
    using _ = vi
      .spyOn(service, "listSessionBindingsBySessionAsync")
      .mockImplementation(async (k) => {
        if (k !== key) {
          return list(k);
        }
        if (!passedLaunch) {
          lookup.resolve();
          return input.promise;
        }
        return [];
      });
    const started = Date.now();
    try {
      const initial = await withEnvAsync(
        {
          OPENCLAW_SERVICE_MARKER: "task-end-test",
          OPENCLAW_EXEC_SHELL_SNAPSHOT: "0",
          SHELL: "/bin/sh",
        },
        async () => {
          const exec = createExecTool({
            host: "gateway",
            mode: "full",
            ask: "off",
            allowBackground: true,
            notifyOnExit: false,
            scopeKey: key,
            runId,
            sessionKey: key,
            sessionId: subagentRuns.get(runId)?.childSessionIdentity?.sessionId,
            cwd: mkdtempSync(path.join(os.tmpdir(), "short-root-exec-")),
          });
          return exec.execute("short-root", {
            command: "sleep 60 >/dev/null 2>&1 & echo SURVIVOR=$!; sleep 0.15; exit 7",
            background: true,
          });
        },
      );
      passedLaunch = true;
      const id = (initial.details as { sessionId: string }).sessionId;
      const root = getSession(id) ?? getFinishedSession(id)!;
      expect(root).toBeDefined();
      await lookup.promise;
      expect(Date.now() - started).toBeGreaterThanOrEqual(500);
      await waitForExecSession(root);
      expect(root.exited).toBe(true);
      expect(root.exitCode).toBe(7);
      expect(root.sessionKey).toBeUndefined();
      pid = Number(/SURVIVOR=(\d+)/.exec(root.aggregated)?.[1]);
      expect(pid > 1).toBe(true);
      expect(isPidAlive(pid)).toBe(true);
      const survivor = liveInScope(key).find((process) => process.pid === pid);
      expect(survivor?.adopted).toBeDefined();
      lifecycle(runId, key, { phase: "end" });
      await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined(), {
        timeout: 9000,
      });
      await fixture.settle();
      expect(root.pendingSubagentTask).toBeDefined();
      expect(survivor?.pendingSubagentTask).toBe(root.pendingSubagentTask);
      expect(isPidAlive(pid)).toBe(true);
      const completed = subagentRuns.get(runId)!;
      subagentRuns.delete(runId);
      input.resolve([]);
      await vi.waitFor(() => expect(root.pendingSubagentTask).toBeUndefined(), { timeout: 5000 });
      await fixture.settle();
      const notice = describeReadyEndedSubagentCommands(completed);
      expect(notice).toContain("code 7");
      expect(root.startedByTaskRunId).toBe(runId);
      expect(survivor?.startedByTaskRunId).toBe(runId);
      await vi.waitFor(() => expect(isPidAlive(pid!)).toBe(false), { timeout: 7000 });
    } finally {
      input.resolve([]);
      if (pid && isPidAlive(pid)) {
        process.kill(pid, "SIGKILL");
      }
    }
  },
  35_000,
);
