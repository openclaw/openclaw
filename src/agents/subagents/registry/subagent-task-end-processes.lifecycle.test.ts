// oxfmt-ignore
import { useSubagentControlFixture } from "./subagent-control.test-support.js";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../../config/config.js";
import { loadSessionEntry } from "../../../config/sessions/session-accessor.js";
import { createChatAbortContext } from "../../../gateway/server-methods/chat.abort.test-helpers.js";
import { sessionMutationHandlers } from "../../../gateway/server-methods/sessions-mutations.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import * as bindings from "../../../infra/outbound/session-binding-service.js";
import { recordOperationBackendRunId } from "../../../sessions/session-controller.state.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { isPidAlive } from "../../../shared/pid-alive.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { AGENT_RUN_TERMINAL_RETRY_GRACE_MS } from "../../agent-run-terminal-outcome.js";
import { getSession, listRunningSessions } from "../../bash-process-registry.js";
import { createExecTool } from "../../bash-tools.exec-run.js";
import { finishSessionsSendReply } from "../../tools/sessions-send-reply-flow.js";
import { killAllControlledSubagentRuns } from "./subagent-control-kill.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { markSubagentRunPausedAfterYield } from "./subagent-registry-run-pause.js";
import { registerSubagentRun } from "./subagent-registry.js";
import { writeChildSession } from "./subagent-registry.persistence.test-support.js";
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

async function renameRun(runId: string) {
  await mutateSubagentRuns([runId], (rows) => ({
    value: undefined,
    postimages: new Map([[runId, { ...structuredClone(rows.get(runId)!), label: "renamed" }]]),
  }));
  await fixture.settle();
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

async function startChildProcesses(childKey: string, runId?: string) {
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
      return {
        commandId: ids[1]!,
        pids: [
          ...ids.map((id) => pidOf(getSession(id)?.aggregated)),
          pidOf((left.details as { aggregated: string }).aggregated),
        ],
      };
    },
  );
}

const liveInScope = (childKey: string) =>
  listRunningSessions().filter((session) => session.scopeKey === childKey);

type EndCause = {
  cause: string;
  keeps?: boolean;
  retryBinding?: boolean;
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
    cause: "retry cleanup on a later publication after a failed binding read",
    spawnMode: "session",
    retryBinding: true,
    end: (runId: string, key: string) => lifecycle(runId, key, { phase: "end" }),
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
  async ({ cause, end, keeps, retryBinding, spawnMode, sessionKind = "subagent" }) => {
    if (process.platform === "win32") {
      return;
    }
    const runId = cause.replace(/\W+/g, "-");
    const childKey = `agent:main:${sessionKind}:${runId}`;
    const storePath = await writeChildSession(fixture.stateDir, parentKey, "parent");
    const revision = retryBinding ? "revision" : undefined;
    await writeChildSession(fixture.stateDir, childKey, runId, revision);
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
    const { pids } = await startChildProcesses(childKey, retryBinding ? runId : undefined);
    try {
      expect(pids.every(isPidAlive)).toBe(true);
      using lookup = retryBinding
        ? vi
            .spyOn(bindings, "listSessionBindingsBySessionAsync")
            .mockRejectedValue(new Error("Binding service unavailable"))
        : undefined;
      await end(runId, childKey);
      // A stopped run leaves the registry once its cleanup is done.
      await vi.waitFor(
        () => {
          const run = subagentRuns.get(runId);
          expect(run === undefined || run.execution.endedAt !== undefined).toBe(true);
        },
        { timeout: 30_000 },
      );
      await fixture.settle();
      if (lookup) {
        expect(pids.filter(isPidAlive)).toEqual(pids);
        lookup.mockResolvedValue([]);
        await renameRun(runId);
      }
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
  "reports a hidden follow-up inline and stops only its own commands",
  async () => {
    const runId = "followup";
    const childSessionKey = "agent:main:subagent:kept";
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
    const { pids: other } = await startChildProcesses(childSessionKey);
    const owned: number[] = [];
    const binding = createDeferredCore<[]>();
    using _ = vi
      .spyOn(bindings, "listSessionBindingsBySessionAsync")
      .mockReturnValueOnce(binding.promise);
    try {
      owned.push(...(await startChildProcesses(childSessionKey, runId)).pids);
      const terminalReply = { disposition: "visible" as const, text: "Started the checks." };
      const startedAt = Date.now();
      const { details } = await finishSessionsSendReply({
        start: { ok: true, runId, targetDisposition: "queued" },
        registryCompletion: true,
        requesterTurnRunId,
        replyContext: {
          callGateway: async <T>(request: { method: string }) => {
            expect(request.method).toBe("agent.wait");
            return { status: "ok", terminalReply } as T;
          },
          requesterSessionKey: parentKey,
          targetSessionKey: childSessionKey,
          targetAgentId: "main",
          displayKey: childSessionKey,
          replyTimeoutMs: 5_000,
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
        timeoutSeconds: 5,
        deadlineAtMs: startedAt + 5_000,
        targetIsSubagent: true,
        isIsolatedCronRequester: false,
      });
      expect(details).toMatchObject({ status: "ok", reply: terminalReply.text });
      const notice = JSON.stringify(details);
      expect.soft(notice).toContain("Commands left behind");
      expect.soft(notice).toContain("TASK=followup");
      expect.soft(notice).toContain("still running");
      lifecycle(runId, childSessionKey, { phase: "end", terminalReply });
      await vi.waitFor(() => expect(subagentRuns.get(runId)?.execution.endedAt).toBeDefined());
      await fixture.settle();
      expect(owned.filter(isPidAlive)).toEqual(owned.slice(0, 1));
      binding.resolve([]);
      await vi.waitFor(() => expect(owned.filter(isPidAlive)).toEqual([]));
      expect(other.filter(isPidAlive)).toEqual(other);
    } finally {
      binding.resolve([]);
      for (const pid of [...owned, ...other]) {
        if (isPidAlive(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    }
  },
  60_000,
);

it.skipIf(process.platform === "win32").each([
  { name: "holds an unbound follow-up for its own command", held: true },
  { name: "ends a bound follow-up", bound: true, held: false },
  { name: "ends a follow-up when the command belongs to another task", other: true, held: false },
])(
  "a plain reply $name",
  async ({ bound, other, held }) => {
    vi.spyOn(bindings, "listSessionBindingsBySessionAsync").mockResolvedValue(
      bound ? [{ status: "active" } as bindings.SessionBindingRecord] : [],
    );
    const runId = "plain-followup";
    const childSessionKey = `agent:main:subagent:${runId}`;
    const storePath = await writeChildSession(fixture.stateDir, childSessionKey, runId, "revision");
    await registerSubagentRun({
      runId,
      childSessionKey,
      childAgentId: "main",
      sessionEntry: loadSessionEntry({ storePath, sessionKey: childSessionKey }),
      requesterSessionKey: parentKey,
      requesterAgentId: "main",
      requesterDisplayKey: parentKey,
      task: "Wait for the second command",
      cleanup: "keep",
      spawnMode: "session",
      expectsCompletionMessage: false,
    });
    const { pids, commandId } = await startChildProcesses(childSessionKey, runId);
    try {
      const command = getSession(commandId)!;
      expect(command.independentService).not.toBe(true);
      Object.assign(command, {
        agentId: "main",
        resumesYieldedRun: true,
        notifyOnExit: true,
        notifyOnExitEmptySuccess: true,
        notifySessionTarget: {},
        ...(other ? { startedByTaskRunId: "another-task" } : {}),
      });
      lifecycle(runId, childSessionKey, {
        phase: "end",
        terminalReply: { disposition: "visible", text: "Early answer" },
      });
      await vi.waitFor(() => {
        const entry = subagentRuns.get(runId);
        expect(entry?.pauseReason).toBe(held ? "sessions_yield" : undefined);
        expect(entry?.execution.endedAt).toBeDefined();
      });
      await fixture.settle();
      expect(liveInScope(childSessionKey).includes(command)).toBe(Boolean(held || bound || other));
      expect(isPidAlive(pids[1]!)).toBe(true);
    } finally {
      for (const pid of pids.filter(isPidAlive)) {
        process.kill(pid, "SIGKILL");
      }
    }
  },
  60_000,
);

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
  const { pids } = await startChildProcesses(childKey);
  try {
    await renameRun(runId);
    expect(pids.filter(isPidAlive)).toEqual(pids);
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
}, 60_000);
